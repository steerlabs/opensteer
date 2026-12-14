#![cfg(unix)]
use driver_core::framing;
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
const BIN: &str = env!("CARGO_BIN_EXE_opensteer-computer-use");
struct Helper(Child);
impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn call(socket: &mut UnixStream, id: u32, method: &str, params: Value) -> Value {
    let body = json!({"id":id,"method":method,"params":params});
    socket.write_all(&framing::encode(&body).unwrap()).unwrap();
    let mut prefix = [0; 4];
    socket.read_exact(&mut prefix).unwrap();
    let mut bytes = vec![0; u32::from_be_bytes(prefix) as usize];
    socket.read_exact(&mut bytes).unwrap();
    let result: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(result["id"], id);
    result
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
    let handshake = call(&mut c, 0, "hello", hello.clone());
    assert_eq!(handshake["result"]["protocolVersion"], 12);
    assert_eq!(
        call(&mut m, 0, "hello", hello)["result"]["protocolVersion"],
        12
    );
    assert_eq!(
        call(
            &mut m,
            1,
            "display.attach",
            json!({"token":uuid::Uuid::new_v4()})
        )["error"]["code"],
        "no-session"
    );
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
