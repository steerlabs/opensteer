use super::{Grant, eis, pipewire};
use crate::model::{Features, Region};
use ashpd::desktop::{
    PersistMode, Session,
    remote_desktop::{DeviceType, RemoteDesktop, SelectDevicesOptions},
    screencast::{
        CursorMode, IsScreencastSession, Screencast, SelectSourcesOptions, SourceType, Stream,
    },
};
use driver_core::*;
use futures_util::StreamExt;
use std::time::Duration;
use tokio::sync::watch;

pub async fn probe() -> Features {
    let probe = async {
        if !pipewire::available().await {
            return None;
        }
        let bus = zbus::Connection::session().await.ok()?;
        let sc = Screencast::with_connection(bus.clone()).await.ok()?;
        let sources = sc.available_source_types().await.ok()?;
        if sc.version() == 0 {
            return None;
        }
        let display = sources.contains(SourceType::Monitor);
        let window = sources.contains(SourceType::Window);
        let input = display
            && if let Ok(rd) = RemoteDesktop::with_connection(bus).await {
                rd.version() >= 2
                    && rd.available_device_types().await.is_ok_and(|types| {
                        types.contains(DeviceType::Pointer | DeviceType::Keyboard)
                    })
            } else {
                false
            };
        Some(Features {
            window,
            display,
            input,
            ..Default::default()
        })
    };
    tokio::time::timeout(Duration::from_secs(2), probe)
        .await
        .ok()
        .flatten()
        .unwrap_or_default()
}

async fn hold<T: IsScreencastSession + Send + Sync + 'static>(
    session: Session<T>,
    mut status: watch::Receiver<DesktopSessionStatus>,
    stop: CancellationToken,
    control: Option<eis::Control>,
) {
    if let Ok(closed) = session.receive_closed().await {
        tokio::pin!(closed);
        tokio::select! {
            _=closed.next()=>{},
            _=status.changed()=>{},
            _=stop.cancelled()=>{}
        }
    }
    stop.cancel();
    if let Some(control) = control {
        control.update(None);
    }
    let _ = session.close().await;
}

fn selection(s: &Stream) -> Region {
    let (x, y) = s.position().unwrap_or_default();
    let (w, h) = s.size().unwrap_or_default();
    Region {
        id: s.mapping_id().map(str::to_owned),
        rect: Rect {
            x: x.into(),
            y: y.into(),
            width: w.into(),
            height: h.into(),
        },
    }
}

pub async fn open(
    features: Features,
    control: bool,
    restore: Option<String>,
    status: watch::Receiver<DesktopSessionStatus>,
    input_status: watch::Sender<DesktopSessionStatus>,
) -> DriverResult<(Grant, Option<String>)> {
    let code = if control {
        PermissionRemedyCode::LinuxPortalRemoteDesktop
    } else {
        PermissionRemedyCode::LinuxPortalScreencast
    };
    let failed = |_: ashpd::Error| DriverError::permission(super::remedy(code, true));
    let bus = zbus::Connection::session().await.map_err(|_| {
        DriverError::permission(super::remedy(
            PermissionRemedyCode::LinuxPortalUnavailable,
            false,
        ))
    })?;
    let sc = Screencast::with_connection(bus.clone())
        .await
        .map_err(failed)?;
    let mut sources = SourceType::Monitor | SourceType::Window;
    if !features.window || control {
        sources.remove(SourceType::Window);
    }
    if !features.display {
        sources.remove(SourceType::Monitor);
    }
    let mut opts = SelectSourcesOptions::default()
        .set_sources(sources)
        .set_multiple(false);
    if sc.version() >= 2
        && sc
            .available_cursor_modes()
            .await
            .is_ok_and(|s| s.contains(CursorMode::Embedded))
    {
        opts = opts.set_cursor_mode(CursorMode::Embedded);
    }
    let stop = CancellationToken::new();
    let guard = stop.clone().drop_guard();
    let (stream, fd, token, eis) = if control {
        let remote = RemoteDesktop::with_connection(bus).await.map_err(failed)?;
        let session = remote
            .create_session(Default::default())
            .await
            .map_err(failed)?;
        let devices = DeviceType::Keyboard | DeviceType::Pointer;
        let options = SelectDevicesOptions::default()
            .set_devices(devices)
            .set_persist_mode(PersistMode::Application)
            .set_restore_token(restore.as_deref());
        remote
            .select_devices(&session, options)
            .await
            .map_err(failed)?
            .response()
            .map_err(failed)?;
        sc.select_sources(&session, opts)
            .await
            .map_err(failed)?
            .response()
            .map_err(failed)?;
        let result = remote
            .start(&session, None, Default::default())
            .await
            .map_err(failed)?
            .response()
            .map_err(failed)?;
        let [s] = result.streams() else {
            return Err(DriverError::stopped());
        };
        let fd = sc
            .open_pipe_wire_remote(&session, Default::default())
            .await
            .map_err(failed)?;
        let eis = if result.devices().contains(devices) {
            remote
                .connect_to_eis(&session, Default::default())
                .await
                .ok()
        } else {
            None
        };
        let control = eis::Control::new(input_status);
        tokio::spawn(hold(session, status, stop.clone(), Some(control.clone())));
        (
            s.clone(),
            fd,
            result.restore_token().map(str::to_owned),
            eis.map(|fd| (fd, control)),
        )
    } else {
        if sc.version() >= 4 {
            opts = opts
                .set_persist_mode(PersistMode::Application)
                .set_restore_token(restore.as_deref());
        }
        let session = sc
            .create_session(Default::default())
            .await
            .map_err(failed)?;
        sc.select_sources(&session, opts)
            .await
            .map_err(failed)?
            .response()
            .map_err(failed)?;
        let result = sc
            .start(&session, None, Default::default())
            .await
            .map_err(failed)?
            .response()
            .map_err(failed)?;
        let [s] = result.streams() else {
            return Err(DriverError::stopped());
        };
        let fd = sc
            .open_pipe_wire_remote(&session, Default::default())
            .await
            .map_err(failed)?;
        tokio::spawn(hold(session, status, stop.clone(), None));
        (
            s.clone(),
            fd,
            result.restore_token().map(str::to_owned),
            None,
        )
    };
    let region = selection(&stream);
    let mut frames = pipewire::open(fd, stream.pipe_wire_node_id(), stop.clone())?;
    let input = if let Some((fd, control)) = eis {
        eis::Input::open(fd, region.clone(), stop.clone(), control).await
    } else {
        None
    };
    let size = tokio::time::timeout(Duration::from_secs(5), frames.wait_for(Option::is_some))
        .await
        .ok()
        .and_then(Result::ok)
        .and_then(|f| f.as_ref().map(|p| p.image.size))
        .ok_or_else(|| {
            DriverError::failed("The selected PipeWire source did not produce a frame.")
        })?;
    let id = format!("win_{}", Uuid::new_v4());
    let target = match stream.source_type() {
        Some(SourceType::Monitor) if features.display => CaptureTarget::Display {
            display_id: id.clone(),
            window_id: id,
        },
        Some(SourceType::Window) if features.window && !control => {
            // A portal's opaque selection is valid only for this owner view.
            // Never assert that its pixels belong to a particular installed app.
            let title = "Portal-selected window".to_string();
            let info = WindowInfo {
                r#ref: id.clone(),
                window_id: id.clone(),
                title: title.clone(),
                minimized: false,
                on_screen: true,
                focused: false,
                main: true,
                modal: false,
                current: true,
                frame: Rect {
                    x: 0.,
                    y: 0.,
                    width: size.width.into(),
                    height: size.height.into(),
                },
            };
            CaptureTarget::Window(Box::new(NativeWindow {
                identity: DesktopAppIdentity::Linux {
                    desktop_id: None,
                    package_identity: None,
                    executable_identity: format!("portal:{id}"),
                    display_name: title,
                },
                info,
                revision: 1,
            }))
        }
        None if sources.contains(SourceType::Monitor) && !sources.contains(SourceType::Window) => {
            CaptureTarget::Display {
                display_id: id.clone(),
                window_id: id,
            }
        }
        _ => return Err(DriverError::unsupported()),
    };
    guard.disarm();
    Ok((
        Grant {
            target,
            frames,
            input,
            stop,
            region,
        },
        token,
    ))
}
