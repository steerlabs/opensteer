use driver_core::{framing::*, *};
use serde_json::Value;

#[test]
fn every_canonical_envelope_matches_including_order_and_prefix() {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../../../../../../packages/protocol/fixtures/computer-use-v12-wire.json"
    ))
    .unwrap();
    assert_eq!(fixtures["protocolVersion"], PROTOCOL_VERSION);
    assert_eq!(fixtures["framing"]["maxFrameBytes"], MAX_FRAME);
    let frames = fixtures["frames"].as_array().unwrap();
    assert!(frames.len() >= 59);
    for f in frames {
        let wire = hex::decode(f["hex"].as_str().unwrap()).unwrap();
        assert_eq!(decode::<Value>(&wire).unwrap(), f["json"]);
        assert_eq!(
            encode(&decode::<DriverEnvelope>(&wire).unwrap()).unwrap(),
            wire
        );
        let result = match f["kind"].as_str().unwrap() {
            "request" => {
                let req = decode::<Request>(&wire).unwrap();
                req.validate().unwrap();
                encode(&req)
            }
            "error" => encode(&decode::<ErrorResponse>(&wire).unwrap()),
            "event" => encode(&decode::<Event>(&wire).unwrap()),
            "response" => match f["method"].as_str().unwrap() {
                "hello" => encode(&decode::<Response<Hello>>(&wire).unwrap()),
                "helper.exit" => encode(&decode::<Response<Exiting>>(&wire).unwrap()),
                "permissions.get" | "permissions.request" => {
                    encode(&decode::<Response<Permissions>>(&wire).unwrap())
                }
                "apps.installed" => encode(&decode::<Response<InstalledApps>>(&wire).unwrap()),
                "app.resolve" => encode(&decode::<Response<AppResult>>(&wire).unwrap()),
                "session.open" => encode(&decode::<Response<SessionId>>(&wire).unwrap()),
                "session.close"
                | "display.demand"
                | "display.refresh"
                | "display.stop"
                | "display.attach"
                | "display.input-reset" => encode(&decode::<Response<Empty>>(&wire).unwrap()),
                "session.windows" => encode(&decode::<Response<Windows>>(&wire).unwrap()),
                "session.bind" => encode(&decode::<Response<Bound>>(&wire).unwrap()),
                "session.observe" => encode(&decode::<Response<Observed>>(&wire).unwrap()),
                "session.act" => encode(&decode::<Response<ActionReceipt>>(&wire).unwrap()),
                "window.resolve" => encode(&decode::<Response<WindowResult>>(&wire).unwrap()),
                "view.windows" => encode(&decode::<Response<ViewWindows>>(&wire).unwrap()),
                "display.resolve" => encode(&decode::<Response<DisplayResolved>>(&wire).unwrap()),
                "display.start" => encode(&decode::<Response<Started>>(&wire).unwrap()),
                "display.input" => encode(&decode::<Response<InputResult>>(&wire).unwrap()),
                "seat.state" | "seat.acquire" | "seat.release" => {
                    encode(&decode::<Response<Seat>>(&wire).unwrap())
                }
                other => panic!("Missing result model for {other}"),
            },
            other => panic!("Unknown kind {other}"),
        }
        .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&result[4..]),
            String::from_utf8_lossy(&wire[4..]),
            "{}",
            f["name"]
        );
        assert_eq!(result, wire, "{}", f["name"]);
    }
}

#[test]
fn invalid_and_legacy_requests_are_rejected() {
    use serde_json::json;
    let valid = |v: Value| serde_json::from_value::<Request>(v).is_ok_and(|r| r.validate().is_ok());
    let hello = json!({"id":1,"method":"hello","params":{"protocolVersion":12,"minProtocolVersion":12,"clientVersion":"v"}});
    assert!(valid(hello.clone()));
    for (key, value) in [
        ("id", json!(9007199254740992u64)),
        ("other", json!(1)),
        ("timeoutMs", json!(120001)),
        ("timeoutMs", Value::Null),
    ] {
        let mut bad = hello.clone();
        bad[key] = value;
        assert!(!valid(bad), "{key}");
    }
    assert!(!valid(json!({"id":0,"method":"data.mail","params":{}})));
    assert!(!valid(
        json!({"id":0,"method":"apps.installed","params":{"limit":101}})
    ));
    assert!(!valid(
        json!({"id":0,"method":"session.open","params":{"sessionId":"cus_00000000-0000-4000-8000-000000000001"}})
    ));
    let mut act = json!({"id":23,"method":"session.act","params":{
        "sessionId":"cus_00000000-0000-4000-8000-000000000001",
        "app":{"access":"read-write","identity":{"platform":"linux","desktopId":null,"packageIdentity":null,"executableIdentity":"/bin/app","displayName":"App"}},
        "window":"w","snapshot":null,"actions":[{"type":"key","keys":"ctrl+s"}]
    }});
    assert!(valid(act.clone()));
    act["params"]["actions"] = json!(vec![json!({"type":"key","keys":"a"}); 33]);
    assert!(!valid(act.clone()));
    act["params"]["actions"] = json!([{"type":"click","target":{"index":1500}}]);
    assert!(!valid(act.clone()));
    act["params"]["actions"] =
        json!([{"type":"scroll","direction":"up","target":{"x":12,"y":10},"amount":21}]);
    assert!(!valid(act));
}
