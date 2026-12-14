#![cfg(unix)]
use driver_core::{
    Size, StreamState, Uuid, framing,
    h264::ParameterSets,
    media::{self, Codec, Frame, MediaSink, Rate},
};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    os::unix::{
        fs::{DirBuilderExt, PermissionsExt},
        net::UnixStream,
    },
    process::{Child, Command},
    time::{Duration, Instant},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
const BIN: &str = env!("CARGO_BIN_EXE_opensteer-computer-use");
struct Helper(Child);
impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn read_packet(socket: &mut UnixStream) -> Vec<u8> {
    let mut prefix = [0; 4];
    socket.read_exact(&mut prefix).unwrap();
    let len = u32::from_be_bytes(prefix) as usize;
    assert!(len <= media::MAX_RECORD_BYTES);
    let mut bytes = vec![0; len];
    socket.read_exact(&mut bytes).unwrap();
    bytes
}
fn call(socket: &mut UnixStream, id: u32, method: &str, params: Value) -> Value {
    let body = json!({"id":id,"method":method,"params":params});
    socket.write_all(&framing::encode(&body).unwrap()).unwrap();
    let result: Value = serde_json::from_slice(&read_packet(socket)).unwrap();
    assert_eq!(result["id"], id);
    result
}
fn packet(record: &[u8]) -> Vec<u8> {
    [&(record.len() as u32).to_be_bytes()[..], record].concat()
}
fn open(token: Uuid, stream: u32) -> Vec<u8> {
    media::control(10, stream, &json!({"requestId":token})).unwrap()
}
#[test]
fn handshake_both_endpoints_and_exit() {
    let path = std::env::temp_dir().join(format!(
        "cu-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..10]
    ));
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.join("opensteer");
    let endpoint = root.join("computer-use.sock");
    let media = root.join("computer-use-media.sock");
    let mut child = Helper(
        Command::new(BIN)
            .env("XDG_RUNTIME_DIR", &path)
            .spawn()
            .unwrap(),
    );
    let until = Instant::now() + Duration::from_secs(10);
    while !media.exists() {
        assert!(Instant::now() < until && child.0.try_wait().unwrap().is_none());
        std::thread::sleep(Duration::from_millis(10));
    }
    let mut c = UnixStream::connect(&endpoint).unwrap();
    let mut m = UnixStream::connect(&media).unwrap();
    for s in [&c, &m] {
        s.set_read_timeout(Some(Duration::from_secs(2))).unwrap()
    }
    for p in [&endpoint, &media] {
        assert_eq!(fs::metadata(p).unwrap().permissions().mode() & 0o777, 0o600)
    }
    let hello = json!({"protocolVersion":12,"minProtocolVersion":12,"clientVersion":"test"});
    let handshake = call(&mut c, 0, "hello", hello);
    let result = &handshake["result"];
    assert_eq!(result["protocolVersion"], 12);
    if result["capabilities"]["capture"]["video"] == true {
        assert_eq!(result["media"]["wireVersion"], 1);
        let codecs = &result["media"]["codecs"];
        assert!(*codecs == json!(["h264", "jpeg"]) || *codecs == json!(["jpeg"]));
    } else {
        assert!(result.get("media").is_none());
    }
    let token = Uuid::new_v4();
    m.write_all(&packet(&open(token, 0))).unwrap();
    let refusal = read_packet(&mut m);
    let body: Value = serde_json::from_slice(&refusal[12..]).unwrap();
    assert_eq!(body["requestId"], token.to_string());
    assert!(!body["reason"].as_str().unwrap().is_empty());
    assert_eq!(refusal, media::control(16, 0, &body).unwrap());
    assert_eq!(m.read(&mut [0]).unwrap(), 0);
    assert_eq!(
        call(&mut c, 1, "seat.state", json!({}))["result"]["seat"]["state"],
        "free"
    );
    assert_eq!(
        call(&mut c, 2, "permissions.get", json!({}))["result"]["capabilities"],
        handshake["result"]["capabilities"]
    );
    assert_eq!(
        call(&mut c, 3, "helper.exit", json!({}))["result"]["exiting"],
        true
    );
    while child.0.try_wait().unwrap().is_none() {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(10))
    }
    assert!(!endpoint.exists() && !media.exists());
    fs::remove_dir(root).unwrap();
    fs::remove_dir(path).unwrap();
}

// Exercise the same media connection handler without requiring a desktop or
// a user-approved capture. The only stand-in is the producer of the pictures.
#[tokio::test]
async fn attached_stream_framing_and_feedback() {
    for peer_closes in [false, true] {
        tokio::time::timeout(Duration::from_secs(5), stream_session(peer_closes))
            .await
            .unwrap();
    }
}

async fn stream_session(peer_closes: bool) {
    let (mut client, server) = tokio::net::UnixStream::pair().unwrap();
    let token = Uuid::new_v4();
    let sink = MediaSink::new("stream".into());
    let attached = sink.clone();
    let task = tokio::spawn(media::serve(server, move |id| {
        assert_eq!(id, token);
        attached.attach();
        Ok(attached)
    }));
    client.write_all(&packet(&open(token, 0))).await.unwrap();
    let mut reply = vec![0; packet(&open(token, 1)).len()];
    client.read_exact(&mut reply).await.unwrap();
    assert_eq!(reply, packet(&open(token, 1)));

    let size = Size {
        width: 128,
        height: 128,
    };
    sink.status(StreamState::Live, None, 1, size);
    let mut sets = ParameterSets::default();
    sets.configure(include_bytes!(
        "../../../../../../../apps/mobile/modules/phone-display/tests/native/fixtures/lime-key-128x128.h264"
    ));
    let ack = packet(&[1, 2, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
    for n in 1..=4u32 {
        let key = n == 1 || n == 4;
        assert_eq!(sink.admit(Duration::ZERO), Some(key));
        let slice = if key { 0x65 } else { 0x41 };
        let (idr, payload) = sets.access_unit(&[0, 0, 0, 1, slice, 0x88]).unwrap();
        assert_eq!(idr, key);
        sink.publish(Frame {
            codec: Codec::H264,
            key,
            size,
            epoch: 1,
            pts_micros: 1000,
            payload: payload.clone(),
        });
        let len = client.read_u32().await.unwrap() as usize;
        assert_eq!(len, 40 + payload.len());
        let mut bytes = vec![0; len];
        client.read_exact(&mut bytes).await.unwrap();
        assert_eq!(&bytes[..4], &[1, 1, u8::from(key), 1]);
        let word = |i| u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap());
        assert_eq!(word(4), 1);
        assert_eq!(word(8), sink.state().borrow().generation);
        assert_eq!(word(12), n);
        assert_eq!(word(16), if key { n } else { 1 });
        assert_eq!(word(20) as usize, payload.len());
        assert_eq!(&bytes[40..], payload);
        if key {
            assert_eq!(&bytes[40..44], &[0, 0, 0, 1]);
            assert_eq!(bytes[44] & 0x1f, 7); // SPS, irrespective of priority
        }
        if n == 1 {
            // Leave the ACK prefix incomplete while the next frames arrive.
            client.write_all(&ack[..2]).await.unwrap();
        }
        if n == 3 {
            assert_eq!(sink.admit(Duration::ZERO), None);
            let keyreq = packet(&[1, 3, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
            let rate = packet(&[1, 4, 0x80, 7, 1, 0, 0, 0, 0, 9, 61, 0, 30, 0, 0, 0]);
            client
                .write_all(&[&ack[2..], &keyreq, &rate].concat())
                .await
                .unwrap();
            while sink.rate().fps == 0 {
                tokio::task::yield_now().await;
            }
            assert_eq!(
                sink.rate(),
                Rate {
                    long_side: 1920,
                    bitrate: 4_000_000,
                    fps: 30
                }
            );
        }
    }
    let close = packet(&media::control(16, 1, &json!({})).unwrap());
    if peer_closes {
        client.write_all(&close).await.unwrap();
    } else {
        sink.stop();
    }
    let mut final_bytes = vec![];
    client.read_to_end(&mut final_bytes).await.unwrap();
    assert_eq!(final_bytes, close);
    task.await.unwrap().unwrap();
    assert!(sink.is_stopped());
}
