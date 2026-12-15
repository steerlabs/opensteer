use crate::{
    apps, atspi, input,
    media::{self, Capture},
    model::{self, Features},
    session, wayland, x11,
};
use driver_core::{media::MediaSink, *};
use parking_lot::Mutex;
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::watch;

#[derive(Clone, Copy)]
enum TreeProbe {
    Live,
    #[cfg(test)]
    Fixed(bool),
}

pub struct LinuxBackend {
    backend: DriverBackend,
    features: Features,
    tree: AtomicBool,
    tree_probe: TreeProbe,
    login: watch::Receiver<DesktopSessionStatus>,
    input_status: watch::Sender<DesktopSessionStatus>,
    x: Option<Arc<x11::Desktop>>,
    portal: wayland::Desktop,
    access: atspi::Access,
    streams: Mutex<HashMap<String, Arc<media::LiveStream>>>,
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> DriverResult<T> + Send + 'static,
) -> DriverResult<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(DriverError::failed)?
}

impl LinuxBackend {
    pub fn new() -> std::io::Result<Self> {
        let backend = model::select(
            &std::env::var("XDG_SESSION_TYPE").unwrap_or_default(),
            &std::env::var("WAYLAND_DISPLAY").unwrap_or_default(),
        );
        let (login_tx, login) = watch::channel(session::initial());
        let (input_status, _) = watch::channel(login.borrow().clone());
        let tx = input_status.clone();
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        // The helper constructor is synchronous (including --print-capabilities)
        // and can be called inside a Tokio runtime. Keep logind independent of
        // the RPC executor and of any blocked X server or accessibility client.
        std::thread::Builder::new()
            .name("linux-session".into())
            .spawn(move || {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    return;
                };
                rt.block_on(async move {
                    let (ready, wait) = tokio::sync::oneshot::channel();
                    let signals = session::Signals {
                        login: login_tx,
                        input: tx.clone(),
                    };
                    let monitor = tokio::spawn(session::monitor(signals, ready));
                    let platform = async {
                        if backend == DriverBackend::LinuxWayland {
                            (None, wayland::probe().await)
                        } else {
                            let x = if std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty()) {
                                blocking(move || x11::Desktop::probe(tx)).await.ok()
                            } else {
                                None
                            };
                            let features = x.as_ref().map(|x| x.features()).unwrap_or_default();
                            (x, features)
                        }
                    };
                    let ((x, mut features), tree, _) = tokio::join!(
                        platform,
                        atspi::probe(),
                        tokio::time::timeout(Duration::from_secs(2), wait)
                    );
                    features.tree = tree;
                    features.apps = !apps::dirs().is_empty();
                    let _ = send.send((x, features));
                    let _ = monitor.await;
                });
            })?;
        let (x, features) = receive
            .recv_timeout(Duration::from_secs(4))
            .unwrap_or_default();
        let tree = AtomicBool::new(features.tree);
        Ok(Self {
            backend,
            features,
            tree,
            tree_probe: TreeProbe::Live,
            login,
            input_status,
            x,
            portal: wayland::Desktop::default(),
            access: atspi::Access::default(),
            streams: Mutex::default(),
        })
    }
    fn current_features(&self) -> Features {
        Features {
            input: self.input_available(),
            tree: self.tree.load(Ordering::Acquire),
            ..self.features
        }
    }
    fn input_available(&self) -> bool {
        self.backend == DriverBackend::LinuxX11
            && self.x.as_ref().is_some_and(|x| x.input_available())
    }
    async fn refresh_tree(&self) -> bool {
        let available = match self.tree_probe {
            TreeProbe::Live => atspi::probe().await,
            #[cfg(test)]
            TreeProbe::Fixed(value) => value,
        };
        self.tree.store(available, Ordering::Release);
        available
    }
    fn active(&self) -> DriverResult<()> {
        if self.login.borrow().session == DesktopSessionState::Interactive {
            Ok(())
        } else {
            Err(DriverError::stopped())
        }
    }
    fn x(&self) -> DriverResult<Arc<x11::Desktop>> {
        self.x.clone().ok_or_else(|| {
            DriverError::new(ErrorCode::DeviceOffline, "No local X display is available.")
        })
    }
    fn stream(&self, id: &str) -> DriverResult<Arc<media::LiveStream>> {
        self.streams
            .lock()
            .get(id)
            .filter(|s| !s.sink.is_stopped())
            .cloned()
            .ok_or_else(DriverError::stale)
    }
    async fn capture(&self, target: &CaptureTarget) -> DriverResult<Box<dyn Capture>> {
        self.active()?;
        if self.backend == DriverBackend::LinuxWayland {
            return self.portal.capture(target);
        }
        let x = self.x()?;
        let target = target.clone();
        let grab = blocking(move || x11::capture::Grabber::open(&x, &target)).await?;
        Ok(Box::new(grab))
    }
    async fn deliver(
        &self,
        target: CaptureTarget,
        rect: Rect,
        ops: Vec<input::Op>,
        permit: &InputPermit,
        stream: Option<String>,
    ) -> DriverResult<()> {
        permit.check()?;
        if self.backend == DriverBackend::LinuxWayland {
            return Err(DriverError::permission(wayland::remedy(
                PermissionRemedyCode::LinuxPortalRemoteDesktop,
                false,
            )));
        }
        let x = self.x()?;
        let permit = permit.clone();
        let cancel = CancellationToken::new();
        let _guard = cancel.clone().drop_guard();
        blocking(move || x.deliver(&target, rect, ops, &permit, stream.as_deref(), &cancel)).await
    }
}

#[async_trait::async_trait]
impl PlatformBackend for LinuxBackend {
    fn capabilities(&self) -> DriverCapabilities {
        self.current_features().capabilities(self.backend)
    }
    fn media(&self) -> Option<DriverMedia> {
        // Owner-selected portal streams still use the media pipe.
        (self.features.window || self.features.display)
            .then(|| DriverMedia::with_jpeg_fallback(cfg!(feature = "native-media")))
    }
    fn status_changes(&self) -> watch::Receiver<DesktopSessionStatus> {
        self.input_status.subscribe()
    }
    async fn refresh_permissions(&self) {
        let _ = self.refresh_tree().await;
    }
    fn permissions_get(&self) -> Vec<PermissionRemedy> {
        use PermissionRemedyCode::*;
        let features = self.current_features();
        let mut out = vec![];
        let remedy = |code, blocks, detail: &str| PermissionRemedy {
            code,
            blocks,
            detail: detail.into(),
            settings_uri: None,
            requestable: false,
        };
        if self.login.borrow().session != DesktopSessionState::Interactive {
            out.push(remedy(
                DesktopSessionLocked,
                vec![Block::Input, Block::Capture, Block::Tree],
                "Unlock and activate this graphical login session. The driver needs access to logind session status.",
            ));
        }
        if self.backend == DriverBackend::LinuxWayland {
            out.extend(self.portal.remedies(features));
            return out;
        }
        if !features.input {
            out.push(remedy(
                LinuxX11XtestUnavailable,
                vec![Block::Input],
                "Connect to an X server with XTEST and XInput 2.1 enabled for input and physical takeover detection.",
            ));
        }
        if !features.tree {
            out.push(remedy(
                LinuxAtspiDisabled,
                vec![Block::Tree],
                "Enable desktop accessibility and start the AT-SPI2 registry on your session bus.",
            ));
        }
        out
    }
    async fn permissions_request(
        &self,
        remedy: PermissionRemedyCode,
    ) -> DriverResult<Vec<PermissionRemedy>> {
        use PermissionRemedyCode::*;
        let _ = self.refresh_tree().await;
        if self.backend == DriverBackend::LinuxWayland && remedy == LinuxPortalScreencast {
            self.portal
                .request(
                    self.current_features(),
                    false,
                    self.login.clone(),
                    self.input_status.clone(),
                )
                .await?;
        }
        Ok(self.permissions_get())
    }
    async fn source_pick(&self, source: &Source) -> DriverResult<CaptureTarget> {
        if !matches!(source, Source::OwnerView { .. }) {
            return Err(DriverError::unsupported());
        }
        self.active()?;
        if self.backend == DriverBackend::LinuxWayland {
            self.portal
                .request(
                    self.features,
                    false,
                    self.login.clone(),
                    self.input_status.clone(),
                )
                .await
        } else {
            self.x()?.pick(self.login.clone()).await
        }
    }
    async fn apps_installed(&self, q: &AppsQuery) -> DriverResult<InstalledApps> {
        let q = q.clone();
        blocking(move || Ok(apps::installed(q))).await
    }
    async fn app_resolve(&self, q: AppSelector<'_>) -> DriverResult<ResolvedApp> {
        match q {
            AppSelector::Identity(id) => {
                let id = id.clone();
                blocking(move || apps::resolve(AppSelector::Identity(&id))).await
            }
            AppSelector::Query(s) => {
                let s = s.to_owned();
                blocking(move || apps::resolve(AppSelector::Query(&s))).await
            }
        }
    }
    async fn app_launch(&self, id: &DesktopAppIdentity) -> DriverResult<()> {
        self.active()?;
        let id = id.clone();
        blocking(move || apps::launch(&id)).await
    }
    async fn list_windows(
        &self,
        identity: Option<&DesktopAppIdentity>,
        options: WindowOptions,
    ) -> DriverResult<Vec<NativeWindow>> {
        self.active()?;
        if self.backend == DriverBackend::LinuxWayland {
            if !self.tree.load(Ordering::Acquire) && !self.refresh_tree().await {
                return Err(DriverError::permission(wayland::remedy(
                    PermissionRemedyCode::LinuxAtspiDisabled,
                    false,
                )));
            }
            let apps = blocking(|| Ok(apps::scan())).await?;
            return self.access.windows(&apps, identity, options).await;
        }
        let x = self.x()?;
        let app = identity.cloned();
        blocking(move || x.list(app.as_ref(), &options)).await
    }
    async fn observe(
        &self,
        w: &NativeWindow,
        options: ObserveOptions,
        budget: WalkBudget,
    ) -> DriverResult<Observation> {
        self.active()?;
        let mut observed = self.login.clone();
        let before = observed.borrow_and_update().clone();
        let info = &w.info;
        let rect = info.frame;
        let original = Size {
            width: rect.width as u32,
            height: rect.height as u32,
        };
        let mut size = original.fit(1440, 1_150_000);
        let screenshot = if options.screenshot && self.features.task_windows(self.backend) {
            let mut capture = self
                .capture(&CaptureTarget::Window(Box::new(w.clone())))
                .await?;
            let shot = blocking(move || {
                let pic = capture.next(true)?.ok_or_else(|| {
                    DriverError::failed("Restore the minimized window before capturing it.")
                })?;
                if pic.rect != rect {
                    return Err(DriverError::stale());
                }
                pic.image.screenshot()
            })
            .await?;
            size = Size {
                width: shot.width,
                height: shot.height,
            };
            Some(shot)
        } else {
            None
        };
        let scale = rect.width.max(rect.height) / f64::from(size.width.max(size.height));
        let transform = Geometry {
            coordinate_space: CoordinateSpace::Pixels,
            origin: Point {
                x: rect.x,
                y: rect.y,
            },
            scale,
            screenshot: size,
            os_scale: None,
            display_id: None,
        };
        let tree = if self.tree.load(Ordering::Acquire) || self.refresh_tree().await {
            let pid = if let Some(x) = &self.x {
                let x = x.clone();
                let w = w.clone();
                Some(blocking(move || Ok(x.handle(&w)?.owner.pid)).await?)
            } else {
                None
            };
            tokio::select! {
                biased;
                _ = observed.changed() => return Err(DriverError::stopped()),
                tree = self.access.walk(w,pid,options.snapshot.clone(),&transform,budget) => tree?,
            }
        } else {
            atspi::Tree::default()
        };
        if *self.login.borrow() != before {
            return Err(DriverError::stopped());
        }
        let window = Window {
            r#ref: info.r#ref.clone(),
            window_id: info.window_id.clone(),
            frame: rect,
            scale: 1. / scale,
            title: info.title.clone(),
        };
        let obs = Observation {
            app: w.identity.clone(),
            captured_at: now_iso(),
            element_count: tree.count,
            focus_changed: false,
            geometry: size,
            snapshot: options.snapshot,
            windows: vec![info.clone()],
            blocked_by: vec![],
            alone: true,
            screenshot,
            tree: tree.text,
            truncated: tree.truncated,
            window,
            transform,
        };
        obs.validate()?;
        Ok(obs)
    }
    async fn perform_semantic_action(
        &self,
        w: &NativeWindow,
        e: Element<'_>,
        a: &Action,
        permit: &InputPermit,
    ) -> DriverResult<()> {
        permit.check()?;
        if self.backend == DriverBackend::LinuxWayland {
            return Err(DriverError::permission(wayland::remedy(
                PermissionRemedyCode::LinuxPortalRemoteDesktop,
                false,
            )));
        }
        let point =
            tokio::time::timeout(Duration::from_secs(2), self.access.perform(w, e, a, permit))
                .await
                .map_err(|_| input::unknown())??;
        if point.is_none() {
            return Ok(());
        }
        let frame = w.info.frame;
        let g = Geometry {
            coordinate_space: CoordinateSpace::Pixels,
            origin: Point {
                x: frame.x,
                y: frame.y,
            },
            scale: 1.,
            screenshot: Size {
                width: frame.width as u32,
                height: frame.height as u32,
            },
            os_scale: None,
            display_id: None,
        };
        let ops = input::action(a, &g, frame, point)?;
        self.deliver(
            CaptureTarget::Window(Box::new(w.clone())),
            frame,
            ops,
            permit,
            None,
        )
        .await
    }
    async fn perform_shared_desktop_action(
        &self,
        w: &NativeWindow,
        g: &Geometry,
        a: &Action,
        permit: &InputPermit,
    ) -> DriverResult<()> {
        let ops = input::action(a, g, w.info.frame, None)?;
        self.deliver(
            CaptureTarget::Window(Box::new(w.clone())),
            w.info.frame,
            ops,
            permit,
            None,
        )
        .await
    }
    async fn display_start(
        &self,
        target: CaptureTarget,
        p: DisplayStart,
        sink: MediaSink,
    ) -> DriverResult<()> {
        let id = p.stream_id.clone();
        let source = self.capture(&target).await?;
        self.active()?;
        let stream = media::LiveStream::start(target, p, sink, source, self.login.clone())?;
        if let Some(old) = self.streams.lock().insert(id, stream) {
            old.sink.stop();
        }
        Ok(())
    }
    async fn display_demand(&self, p: &DisplayDemand) -> DriverResult<()> {
        self.stream(&p.stream_id)?.demand(p);
        if p.sources.is_empty() {
            self.display_input_reset(Some(&p.stream_id)).await?;
        }
        Ok(())
    }
    async fn display_refresh(&self, id: &str) -> DriverResult<()> {
        self.stream(id)?.sink.refresh();
        Ok(())
    }
    async fn display_stop(&self, id: &str) -> DriverResult<()> {
        let stream = self.streams.lock().remove(id);
        if let Some(s) = stream {
            s.sink.stop();
            self.display_input_reset(Some(id)).await?;
        }
        Ok(())
    }
    async fn display_input(
        &self,
        p: &DisplayInput,
        permit: &InputPermit,
    ) -> DriverResult<InputResult> {
        let result = async {
            permit.check()?;
            let stream = self.stream(&p.stream_id)?;
            let (rect, _) = stream.live(p.geometry)?;
            let mut target = stream.target.clone();
            if let CaptureTarget::Window(w) = &mut target {
                let current = self
                    .list_windows(
                        Some(&w.identity),
                        WindowOptions {
                            window_id: Some(w.info.window_id.clone()),
                        },
                    )
                    .await?
                    .into_iter()
                    .next()
                    .ok_or_else(DriverError::stale)?;
                if current.info.frame != rect {
                    return Err(DriverError::stale());
                }
                **w = current;
            }
            let ops = input::events(&p.events, rect)?;
            stream.live(p.geometry)?;
            self.deliver(target, rect, ops, permit, Some(p.stream_id.clone()))
                .await
        }
        .await;
        let (outcome, reason) = match result {
            Ok(()) => (InputOutcome::Dispatched, None),
            Err(e) => match e.code {
                ErrorCode::StaleObservation => (InputOutcome::Stale, Some(InputRefusal::Stale)),
                ErrorCode::Unsupported => (InputOutcome::Refused, Some(InputRefusal::Unsupported)),
                ErrorCode::OutcomeUnknown => (InputOutcome::Unknown, None),
                ErrorCode::OwnerInControl | ErrorCode::Busy => {
                    (InputOutcome::Refused, Some(InputRefusal::Contended))
                }
                _ => (InputOutcome::Refused, Some(InputRefusal::Unavailable)),
            },
        };
        Ok(InputResult {
            sequence: p.sequence,
            outcome,
            reason,
        })
    }
    async fn display_input_reset(&self, id: Option<&str>) -> DriverResult<()> {
        if let Some(x) = self.x.clone() {
            let id = id.map(str::to_owned);
            blocking(move || x.input.lock().reset(id.as_deref())).await
        } else {
            self.portal.reset(id).await
        }
    }
}
impl Drop for LinuxBackend {
    fn drop(&mut self) {
        for stream in self.streams.get_mut().values() {
            stream.sink.stop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn wayland_window_listing_reports_atspi_even_without_a_portal() {
        let (input_status, login) = watch::channel(DesktopSessionStatus {
            session: DesktopSessionState::Interactive,
            ..session::initial()
        });
        let mut backend = LinuxBackend {
            backend: DriverBackend::LinuxWayland,
            features: Features {
                input: true,
                ..Features::default()
            },
            tree: AtomicBool::new(false),
            tree_probe: TreeProbe::Fixed(false),
            login,
            input_status,
            x: None,
            portal: wayland::Desktop::default(),
            access: atspi::Access::default(),
            streams: Mutex::default(),
        };
        assert!(!backend.capabilities().input.shared_desktop_input);
        assert_eq!(backend.capabilities().input.scope, InputScope::None);
        for display in [false, true] {
            backend.features.display = display;
            let remedies = backend.permissions_get();
            let remedy = remedies
                .iter()
                .find(|r| r.code == PermissionRemedyCode::LinuxAtspiDisabled)
                .unwrap();
            assert_eq!(remedy.blocks, [Block::Tree]);
            assert!(remedy.detail.contains("AT-SPI") && remedy.detail.contains("list app windows"));
            if display {
                let remote = remedies
                    .iter()
                    .find(|r| r.code == PermissionRemedyCode::LinuxPortalRemoteDesktop)
                    .unwrap();
                assert!(!remote.requestable);
            }
            let error = backend
                .list_windows(None, WindowOptions::default())
                .await
                .unwrap_err();
            assert_eq!(error.code, ErrorCode::PermissionRequired);
            assert_eq!(error.remedy.as_deref(), Some(remedy));
        }
        // Dynamic AT-SPI recovery updates capabilities and remedies without restarting the helper.
        backend.tree_probe = TreeProbe::Fixed(true);
        backend.refresh_permissions().await;
        assert!(backend.capabilities().accessibility_tree);
        assert!(
            backend
                .permissions_get()
                .iter()
                .all(|r| r.code != PermissionRemedyCode::LinuxAtspiDisabled)
        );
    }
}
