#[cfg(unix)]
#[path = "ipc/linux.rs"]
mod ipc;
#[cfg(windows)]
#[path = "ipc/windows.rs"]
mod ipc;
#[cfg(unix)]
use driver_linux::LinuxBackend as Backend;
#[cfg(windows)]
use driver_windows::WindowsBackend as Backend;

use driver_core::{
    framing,
    media::{Feedback, MediaSink},
    *,
};
use std::{
    collections::HashSet,
    io,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::mpsc,
    task::JoinSet,
};
type Runtime = Arc<SessionRuntime>;

#[tokio::main]
async fn main() -> io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let mut endpoint = None;
    let mut media = None;
    let mut print = false;
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--version") => {
                println!("opensteer-computer-use {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            Some("--print-capabilities") => print = true,
            Some("--endpoint" | "--media-endpoint") => {
                let path = PathBuf::from(
                    args.next()
                        .ok_or_else(|| io::Error::other("Missing endpoint"))?,
                );
                if arg == "--endpoint" {
                    endpoint = Some(path)
                } else {
                    media = Some(path)
                }
            }
            _ => {
                return Err(io::Error::other(
                    "Expected --endpoint, --media-endpoint, --version or --print-capabilities",
                ));
            }
        }
    }
    let backend = Backend::new()?;
    if print {
        println!("{}", serde_json::to_string(&backend.capabilities())?);
        return Ok(());
    }
    let (endpoint, media) = match (endpoint, media) {
        (Some(a), Some(b)) => (a, b),
        (a, b) => {
            let (c, d) = ipc::defaults()?;
            (a.unwrap_or(c), b.unwrap_or(d))
        }
    };
    let mut control = ipc::Listener::bind(endpoint)?;
    let mut video = ipc::Listener::bind(media)?;
    let runtime = SessionRuntime::new(Arc::new(backend));
    let rt = runtime.clone();
    tokio::spawn(async move { rt.monitor().await });
    let exit = CancellationToken::new();
    let mut clients = JoinSet::new();
    let mut owner = 0;
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            _ = exit.cancelled() => break,
            _ = tick.tick() => if runtime.process_idle() { break },
            client = control.accept() => {
                owner += 1;
                let stream = client?;
                let rt = runtime.clone();
                let exit = exit.clone();
                clients.spawn(async move {
                    let _ = serve(stream, rt.clone(), owner, exit).await;
                    rt.disconnect(owner).await;
                });
            }
            client = video.accept() => {
                let stream = client?;
                let rt = runtime.clone();
                clients.spawn(async move { let _ = media_client(stream, rt).await; });
            }
            Some(_) = clients.join_next() => {}
        }
    }
    clients.shutdown().await;
    runtime.shutdown().await;
    Ok(())
}
fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid computer use request")
}
fn request(body: &[u8]) -> io::Result<Request> {
    serde_json::from_slice(body).map_err(|_| invalid())
}
fn response(id: u64, r: DriverResult<serde_json::Value>) -> io::Result<Vec<u8>> {
    match r {
        Ok(result) => framing::encode(&Response { id, result }),
        Err(error) => framing::encode(&ErrorResponse { id, error }),
    }
}
async fn serve(
    stream: ipc::Connection,
    rt: Runtime,
    owner: u64,
    exit: CancellationToken,
) -> io::Result<()> {
    let (mut read, mut write) = tokio::io::split(stream);
    let mut actions = HashSet::new();
    let mut events = rt.subscribe();
    let (send, mut recv) = mpsc::channel::<Vec<u8>>(32);
    let (work, mut queue) = mpsc::channel::<(Request, Instant)>(16);
    let mut workers = JoinSet::new();
    let dispatch = rt.clone();
    let replies = send.clone();
    workers.spawn(async move {
        while let Some((mut req, received)) = queue.recv().await {
            let id = req.id;
            let remaining = Duration::from_millis(req.timeout_ms.unwrap_or(30_000).into())
                .saturating_sub(received.elapsed());
            let result = if remaining.as_millis() == 0 {
                Err(DriverError::failed(
                    "Request expired while waiting for the driver.",
                ))
            } else {
                req.timeout_ms = Some(remaining.as_millis() as u32);
                dispatch.dispatch(owner, req).await
            };
            replies
                .send(response(id, result)?)
                .await
                .map_err(|_| invalid())?;
        }
        Ok::<_, io::Error>(())
    });
    let (done, mut terminated) = mpsc::channel(1);
    let reader = async {
        let mut ready = false;
        while let Some(body) = framing::read_body(&mut read).await? {
            let req = request(&body)?;
            let id = req.id;
            if matches!(req.method, Method::SessionAct(_)) && !actions.insert(id) {
                return Err(invalid());
            }
            if !ready && !matches!(req.method, Method::Hello(_)) {
                return Err(invalid());
            }
            // Never queue close, revocation, reset or status behind a UIA provider.
            let quitting = matches!(req.method, Method::HelperExit(_));
            let instant = matches!(
                req.method,
                Method::HelperExit(_)
                    | Method::Hello(_)
                    | Method::SessionOpen(_)
                    | Method::SessionClose(_)
                    | Method::SeatState(_)
                    | Method::SeatRelease(_)
                    | Method::PermissionsGet(_)
                    | Method::DisplayStop(_)
                    | Method::DisplayInputReset(_)
            );
            if instant {
                let result = rt.dispatch(owner, req).await;
                if result.is_ok() {
                    ready = true
                }
                let data = response(id, result)?;
                if quitting {
                    done.send(data).await.map_err(|_| invalid())?;
                    return std::future::pending().await;
                }
                send.send(data).await.map_err(|_| invalid())?;
            } else if work.try_send((req, Instant::now())).is_err() {
                send.send(response(
                    id,
                    Err(DriverError::new(
                        ErrorCode::Busy,
                        "The driver queue is full.",
                    )),
                )?)
                .await
                .map_err(|_| invalid())?;
            }
        }
        Ok(())
    };
    let writer = async {
        loop {
            let bytes = tokio::select! {
                Some(bytes) = terminated.recv() => {
                    write.write_all(&bytes).await?;
                    write.flush().await?;
                    exit.cancel();
                    return Ok(());
                }
                Some(bytes) = recv.recv() => bytes,
                e = events.recv() => framing::encode(&e.map_err(|_|invalid())?)?
            };
            write.write_all(&bytes).await?;
        }
    };
    tokio::select! {
        Some(result) = workers.join_next() => result.map_err(io::Error::other)?,
        result = reader => result,
        result = writer => result,
    }
}
async fn media_client(mut stream: ipc::Connection, rt: Runtime) -> io::Result<()> {
    let sink = tokio::time::timeout(Duration::from_secs(15), async {
        for _ in 0..2 {
            let bytes = framing::read_body(&mut stream).await?.ok_or_else(invalid)?;
            let req = request(&bytes)?;
            let id = req.id;
            match req.method {
                Method::Hello(_) => {
                    let r = rt.dispatch(0, req).await;
                    let accepted = r.is_ok();
                    stream.write_all(&response(id, r)?).await?;
                    if !accepted {
                        return Err(invalid());
                    }
                }
                Method::DisplayAttach(p) => {
                    let result = rt.attach(p.token);
                    let reply = response(
                        id,
                        result
                            .as_ref()
                            .map(|_| serde_json::json!({}))
                            .map_err(Clone::clone),
                    )?;
                    stream.write_all(&reply).await?;
                    return result.map_err(|_| invalid());
                }
                _ => return Err(invalid()),
            }
        }
        Err(invalid())
    })
    .await
    .map_err(|_| invalid())??;
    let r = pump(stream, &sink).await;
    sink.stop();
    r
}
async fn pump(stream: ipc::Connection, sink: &MediaSink) -> io::Result<()> {
    let (mut read, mut write) = tokio::io::split(stream);
    let feedback = async {
        loop {
            let mut buf = [0; 16];
            read.read_exact(&mut buf[..12]).await?;
            let len = match buf[1] {
                3 => 12,
                2 | 4 => {
                    read.read_exact(&mut buf[12..]).await?;
                    16
                }
                _ => return Err(invalid()),
            };
            sink.feedback(Feedback::decode(&buf[..len], 1)?);
        }
    };
    let frames = async {
        while let Some(record) = sink.next().await? {
            write.write_all(&record).await?
        }
        Ok(())
    };
    tokio::select! {
        result = feedback => result,
        result = frames => result,
        _ = sink.stopped() => Ok(()),
    }
}
