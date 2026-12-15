use super::*;
use serde::de::DeserializeOwned;
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tokio::sync::{Notify, watch};

fn fixture<T: DeserializeOwned>(name: &str) -> T {
    static FIXTURES: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    let f = FIXTURES.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../../../../../packages/protocol/fixtures/computer-use-v12-wire.json"
        ))
        .unwrap()
    });
    let entry = f["frames"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["name"] == name)
        .unwrap();
    serde_json::from_value(entry["json"].clone()).unwrap()
}
struct TestDesktop {
    tx: watch::Sender<DesktopSessionStatus>,
    revision: AtomicU64,
    window_open: AtomicBool,
    launches: AtomicU64,
    calls: AtomicU64,
    blocked: Notify,
}
#[async_trait::async_trait]
impl PlatformBackend for TestDesktop {
    fn capabilities(&self) -> DriverCapabilities {
        fixture::<Response<Hello>>("response hello")
            .result
            .capabilities
    }
    fn media(&self) -> Option<DriverMedia> {
        Some(DriverMedia::with_jpeg_fallback(true))
    }
    fn permissions_get(&self) -> Vec<PermissionRemedy> {
        vec![]
    }
    fn status_changes(&self) -> watch::Receiver<DesktopSessionStatus> {
        self.tx.subscribe()
    }
    async fn list_windows(
        &self,
        identity: Option<&DesktopAppIdentity>,
        _: WindowOptions,
    ) -> DriverResult<Vec<NativeWindow>> {
        if !self.window_open.load(Ordering::Relaxed) {
            return Ok(vec![]);
        }
        let mut windows = fixture::<Response<Windows>>("response session.windows")
            .result
            .windows;
        Ok(vec![NativeWindow {
            identity: identity.unwrap().clone(),
            info: windows.remove(0),
            revision: self.revision.load(Ordering::Relaxed),
        }])
    }
    async fn observe(
        &self,
        _: &NativeWindow,
        options: ObserveOptions,
        _: WalkBudget,
    ) -> DriverResult<Observation> {
        let mut obs = fixture::<Response<Observed>>("response session.observe")
            .result
            .observation;
        obs.snapshot = options.snapshot;
        Ok(obs)
    }
    async fn perform_semantic_action(
        &self,
        _: &NativeWindow,
        _: Element<'_>,
        _: &Action,
        p: &InputPermit,
    ) -> DriverResult<()> {
        p.check()?;
        self.calls.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
    async fn perform_shared_desktop_action(
        &self,
        _: &NativeWindow,
        _: &Geometry,
        a: &Action,
        p: &InputPermit,
    ) -> DriverResult<()> {
        p.check()?;
        self.calls.fetch_add(1, Ordering::Relaxed);
        match a {
            Action::Key { keys } if keys == "block" => {
                self.blocked.notify_one();
                std::future::pending().await
            }
            Action::Key { keys } if keys == "unknown" => Err(unknown()),
            _ => Ok(()),
        }
    }
    async fn permissions_request(
        &self,
        _remedy: PermissionRemedyCode,
    ) -> DriverResult<Vec<PermissionRemedy>> {
        Err(DriverError::unsupported())
    }
    async fn source_pick(&self, _source: &Source) -> DriverResult<CaptureTarget> {
        Err(DriverError::unsupported())
    }
    async fn apps_installed(&self, _query: &AppsQuery) -> DriverResult<InstalledApps> {
        Err(DriverError::unsupported())
    }
    async fn app_resolve(&self, _query: AppSelector<'_>) -> DriverResult<ResolvedApp> {
        Err(DriverError::unsupported())
    }
    async fn app_launch(&self, _identity: &DesktopAppIdentity) -> DriverResult<()> {
        self.launches.fetch_add(1, Ordering::Relaxed);
        Err(DriverError::unsupported())
    }
    async fn display_start(
        &self,
        _target: CaptureTarget,
        _params: DisplayStart,
        _sink: MediaSink,
    ) -> DriverResult<()> {
        Ok(())
    }
    async fn display_demand(&self, _params: &DisplayDemand) -> DriverResult<()> {
        Err(DriverError::unsupported())
    }
    async fn display_refresh(&self, _stream_id: &str) -> DriverResult<()> {
        Err(DriverError::unsupported())
    }
    async fn display_stop(&self, _stream_id: &str) -> DriverResult<()> {
        Ok(())
    }
    async fn display_input(
        &self,
        _params: &DisplayInput,
        _permit: &InputPermit,
    ) -> DriverResult<InputResult> {
        Err(DriverError::unsupported())
    }
    async fn display_input_reset(&self, _stream_id: Option<&str>) -> DriverResult<()> {
        Ok(())
    }
}
async fn setup() -> (Arc<SessionRuntime>, Arc<TestDesktop>, Request) {
    let (tx, _) = watch::channel(DesktopSessionStatus {
        graphical_session_id: "windows:1".into(),
        session: DesktopSessionState::Interactive,
        input_epoch: 0,
    });
    let backend = Arc::new(TestDesktop {
        tx,
        revision: AtomicU64::new(1),
        window_open: AtomicBool::new(true),
        launches: AtomicU64::new(0),
        calls: AtomicU64::new(0),
        blocked: Notify::new(),
    });
    let rt = SessionRuntime::new(backend.clone());
    for name in ["session.open", "session.windows", "session.bind"] {
        rt.dispatch(1, fixture(&format!("request {name}")))
            .await
            .unwrap();
    }
    let seat = rt
        .dispatch(1, fixture("request seat.acquire"))
        .await
        .unwrap();
    let observation = rt
        .dispatch(1, fixture("request session.observe"))
        .await
        .unwrap();
    let mut act: Request = fixture("request session.act");
    let Method::SessionAct(p) = &mut act.method else {
        unreachable!()
    };
    p.snapshot = Some(
        observation["observation"]["snapshot"]
            .as_str()
            .unwrap()
            .into(),
    );
    p.seat_lease_id = Some(serde_json::from_value(seat["seat"]["leaseId"].clone()).unwrap());
    p.actions = vec![
        Action::Click {
            button: Button::Left,
            count: 1,
            target: Target::Element { index: 0 },
        },
        Action::Key {
            keys: "unknown".into(),
        },
    ];
    (rt, backend, act)
}
#[tokio::test]
async fn bind_without_launch_only_uses_existing_windows() {
    let (rt, backend, _) = setup().await;
    let mut bind: Value = fixture("request session.bind");
    bind["params"]["windowId"] = Value::Null;
    bind["params"]["noLaunch"] = json!(true);
    let request: Request = serde_json::from_value(bind.clone()).unwrap();
    assert_eq!(value(&request).unwrap(), bind);
    rt.dispatch(1, request.clone()).await.unwrap();
    backend.window_open.store(false, Ordering::Relaxed);
    assert_eq!(
        rt.dispatch(1, request).await.unwrap_err().code,
        ErrorCode::AppNotRunning
    );
    assert_eq!(backend.launches.load(Ordering::Relaxed), 0);
    bind["params"].as_object_mut().unwrap().remove("noLaunch");
    let legacy = serde_json::from_value(bind).unwrap();
    assert_eq!(
        rt.dispatch(1, legacy).await.unwrap_err().code,
        ErrorCode::Unsupported
    );
    assert_eq!(backend.launches.load(Ordering::Relaxed), 1);
}
#[tokio::test]
async fn partial_receipt_prevents_replay() {
    let (rt, backend, act) = setup().await;
    let result = rt.dispatch(1, act.clone()).await.unwrap();
    assert_eq!(result["performed"], json!(["Clicked"]));
    assert_eq!(result["error"]["code"], "outcome-unknown");
    assert_eq!(
        rt.dispatch(1, act).await.unwrap_err().code,
        ErrorCode::OutcomeUnknown
    );
    assert_eq!(backend.calls.load(Ordering::Relaxed), 2);
    assert_eq!(rt.registry.lock().seat.state, SeatState::Revoked);
}
#[tokio::test]
async fn changed_geometry_refuses_before_delivery() {
    let (rt, backend, act) = setup().await;
    backend.revision.store(2, Ordering::Relaxed);
    let result = rt.dispatch(1, act).await.unwrap();
    assert_eq!(result["error"]["code"], "stale-observation");
    assert_eq!(result["performed"], json!([]));
    assert_eq!(backend.calls.load(Ordering::Relaxed), 0);
}
#[tokio::test]
async fn interrupted_action_does_not_revoke_the_replacement_seat() {
    let (rt, backend, mut act) = setup().await;
    let Method::SessionAct(p) = &mut act.method else {
        unreachable!()
    };
    p.actions = vec![Action::Key {
        keys: "block".into(),
    }];
    let task = tokio::spawn({
        let rt = rt.clone();
        async move { rt.dispatch(1, act).await }
    });
    backend.blocked.notified().await;
    let mut acquire: Request = fixture("request seat.acquire");
    let Method::SeatAcquire(p) = &mut acquire.method else {
        unreachable!()
    };
    p.consent.app_key = Some("another-app".into());
    let replacement = rt.dispatch(1, acquire).await.unwrap();
    let result = tokio::time::timeout(Duration::from_millis(200), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(result["error"]["code"], "outcome-unknown");
    assert_eq!(
        value(&rt.registry.lock().seat).unwrap(),
        replacement["seat"]
    );
}
#[tokio::test]
async fn close_interrupts_hung_provider() {
    let (rt, backend, mut act) = setup().await;
    let Method::SessionAct(p) = &mut act.method else {
        unreachable!()
    };
    p.actions[1] = Action::Key {
        keys: "block".into(),
    };
    let task = tokio::spawn({
        let rt = rt.clone();
        async move { rt.dispatch(1, act).await }
    });
    backend.blocked.notified().await;
    rt.dispatch(1, fixture("request session.close"))
        .await
        .unwrap();
    let result = tokio::time::timeout(Duration::from_millis(200), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(result["performed"], json!(["Clicked"]));
    assert_eq!(result["error"]["code"], "outcome-unknown");
    assert!(rt.registry.lock().sessions.is_empty());
}
#[tokio::test]
async fn hello_reports_the_encoder_even_without_a_requested_profile() {
    let (rt, _, _) = setup().await;
    let mut request: Request = fixture("request hello");
    if let Method::Hello(p) = &mut request.method {
        p.video_profile = None;
    }
    let hello = rt.dispatch(1, request).await.unwrap();
    assert!(hello.get("videoProfile").is_none());
    assert_eq!(
        hello["media"],
        json!({"wireVersion":1,"codecs":["h264","jpeg"]})
    );
    assert_eq!(
        serde_json::to_string(&DriverMedia::with_jpeg_fallback(false)).unwrap(),
        r#"{"wireVersion":1,"codecs":["jpeg"]}"#
    );
}

#[test]
fn session_app_keys_match_typescript_utf16_vectors() {
    let exact = format!("{}a", "😀".repeat(127));
    assert_eq!(bounded_session_app_key(&exact), exact);
    assert_eq!(
        bounded_session_app_key(&"a".repeat(300)),
        format!("{}#279e8f01a3eff7fb", "a".repeat(238))
    );
    assert_eq!(
        bounded_session_app_key(&format!("{}😀{}", "b".repeat(237), "z".repeat(17))),
        format!("{}#0dfe46a614216370", "b".repeat(237))
    );
    assert_eq!(
        bounded_session_app_key(&"😀".repeat(128)),
        format!("{}#635c9bc5886c7f1f", "😀".repeat(119))
    );
}

#[tokio::test]
async fn display_resolves_a_bounded_windows_app_key() {
    let (rt, _, _) = setup().await;
    let mut bind: Value = fixture("request session.bind");
    let path = format!("c:\\{}.exe", "a".repeat(293));
    bind["params"]["app"]["identity"]["executableIdentity"] = json!(path);
    let bound = rt
        .dispatch(1, serde_json::from_value(bind).unwrap())
        .await
        .unwrap();
    // Make another app current so resolving by default cannot pass this test.
    rt.dispatch(1, fixture("request session.bind"))
        .await
        .unwrap();
    let mut resolve: Value = fixture("request display.resolve");
    resolve["params"]["source"]["appKey"] = json!(format!(
        "windows:desktop:c:\\{}#ef4c507a7427ccc8",
        "a".repeat(219)
    ));
    let resolved = rt
        .dispatch(1, serde_json::from_value(resolve).unwrap())
        .await
        .unwrap();
    assert_eq!(resolved["windowId"], bound["window"]["windowId"]);
    let registry = rt.registry.lock();
    let CaptureTarget::Window(window) = &registry.bindings.values().next().unwrap().target else {
        panic!("expected a bound window");
    };
    assert_eq!(window.identity.key(), format!("windows:desktop:{path}"));
}

async fn start_stream(rt: &SessionRuntime) -> Uuid {
    let mut resolve: Request = fixture("request display.resolve");
    if let Method::DisplayResolve(DisplayResolve {
        source: Source::TaskSession { app_key, .. },
        ..
    }) = &mut resolve.method
    {
        *app_key = None
    }
    let result = rt.dispatch(1, resolve).await.unwrap();
    let mut start: Request = fixture("request display.start");
    if let Method::DisplayStart(p) = &mut start.method {
        p.target = serde_json::from_value(result["target"].clone()).unwrap();
        p.sources = vec![]
    }
    let reply = rt.dispatch(1, start).await.unwrap();
    serde_json::from_value(reply["attachmentToken"].clone()).unwrap()
}
#[tokio::test]
async fn expired_token_is_refused_before_the_next_cleanup_tick() {
    let (rt, _, _) = setup().await;
    let token = start_stream(&rt).await;
    rt.registry
        .lock()
        .streams
        .values_mut()
        .next()
        .unwrap()
        .created -= ATTACH_TIMEOUT;
    assert!(rt.attach(token).is_err());
    rt.maintain().await;
    assert!(rt.registry.lock().streams.is_empty());
}
#[tokio::test]
async fn physical_input_yields_the_seat_and_ends_the_holders_session() {
    let (rt, backend, _) = setup().await;
    backend.tx.send_modify(|s| s.input_epoch += 1);
    rt.transition(DesktopSessionState::Interactive, &backend.session_status())
        .await;
    let r = rt.registry.lock();
    assert_eq!(r.seat.state, SeatState::Yielded);
    assert_eq!(r.seat.reason, Some(SeatReason::PersonInput));
    assert!(r.seat.holder.is_none());
    assert!(r.sessions.is_empty());
}

#[tokio::test]
async fn lock_revokes_seat_and_capture() {
    let (rt, backend, _) = setup().await;
    let token = start_stream(&rt).await;
    let sink = rt.attach(token).unwrap();
    assert!(rt.attach(token).is_err());
    backend.tx.send_modify(|s| {
        s.session = DesktopSessionState::Locked;
        s.input_epoch += 1
    });
    rt.transition(DesktopSessionState::Interactive, &backend.session_status())
        .await;
    assert!(sink.is_stopped());
    let r = rt.registry.lock();
    assert_eq!(r.seat.reason, Some(SeatReason::SessionLocked));
    assert!(r.sessions.is_empty());
}
#[tokio::test]
async fn session_and_process_idle() {
    let (rt, _, _) = setup().await;
    let mut events = rt.subscribe();
    let open: Value = fixture("request session.open");
    {
        let mut r = rt.registry.lock();
        for session in r.sessions.values_mut() {
            session.used -= SESSION_IDLE
        }
        r.last_used -= PROCESS_IDLE;
    }
    rt.maintain().await;
    assert!(rt.process_idle());
    let Event::SeatChanged(Seat { seat }) = events.try_recv().unwrap() else {
        panic!("Expected a seat release")
    };
    assert!(seat.holder.is_none());
    assert_eq!(seat.reason, Some(SeatReason::HolderEnded));
    assert_eq!(
        value(events.try_recv().unwrap()).unwrap(),
        json!({
            "event": "session.stopped",
            "params": {"sessionId": open["params"]["sessionId"], "reason": "idle"}
        })
    );
    rt.maintain().await;
    assert!(events.is_empty());
}
#[test]
fn walk_budget_stops_on_bytes_nodes_or_cancel() {
    let stop = CancellationToken::new();
    let mut b = WalkBudget::new(stop.clone(), Duration::from_secs(1));
    assert!(!b.admit(&"×".repeat(MAX_TREE_BYTES / 2 + 1)));
    for _ in 0..MAX_ELEMENTS {
        assert!(b.admit("x"))
    }
    assert!(!b.admit("x"));
    let mut b = WalkBudget::new(stop.clone(), Duration::from_secs(1));
    stop.cancel();
    assert!(!b.admit("x"));
}
