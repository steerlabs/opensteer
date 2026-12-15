use crate::{media::MediaSink, registry::*, *};
use parking_lot::Mutex;
use serde_json::Value;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::broadcast;

const ATTACH_TIMEOUT: Duration = Duration::from_secs(30);

pub struct SessionRuntime {
    backend: Arc<dyn PlatformBackend>,
    registry: Mutex<SessionRegistry>,
}
fn value(result: impl serde::Serialize) -> DriverResult<Value> {
    serde_json::to_value(result).map_err(DriverError::failed)
}
fn empty() -> DriverResult<Value> {
    value(Empty {})
}
fn unknown() -> DriverError {
    DriverError::new(
        ErrorCode::OutcomeUnknown,
        "The action may have been delivered. Observe again before continuing.",
    )
}
impl SessionRuntime {
    pub fn new(backend: Arc<dyn PlatformBackend>) -> Arc<Self> {
        let registry = Mutex::new(SessionRegistry::new(backend.status_changes()));
        Arc::new(Self { backend, registry })
    }
    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.registry.lock().events.subscribe()
    }
    pub fn process_idle(&self) -> bool {
        let r = self.registry.lock();
        r.sessions.is_empty() && r.streams.is_empty() && r.last_used.elapsed() >= PROCESS_IDLE
    }
    pub async fn monitor(&self) {
        let mut status = self.backend.status_changes();
        let mut previous = status.borrow().session;
        let mut tick = tokio::time::interval(Duration::from_millis(50));
        loop {
            tokio::select! {
                changed = status.changed() => {
                    if changed.is_err() {
                        self.shutdown().await;
                        return;
                    }
                    let current = status.borrow_and_update().clone();
                    self.transition(previous, &current).await;
                    previous = current.session;
                }
                _ = tick.tick() => self.maintain().await,
            }
        }
    }

    async fn transition(&self, previous: DesktopSessionState, current: &DesktopSessionStatus) {
        let blocked = current.session != DesktopSessionState::Interactive;
        let reset = {
            let mut r = self.registry.lock();
            if current.session != previous {
                let _ = r.events.send(Event::DesktopSession(SessionChanged {
                    session: current.session,
                }));
                let _ = r.events.send(Event::PermissionsChanged(PermissionsChanged {
                    remedies: self.backend.permissions_get(),
                }));
            }
            if blocked {
                for stream in r.streams.values() {
                    stream.sink.stop()
                }
                r.bindings.clear();
                for session in r.sessions.values_mut() {
                    for app in session.apps.values_mut() {
                        app.snapshots.clear()
                    }
                }
            }
            // A mouse event queued before a grant must not revoke the new seat.
            if previous == current.session && !blocked && !r.invalidated(current.input_epoch) {
                return;
            }
            let holder = r.seat.holder.clone();
            let reset = r.revoke(if blocked {
                SeatReason::SessionLocked
            } else {
                SeatReason::PersonInput
            });
            if let Some(h) = holder {
                if let Some(s) = r.sessions.get(&h.session_id) {
                    let owner = s.owner;
                    r.close(owner, &h.session_id);
                }
                let _ = r.events.send(Event::Stopped(Stopped {
                    session_id: h.session_id,
                    reason: StopReason::SeatLost,
                }));
            }
            reset || blocked || previous != current.session
        };
        if reset {
            self.reset().await;
        }
    }
    async fn maintain(&self) {
        let (reset, streams) = {
            let mut r = self.registry.lock();
            let mut reset = r.expired() && r.revoke(SeatReason::Expired);
            let expired: Vec<_> = r
                .sessions
                .iter()
                .filter(|(_, s)| s.used.elapsed() >= SESSION_IDLE)
                .map(|(k, v)| (k.clone(), v.owner))
                .collect();
            for (id, owner) in expired {
                reset |= r.close(owner, &id);
                let _ = r.events.send(Event::Stopped(Stopped {
                    session_id: id,
                    reason: StopReason::Idle,
                }));
            }
            let mut streams = vec![];
            r.streams.retain(|id, s| {
                if s.sink.stalled() || (s.token.is_some() && s.created.elapsed() >= ATTACH_TIMEOUT)
                {
                    s.sink.stop()
                }
                if s.sink.is_stopped() {
                    streams.push(id.clone());
                    false
                } else {
                    true
                }
            });
            (reset, streams)
        };
        if reset {
            self.reset().await
        }
        for id in streams {
            let _ = self.backend.display_stop(&id).await;
        }
    }
    async fn reset(&self) {
        let _ = self.backend.display_input_reset(None).await;
    }
    pub async fn disconnect(&self, owner: u64) {
        let reset = {
            let mut r = self.registry.lock();
            let sessions: Vec<_> = r
                .sessions
                .iter()
                .filter(|(_, s)| s.owner == owner)
                .map(|(id, _)| id.clone())
                .collect();
            let mut reset = false;
            for id in sessions {
                reset |= r.close(owner, &id)
            }
            r.bindings.retain(|_, b| b.owner != owner);
            for stream in r.streams.values().filter(|s| s.binding.owner == owner) {
                stream.sink.stop()
            }
            reset
        };
        if reset {
            self.reset().await
        }
        self.maintain().await;
    }
    pub async fn cancel(&self, owner: u64) {
        let reset = {
            let mut r = self.registry.lock();
            let owned = r
                .seat
                .holder
                .as_ref()
                .and_then(|h| r.sessions.get(&h.session_id))
                .is_some_and(|s| s.owner == owner);
            owned && r.revoke(SeatReason::RevokedByOwner)
        };
        if reset {
            self.reset().await
        }
    }
    pub fn attach(&self, token: Uuid) -> DriverResult<MediaSink> {
        let mut r = self.registry.lock();
        let stream = r
            .streams
            .values_mut()
            .find(|s| {
                s.token == Some(token)
                    && s.created.elapsed() < ATTACH_TIMEOUT
                    && !s.sink.is_stopped()
            })
            .ok_or_else(missing)?;
        stream.token.take();
        stream.sink.attach();
        Ok(stream.sink.clone())
    }
    fn permissions(&self) -> Permissions {
        Permissions {
            capabilities: self.backend.capabilities(),
            remedies: self.backend.permissions_get(),
            session: self.backend.session_status().session,
        }
    }
    fn check_interactive(&self) -> DriverResult<()> {
        if self.backend.session_status().session != DesktopSessionState::Interactive {
            return Err(self
                .backend
                .permissions_get()
                .into_iter()
                .next()
                .map(DriverError::permission)
                .unwrap_or_else(DriverError::stopped));
        }
        Ok(())
    }
    pub async fn dispatch(&self, owner: u64, request: Request) -> DriverResult<Value> {
        request.validate()?;
        self.registry.lock().last_used = Instant::now();
        let timeout = Duration::from_millis(request.timeout_ms.unwrap_or(30000).into());
        let end = Instant::now() + timeout;
        // Action deadlines are handled inside the loop to preserve partial receipts.
        if let Method::SessionAct(p) = request.method {
            self.check_interactive()?;
            return value(self.act(owner, p, end).await?);
        }
        match tokio::time::timeout(timeout, self.handle(owner, request.method, end)).await {
            Ok(v) => v,
            Err(_) => {
                self.cancel(owner).await;
                Err(DriverError::failed("Computer use timed out."))
            }
        }
    }
    async fn handle(&self, owner: u64, method: Method, end: Instant) -> DriverResult<Value> {
        use Method::*;
        match method {
            Hello(p) => {
                if p.min_protocol_version > PROTOCOL_VERSION
                    || p.protocol_version < PROTOCOL_VERSION
                {
                    return Err(DriverError::new(
                        ErrorCode::IncompatibleVersion,
                        "This driver requires protocol 12.",
                    ));
                }
                self.backend.refresh_permissions().await;
                let s = self.backend.session_status();
                let capabilities = self.backend.capabilities();
                value(crate::Hello {
                    protocol_version: PROTOCOL_VERSION,
                    min_protocol_version: PROTOCOL_VERSION,
                    helper_version: env!("CARGO_PKG_VERSION").into(),
                    owner_input_version: p
                        .owner_input_version
                        .filter(|v| *v == 2 && capabilities.owner_input),
                    video_profile: p
                        .video_profile
                        .filter(|v| *v == 1 && capabilities.capture.video),
                    capabilities,
                    remedies: self.backend.permissions_get(),
                    session: s.session,
                    graphical_session_id: s.graphical_session_id,
                    media: self.backend.media(),
                    seat: Some(self.registry.lock().seat.clone()),
                })
            }
            HelperExit(_) => value(Exiting { exiting: true }),
            PermissionsGet(_) => {
                self.backend.refresh_permissions().await;
                value(self.permissions())
            }
            PermissionsRequest(p) => {
                let remedies = self.backend.permissions_request(p.remedy).await?;
                let _ = self.registry.lock().events.send(Event::PermissionsChanged(
                    crate::PermissionsChanged {
                        remedies: remedies.clone(),
                    },
                ));
                value(Permissions {
                    remedies,
                    ..self.permissions()
                })
            }
            SeatState(_) => value(Seat {
                seat: self.registry.lock().seat.clone(),
            }),
            SeatRelease(p) => {
                {
                    let mut r = self.registry.lock();
                    if r.seat.lease_id != Some(p.lease_id) {
                        return Err(denied());
                    }
                    r.revoke(SeatReason::Released);
                }
                self.reset().await;
                value(Seat {
                    seat: self.registry.lock().seat.clone(),
                })
            }
            SessionClose(p) => {
                let release = self.registry.lock().close(owner, &p.session_id);
                if release {
                    self.reset().await
                }
                empty()
            }
            DisplayStop(p) => {
                self.owned_stream(owner, &p.stream_id)?.sink.stop();
                self.maintain().await;
                empty()
            }
            DisplayInputReset(p) => {
                if !self
                    .owned_stream(owner, &p.stream_id)?
                    .sources
                    .contains(&p.source)
                {
                    return Err(denied());
                }
                self.backend.display_input_reset(Some(&p.stream_id)).await?;
                empty()
            }
            DisplayAttach(_) => Err(DriverError::failed("Attach on the media endpoint.")),
            AppsInstalled(p) => value(self.backend.apps_installed(&p).await?),
            AppResolve(p) => value(AppResult {
                app: self.backend.app_resolve(AppSelector::Query(&p.app)).await?,
            }),
            _ => {
                self.check_interactive()?;
                match method {
                    SeatAcquire(p) => {
                        if !self.backend.capabilities().input.shared_desktop_input {
                            return Err(DriverError::unsupported());
                        }
                        value(Seat {
                            seat: self.registry.lock().acquire(owner, p)?,
                        })
                    }
                    SessionOpen(p) => value(self.registry.lock().open(owner, p)?),
                    SessionWindows(p) => value(Windows {
                        windows: self
                            .windows(owner, &p.session_id, &p.app, None, false)
                            .await?,
                    }),
                    SessionBind(p) => {
                        let windows = self
                            .windows(
                                owner,
                                &p.session_id,
                                &p.app,
                                p.window_id.as_deref(),
                                !p.no_launch,
                            )
                            .await?;
                        value(Bound {
                            window: windows.into_iter().find(|w| w.current).ok_or_else(|| {
                                if p.no_launch {
                                    DriverError::new(
                                        ErrorCode::AppNotRunning,
                                        "The app has no open window.",
                                    )
                                } else {
                                    DriverError::stale()
                                }
                            })?,
                        })
                    }
                    SessionObserve(p) => value(Observed {
                        observation: self.observe(owner, p, end).await?,
                    }),

                    WindowResolve(p) => {
                        let (app, window_id) = match p {
                            WindowQuery::Id { window_id } => (None, Some(window_id)),
                            WindowQuery::App { app } => (Some(app), None),
                        };
                        let windows = self
                            .backend
                            .list_windows(app.as_ref(), WindowOptions { window_id })
                            .await?;
                        let w = windows.iter().find(|w| w.info.focused).or(windows.first());
                        value(WindowResult {
                            window_id: w.map(|w| w.info.window_id.clone()),
                            title: w.map(|w| w.info.title.clone()),
                            app: w.map(|w| w.identity.clone()).or(app),
                            unavailable_reason: w
                                .is_none()
                                .then(|| "That window is unavailable.".into()),
                        })
                    }
                    ViewWindows(p) => value(crate::ViewWindows {
                        windows: self
                            .backend
                            .list_windows(Some(&p.app), WindowOptions::default())
                            .await?
                            .into_iter()
                            .take(64)
                            .map(|w| OwnerWindow {
                                window_id: w.info.window_id,
                                title: w.info.title,
                                minimized: Some(w.info.minimized),
                                on_screen: Some(w.info.on_screen),
                            })
                            .collect(),
                    }),
                    DisplayResolve(p) => self.resolve_display(owner, p).await,
                    DisplayStart(p) => self.start_display(owner, p).await,
                    DisplayDemand(p) => {
                        {
                            let mut s = self.owned_stream(owner, &p.stream_id)?;
                            if s.revision.is_some_and(|rev| p.revision <= rev) {
                                return empty();
                            }
                            if !p
                                .sources
                                .iter()
                                .chain(p.warm.iter().flat_map(|w| w.sources.iter()))
                                .all(|src| *src == s.binding.source)
                            {
                                return Err(denied());
                            }
                            s.sources = p.sources.clone();
                            s.revision = Some(p.revision);
                        }
                        self.backend.display_demand(&p).await?;
                        empty()
                    }
                    DisplayRefresh(p) => {
                        self.owned_stream(owner, &p.stream_id)?.sink.refresh();
                        self.backend.display_refresh(&p.stream_id).await?;
                        empty()
                    }
                    DisplayInput(p) => self.input(owner, p).await,
                    _ => unreachable!(),
                }
            }
        }
    }
    async fn windows(
        &self,
        owner: u64,
        id: &str,
        app: &SessionApp,
        wanted: Option<&str>,
        allow_launch: bool,
    ) -> DriverResult<Vec<WindowInfo>> {
        let stop = {
            let mut r = self.registry.lock();
            r.claim(owner, id, app)?;
            r.session(owner, id)?.stop.clone()
        };
        let mut windows = self
            .backend
            .list_windows(Some(&app.identity), WindowOptions::default())
            .await?;
        if windows.is_empty() && allow_launch && wanted.is_none() && !stop.is_cancelled() {
            self.backend.app_launch(&app.identity).await?;
            for _ in 0..40 {
                tokio::select! {
                    _ = stop.cancelled() => return Err(missing()),
                    _ = tokio::time::sleep(Duration::from_millis(100)) => {}
                }
                windows = self
                    .backend
                    .list_windows(Some(&app.identity), WindowOptions::default())
                    .await?;
                if !windows.is_empty() {
                    break;
                }
            }
        }
        if stop.is_cancelled() {
            return Err(missing());
        }
        windows.truncate(64);
        let mut r = self.registry.lock();
        let c = r.claim(owner, id, app)?;
        let previous = c
            .current
            .as_ref()
            .and_then(|k| c.windows.get(k))
            .map(|w| w.info.window_id.clone());
        let selected = wanted
            .or(previous.as_deref())
            .and_then(|id| windows.iter().position(|w| w.info.window_id == id));
        if wanted.is_some() && selected.is_none() {
            return Err(DriverError::stale());
        }
        let selected = selected
            .or_else(|| windows.iter().position(|w| w.info.focused))
            .unwrap_or(0);
        c.windows.clear();
        c.current = None;
        let mut result = vec![];
        for (i, mut w) in windows.into_iter().enumerate() {
            w.info.current = i == selected;
            if w.info.current {
                c.current = Some(w.info.r#ref.clone())
            }
            result.push(w.info.clone());
            c.windows.insert(w.info.r#ref.clone(), w);
        }
        c.snapshots
            .retain(|key, v| c.windows.get(key).is_some_and(|w| v.revision == w.revision));
        Ok(result)
    }
    async fn live(&self, w: &NativeWindow) -> DriverResult<NativeWindow> {
        self.backend
            .list_windows(
                Some(&w.identity),
                WindowOptions {
                    window_id: Some(w.info.window_id.clone()),
                },
            )
            .await?
            .into_iter()
            .find(|v| v.info.window_id == w.info.window_id)
            .ok_or_else(DriverError::stale)
    }
    async fn observe(&self, owner: u64, p: Observe, end: Instant) -> DriverResult<Observation> {
        let (window, stop) = {
            let mut r = self.registry.lock();
            let c = r.claim(owner, &p.session_id, &p.app)?;
            let w = c
                .windows
                .get(&p.window)
                .ok_or_else(DriverError::stale)?
                .clone();
            (w, r.session(owner, &p.session_id)?.stop.clone())
        };
        let mut w = self.live(&window).await?;
        w.info.current = true;
        let snapshot = Uuid::new_v4().to_string();
        let budget = WalkBudget::new(
            stop.clone(),
            end.saturating_duration_since(Instant::now())
                .min(Duration::from_secs(4)),
        );
        let mut obs = tokio::select! {
            _ = stop.cancelled() => return Err(missing()),
            result = self.backend.observe(&w, ObserveOptions {
                screenshot: p.include_screenshot, snapshot: snapshot.clone()
            }, budget) => result?,
        };
        self.check_interactive()?;
        obs.validate()?;
        if obs.snapshot != snapshot
            || obs.window.window_id != w.info.window_id
            || obs.app != p.app.identity
            || self.live(&w).await?.revision != w.revision
        {
            return Err(DriverError::stale());
        }
        let mut r = self.registry.lock();
        let c = r.claim(owner, &p.session_id, &p.app)?;
        c.current = Some(p.window.clone());
        c.windows.insert(p.window.clone(), w.clone());
        for other in c.windows.values_mut() {
            other.info.current = other.info.r#ref == p.window
        }
        obs.windows = c.windows.values().map(|v| v.info.clone()).collect();
        obs.windows.sort_by_key(|w| !w.current);
        c.snapshots.insert(
            p.window,
            Snapshot {
                id: snapshot,
                revision: w.revision,
                geometry: obs.transform.clone(),
                count: obs.element_count,
            },
        );
        r.session(owner, &p.session_id)?.unknown = false;
        Ok(obs)
    }
    async fn act(&self, owner: u64, p: Act, end: Instant) -> DriverResult<ActionReceipt> {
        if p.app.access != Access::ReadWrite {
            return Err(denied());
        }
        let (w, snapshot, permit) = {
            let mut r = self.registry.lock();
            if r.session(owner, &p.session_id)?.unknown {
                return Err(unknown());
            }
            let c = r.claim(owner, &p.session_id, &p.app)?;
            let w = c
                .windows
                .get(&p.window)
                .ok_or_else(DriverError::stale)?
                .clone();
            let permit = r.permit(
                owner,
                &p.session_id,
                p.seat_lease_id,
                &p.app.identity.key(),
                &w.info.window_id,
            )?;
            let c = r.claim(owner, &p.session_id, &p.app)?;
            let snap = c.snapshots.get(&p.window);
            if p.snapshot.is_some() || p.actions.iter().any(|a| a.target().is_some()) {
                let snap = snap.ok_or_else(DriverError::stale)?;
                if p.snapshot.as_ref() != Some(&snap.id) || snap.revision != w.revision {
                    return Err(DriverError::stale());
                }
                for a in &p.actions {
                    match a.target() {
                        Some(Target::Element { index }) if index >= snap.count => {
                            return Err(DriverError::stale());
                        }
                        Some(Target::Pixel { x, y })
                            if x >= snap.geometry.screenshot.width
                                || y >= snap.geometry.screenshot.height =>
                        {
                            return Err(DriverError::stale());
                        }
                        _ => {}
                    }
                }
            }
            c.current = Some(p.window.clone());
            (w, c.snapshots.remove(&p.window), permit)
        };
        let geometry = snapshot.map(|s| s.geometry).unwrap_or(Geometry {
            coordinate_space: CoordinateSpace::Pixels,
            origin: Point {
                x: w.info.frame.x,
                y: w.info.frame.y,
            },
            scale: 1.,
            screenshot: Size {
                width: w.info.frame.width as u32,
                height: w.info.frame.height as u32,
            },
            display_id: None,
            os_scale: None,
        });
        let mut receipt = ActionReceipt {
            performed: vec![],
            error: None,
        };
        for action in &p.actions {
            let perform = async {
                permit.check()?;
                if self.live(&w).await?.revision != w.revision {
                    return Err(DriverError::stale());
                }
                permit.check()?;
                if let Some(Target::Element { index }) = action.target() {
                    let element = Element {
                        snapshot: p.snapshot.as_deref().ok_or_else(DriverError::stale)?,
                        index,
                    };
                    match self
                        .backend
                        .perform_semantic_action(&w, element, action, &permit)
                        .await
                    {
                        Err(e) if e.code == ErrorCode::Unsupported => {}
                        result => return result,
                    }
                }
                permit.check()?;
                self.backend
                    .perform_shared_desktop_action(&w, &geometry, action, &permit)
                    .await
            };
            let result = tokio::select! {
                biased;
                _ = permit.revoked() => Err(unknown()),
                _ = tokio::time::sleep_until(end.into()) => Err(unknown()),
                result = perform => result,
            };
            if let Err(mut e) = result {
                if e.code == ErrorCode::OutcomeUnknown {
                    let reset = {
                        let mut r = self.registry.lock();
                        if let Ok(s) = r.session(owner, &p.session_id) {
                            s.unknown = true;
                        }
                        // A revoked action can finish after the holder switches apps.
                        r.seat.lease_id == p.seat_lease_id && r.revoke(SeatReason::RevokedByOwner)
                    };
                    if reset {
                        self.reset().await;
                    }
                }
                if receipt.performed.is_empty() && e.remedy.is_some() {
                    return Err(e);
                }
                if !receipt.performed.is_empty() && e.code == ErrorCode::StaleObservation {
                    e.code = ErrorCode::Failed
                }
                receipt.error = Some(ActionError {
                    code: e.code,
                    message: e.message,
                    machine_id: None,
                    capability: None,
                });
                break;
            }
            receipt.performed.push(action.receipt());
        }
        Ok(receipt)
    }

    fn owned_stream(
        &self,
        owner: u64,
        id: &str,
    ) -> DriverResult<parking_lot::MappedMutexGuard<'_, StreamEntry>> {
        parking_lot::MutexGuard::try_map(self.registry.lock(), |r| {
            r.streams
                .get_mut(id)
                .filter(|s| s.binding.owner == owner && !s.sink.is_stopped())
        })
        .map_err(|_| missing())
    }
    async fn resolve_display(&self, owner: u64, p: DisplayResolve) -> DriverResult<Value> {
        let capabilities = self.backend.capabilities();
        let target = match &p.source {
            Source::TaskSession {
                session_id,
                app_key,
            } => {
                if !capabilities.capture.video
                    || !capabilities.capture.scopes.contains(&CaptureScope::Window)
                {
                    return Err(DriverError::unsupported());
                }
                let w = {
                    let mut r = self.registry.lock();
                    let s = r.session(owner, session_id)?;
                    let key = app_key
                        .as_ref()
                        .or(s.current.as_ref())
                        .ok_or_else(missing)?;
                    let app = s
                        .apps
                        .get(key)
                        .or_else(|| {
                            s.apps.iter().find_map(|(native, app)| {
                                (bounded_session_app_key(native) == *key).then_some(app)
                            })
                        })
                        .ok_or_else(missing)?;
                    app.current
                        .as_ref()
                        .and_then(|k| app.windows.get(k))
                        .ok_or_else(missing)?
                        .clone()
                };
                CaptureTarget::Window(Box::new(self.live(&w).await?))
            }
            Source::OwnerView { .. } => self.backend.source_pick(&p.source).await?,
        };
        if p.expected_window_id
            .as_ref()
            .is_some_and(|id| id != target.window_id())
        {
            return Err(DriverError::stale());
        }
        let platform = match capabilities.backend {
            DriverBackend::Windows => Platform::Windows,
            _ => Platform::Linux,
        };
        let token = NativeTarget {
            kind: match target {
                CaptureTarget::Window(_) => TargetKind::NativeWindow,
                CaptureTarget::Display { .. } => TargetKind::NativeDisplay,
            },
            platform: Some(platform),
            binding_id: Uuid::new_v4(),
            editing_version: None,
        };
        let result = DisplayResolved {
            window_id: target.window_id().into(),
            target: token.clone(),
        };
        let mut r = self.registry.lock();
        if let Source::TaskSession { session_id, .. } = &p.source {
            r.session(owner, session_id)?;
        }
        r.bindings
            .retain(|_, b| b.owner != owner || b.source != p.source);
        r.bindings.insert(
            token.binding_id,
            Binding {
                owner,
                target,
                source: p.source,
                token,
            },
        );
        value(result)
    }
    async fn start_display(&self, owner: u64, p: DisplayStart) -> DriverResult<Value> {
        let sink = MediaSink::new(p.stream_id.clone());
        let token = Uuid::new_v4();
        let id = p.stream_id.clone();
        let (target, events) = {
            let mut r = self.registry.lock();
            if r.streams.contains_key(&id) {
                return Err(busy());
            }
            let b = r
                .bindings
                .get(&p.target.binding_id)
                .filter(|b| b.owner == owner && b.token == p.target)
                .ok_or_else(missing)?
                .clone();
            if p.sources.iter().any(|s| s != &b.source) {
                return Err(denied());
            }
            let target = b.target.clone();
            r.streams.insert(
                id.clone(),
                StreamEntry {
                    binding: b,
                    sources: p.sources.clone(),
                    token: Some(token),
                    revision: None,
                    created: Instant::now(),
                    sink: sink.clone(),
                    sequence: None,
                },
            );
            (target, r.events.clone())
        };
        let mut states = sink.state();
        if let Err(e) = self.backend.display_start(target, p, sink.clone()).await {
            sink.stop();
            return Err(e);
        }
        tokio::spawn(async move {
            loop {
                let _ = events.send(Event::DisplayState(states.borrow_and_update().clone()));
                tokio::select! {
                    _ = sink.stopped() => break,
                    r = states.changed() => if r.is_err(){break}
                }
            }
            let mut last = states.borrow().clone();
            last.state = StreamState::Stopped;
            last.reason = None;
            let _ = events.send(Event::DisplayState(last));
        });
        value(Started {
            attachment_token: token,
        })
    }
    async fn input(&self, owner: u64, p: DisplayInput) -> DriverResult<Value> {
        let refusal = |reason| {
            value(InputResult {
                sequence: p.sequence,
                outcome: if reason == InputRefusal::Stale {
                    InputOutcome::Stale
                } else {
                    InputOutcome::Refused
                },
                reason: Some(reason),
            })
        };
        let (key, window) = {
            let mut s = self.owned_stream(owner, &p.stream_id)?;
            if !s.sources.contains(&p.source) {
                return refusal(InputRefusal::Unavailable);
            }
            let state = s.sink.state().borrow().clone();
            if s.sequence.is_some_and(|n| n >= p.sequence)
                || state.state != StreamState::Live
                || p.geometry != u64::from(state.generation)
            {
                return refusal(InputRefusal::Stale);
            }
            s.sequence = Some(p.sequence);
            let key = match &s.binding.target {
                CaptureTarget::Window(w) => w.identity.key(),
                _ => String::new(),
            };
            (key, s.binding.target.window_id().to_owned())
        };
        let permit = {
            let r = self.registry.lock();
            let Some(h) = &r.seat.holder else {
                return refusal(InputRefusal::Unavailable);
            };
            r.permit(owner, &h.session_id, r.seat.lease_id, &key, &window)?
        };
        let result = self.backend.display_input(&p, &permit).await?;
        let _ = self
            .registry
            .lock()
            .events
            .send(Event::OwnerInput(OwnerEvent {
                stream_id: p.stream_id,
                source: p.source,
                message: OwnerMessage::Result(result.clone()),
            }));
        value(result)
    }
}
impl SessionRuntime {
    pub async fn shutdown(&self) {
        {
            let mut r = self.registry.lock();
            r.revoke(SeatReason::HolderEnded);
            for session in r.sessions.values() {
                session.stop.cancel()
            }
            for stream in r.streams.values() {
                stream.sink.stop()
            }
        }
        self.reset().await;
        self.maintain().await;
    }
}
#[cfg(test)]
#[path = "runtime_tests.rs"]
mod tests;
