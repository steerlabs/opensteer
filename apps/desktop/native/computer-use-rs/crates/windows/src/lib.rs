#![cfg(windows)]
mod accessibility;
mod capture;
#[path = "windows.rs"]
mod discovery;
mod encoder;
mod input;
mod media;
mod session;
use crate::{accessibility::Accessibility, discovery::Catalog, input::Input, media::Streams};
use driver_core::media::MediaSink;
use parking_lot::Mutex;
use std::sync::Arc;
use tokio::sync::watch;

use driver_core::*;
use windows::Win32::System::{
    Com::*,
    WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
};
fn wide_string(buf: &[u16]) -> String {
    String::from_utf16_lossy(&buf[..buf.iter().position(|u| *u == 0).unwrap_or(buf.len())])
}
struct Com;
impl Com {
    fn enter() -> DriverResult<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED)
                .ok()
                .map_err(DriverError::failed)?;
            if let Err(e) = RoInitialize(RO_INIT_MULTITHREADED) {
                CoUninitialize();
                return Err(DriverError::failed(e));
            }
        }
        Ok(Self)
    }
}
impl Drop for Com {
    fn drop(&mut self) {
        unsafe {
            RoUninitialize();
            CoUninitialize();
        }
    }
}
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> DriverResult<T> + Send + 'static,
) -> DriverResult<T> {
    tokio::task::spawn_blocking(move || {
        let _com = Com::enter()?;
        f()
    })
    .await
    .map_err(DriverError::failed)?
}
pub struct WindowsBackend {
    catalog: Arc<Catalog>,
    status: watch::Receiver<DesktopSessionStatus>,
    uia: Accessibility,
    media: Option<DriverMedia>,
    streams: Streams,
    input: Mutex<Input>,
}
impl WindowsBackend {
    pub fn new() -> std::io::Result<Self> {
        let catalog = Arc::new(Catalog::default());
        let status = session::start(catalog.clone())?;
        Ok(Self {
            catalog,
            status,
            uia: Accessibility::new()?,
            media: capture::supported()
                .then(|| DriverMedia::with_jpeg_fallback(encoder::h264_available())),
            streams: Streams::default(),
            input: Mutex::default(),
        })
    }
    fn physical(
        &self,
        w: &NativeWindow,
        point: Option<Point>,
        a: &Action,
        permit: &InputPermit,
    ) -> DriverResult<()> {
        let stamp = self.catalog.lookup(w)?;
        let mut input = self.input.lock();
        let result = input.action(stamp, w, point, a, permit);
        if result.as_ref().is_err_and(|e| e.code != ErrorCode::Busy) {
            let _ = input.reset(None);
        }
        result
    }
}
#[async_trait::async_trait]
impl PlatformBackend for WindowsBackend {
    fn capabilities(&self) -> DriverCapabilities {
        let capture = self.media.is_some();
        DriverCapabilities {
            backend: DriverBackend::Windows,
            capture: CaptureCapabilities {
                scopes: if capture {
                    vec![CaptureScope::Window, CaptureScope::Display]
                } else {
                    vec![]
                },
                occluded_windows: capture,
                video: capture,
                consent: Consent::None,
            },
            input: InputCapabilities {
                scope: InputScope::SharedDesktop,
                background_control: false,
                shared_desktop_input: true,
                elevated_targets: false,
            },
            accessibility_tree: true,
            apps: AppsCapabilities {
                installed: true,
                launch: true,
            },
            owner_input: capture,
            owner_views: capture,
            apple: AppleCapabilities::default(),
        }
    }
    fn media(&self) -> Option<DriverMedia> {
        self.media.clone()
    }
    fn status_changes(&self) -> watch::Receiver<DesktopSessionStatus> {
        self.status.clone()
    }
    fn permissions_get(&self) -> Vec<PermissionRemedy> {
        use PermissionRemedyCode::*;
        let mut remedies = vec![];
        let (code, detail) = match self.status.borrow().session {
            DesktopSessionState::Interactive => (None, ""),
            DesktopSessionState::Locked => (
                Some(DesktopSessionLocked),
                "Unlock this computer to resume app control.",
            ),
            DesktopSessionState::SecureDesktop => (
                Some(WindowsSecureDesktop),
                "Return to the Windows desktop after answering the secure prompt.",
            ),
            _ => (
                Some(WindowsSessionDisconnected),
                "Reconnect to this Windows session.",
            ),
        };
        if let Some(code) = code {
            remedies.push(PermissionRemedy {
                code,
                blocks: vec![Block::Capture, Block::Input, Block::Tree],
                detail: detail.into(),
                settings_uri: None,
                requestable: false,
            })
        }
        if self.media.is_none() {
            remedies.push(PermissionRemedy {
                code: WindowsGraphicsCaptureUnavailable,
                blocks: vec![Block::Capture],
                detail: "Windows Graphics Capture is unavailable on this desktop.".into(),
                settings_uri: None,
                requestable: false,
            })
        }
        remedies
    }
    async fn permissions_request(
        &self,
        _: PermissionRemedyCode,
    ) -> DriverResult<Vec<PermissionRemedy>> {
        Ok(self.permissions_get())
    }
    async fn source_pick(&self, _: &Source) -> DriverResult<CaptureTarget> {
        let catalog = self.catalog.clone();
        blocking(move || discovery::pick(&catalog)).await
    }
    async fn apps_installed(&self, q: &AppsQuery) -> DriverResult<InstalledApps> {
        let catalog = self.catalog.clone();
        let query = q.query.to_lowercase();
        let list = blocking(move || catalog.apps())
            .await?
            .into_iter()
            .filter(|a| {
                a.identity.name().to_lowercase().contains(&query)
                    || a.path.to_lowercase().contains(&query)
            })
            .collect::<Vec<_>>();
        Ok(InstalledApps {
            total: list.len(),
            apps: list
                .into_iter()
                .skip(q.offset)
                .take(q.limit)
                .map(|app| InstalledApp {
                    identity: app.identity,
                    running: app.running,
                    icon_png: None,
                })
                .collect(),
        })
    }
    async fn app_resolve(&self, query: AppSelector<'_>) -> DriverResult<ResolvedApp> {
        let catalog = self.catalog.clone();
        let (q, app) = match query {
            AppSelector::Query(s) => (s.to_owned(), None),
            AppSelector::Identity(i) => (String::new(), Some(i.clone())),
        };
        blocking(move || catalog.resolve(&q, app.as_ref())).await
    }
    async fn app_launch(&self, identity: &DesktopAppIdentity) -> DriverResult<()> {
        let catalog = self.catalog.clone();
        let app = identity.clone();
        blocking(move || catalog.launch(&app)).await
    }
    async fn list_windows(
        &self,
        identity: Option<&DesktopAppIdentity>,
        options: WindowOptions,
    ) -> DriverResult<Vec<NativeWindow>> {
        let catalog = self.catalog.clone();
        let app = identity.cloned();
        blocking(move || catalog.windows(app.as_ref(), options.window_id.as_deref())).await
    }
    async fn observe(
        &self,
        w: &NativeWindow,
        options: ObserveOptions,
        budget: WalkBudget,
    ) -> DriverResult<Observation> {
        let stamp = self.catalog.lookup(w)?;
        let window = w.clone();
        let stop = budget.stop.clone();
        let (transform, screenshot) =
            blocking(move || capture::observe(stamp, &window, options.screenshot, stop)).await?;
        let tree = self
            .uia
            .tree(stamp, transform.clone(), options.snapshot.clone(), budget)
            .await?;
        Ok(Observation {
            app: w.identity.clone(),
            captured_at: now_iso(),
            element_count: tree.count,
            focus_changed: false,
            geometry: transform.screenshot,
            snapshot: options.snapshot,
            windows: vec![w.info.clone()],
            blocked_by: vec![],
            alone: true,
            screenshot,
            tree: tree.text,
            truncated: tree.truncated,
            window: Window {
                r#ref: w.info.r#ref.clone(),
                window_id: w.info.window_id.clone(),
                frame: w.info.frame,
                scale: 1. / transform.scale,
                title: w.info.title.clone(),
            },
            transform,
        })
    }
    async fn perform_semantic_action(
        &self,
        w: &NativeWindow,
        element: Element<'_>,
        action: &Action,
        permit: &InputPermit,
    ) -> DriverResult<()> {
        let stamp = self.catalog.lookup(w)?;
        if let Some(point) = self.uia.action(stamp, element, action, permit).await? {
            self.physical(w, Some(point), action, permit)?
        }
        Ok(())
    }
    async fn perform_shared_desktop_action(
        &self,
        w: &NativeWindow,
        g: &Geometry,
        a: &Action,
        permit: &InputPermit,
    ) -> DriverResult<()> {
        let point = match a.target() {
            Some(Target::Pixel { x, y }) => Some(g.desktop(Point {
                x: x.into(),
                y: y.into(),
            })),
            Some(Target::Element { .. }) => return Err(DriverError::unsupported()),
            None => None,
        };
        self.physical(w, point, a, permit)
    }
    async fn display_start(
        &self,
        target: CaptureTarget,
        p: DisplayStart,
        sink: MediaSink,
    ) -> DriverResult<()> {
        self.streams.start(&self.catalog, target, p, sink)
    }
    async fn display_demand(&self, p: &DisplayDemand) -> DriverResult<()> {
        self.streams.demand(p)
    }
    async fn display_refresh(&self, id: &str) -> DriverResult<()> {
        self.streams.refresh(id)
    }
    async fn display_stop(&self, id: &str) -> DriverResult<()> {
        self.streams.stop(id);
        self.display_input_reset(Some(id)).await
    }
    async fn display_input(
        &self,
        p: &DisplayInput,
        permit: &InputPermit,
    ) -> DriverResult<InputResult> {
        let (stamp, frame, surface) = self.streams.input(&p.stream_id, p.geometry)?;
        let mut input = self.input.lock();
        let (outcome, reason) = match input.display(stamp, frame, surface, p, permit) {
            Ok(()) => (InputOutcome::Dispatched, None),
            Err(e) => {
                let _ = input.reset(Some(&p.stream_id));
                match e.code {
                    ErrorCode::Unsupported => {
                        (InputOutcome::Refused, Some(InputRefusal::Unsupported))
                    }
                    ErrorCode::Busy => (InputOutcome::Refused, Some(InputRefusal::Contended)),
                    ErrorCode::StaleObservation => (InputOutcome::Stale, Some(InputRefusal::Stale)),
                    ErrorCode::OutcomeUnknown => (InputOutcome::Unknown, None),
                    _ => return Err(e),
                }
            }
        };
        Ok(InputResult {
            sequence: p.sequence,
            outcome,
            reason,
        })
    }
    async fn display_input_reset(&self, stream: Option<&str>) -> DriverResult<()> {
        self.input.lock().reset(stream)
    }
}
