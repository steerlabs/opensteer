use crate::{media::MediaSink, *};
use std::time::{Duration, Instant};
use tokio::sync::watch;
pub use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopSessionStatus {
    pub graphical_session_id: String,
    pub session: DesktopSessionState,
    /// Monotonic even when a watch receiver coalesces a lock/unlock pair.
    pub input_epoch: u64,
}
pub enum AppSelector<'a> {
    Identity(&'a DesktopAppIdentity),
    Query(&'a str),
}
#[derive(Clone, Default)]
pub struct WindowOptions {
    pub window_id: Option<String>,
}
#[derive(Clone, Debug)]
pub struct NativeWindow {
    pub identity: DesktopAppIdentity,
    pub info: WindowInfo,
    /// Changes when the desktop origin, scale, capture extent or surface changes.
    pub revision: u64,
}
#[derive(Clone, Debug)]
pub enum CaptureTarget {
    Window(Box<NativeWindow>),
    Display {
        display_id: String,
        window_id: String,
    },
}
impl CaptureTarget {
    pub fn window_id(&self) -> &str {
        match self {
            Self::Window(w) => &w.info.window_id,
            Self::Display { window_id, .. } => window_id,
        }
    }
}
pub struct ObserveOptions {
    pub screenshot: bool,
    pub snapshot: String,
}
pub struct Element<'a> {
    pub snapshot: &'a str,
    pub index: usize,
}
#[derive(Clone)]
pub struct WalkBudget {
    pub deadline: Instant,
    pub stop: CancellationToken,
    nodes: usize,
    bytes: usize,
}
impl WalkBudget {
    pub fn new(stop: CancellationToken, limit: Duration) -> Self {
        Self {
            deadline: Instant::now() + limit,
            stop,
            nodes: 0,
            bytes: 0,
        }
    }
    pub fn exhausted(&self) -> bool {
        self.nodes >= MAX_ELEMENTS
            || self.bytes >= MAX_TREE_BYTES
            || self.stop.is_cancelled()
            || Instant::now() >= self.deadline
    }
    pub fn admit(&mut self, line: &str) -> bool {
        if self.exhausted() || self.bytes + line.len() > MAX_TREE_BYTES {
            return false;
        }
        self.nodes += 1;
        self.bytes += line.len();
        true
    }
    pub fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }
}
/// Created only by the registry. Native workers must recheck immediately before delivery.
#[derive(Clone)]
pub struct InputPermit {
    pub(crate) stop: CancellationToken,
    pub(crate) expires: Instant,
    pub(crate) epoch: u64,
    pub(crate) status: watch::Receiver<DesktopSessionStatus>,
}
impl InputPermit {
    pub fn check(&self) -> DriverResult<()> {
        let s = self.status.borrow();
        if self.stop.is_cancelled()
            || self.expires <= Instant::now()
            || s.session != DesktopSessionState::Interactive
            || s.input_epoch != self.epoch
        {
            return Err(DriverError::stopped());
        }
        Ok(())
    }
    pub async fn revoked(&self) {
        tokio::select! {
            _ = self.stop.cancelled() => {},
            _ = tokio::time::sleep_until(self.expires.into()) => {}
        }
    }
}
/// No runtime locks may be held across native calls. Unsupported semantic
/// patterns may return Unsupported only BEFORE making a change, allowing
/// a guarded physical fallback. An ambiguous delivery is OutcomeUnknown.
#[async_trait::async_trait]
pub trait PlatformBackend: Send + Sync + 'static {
    fn capabilities(&self) -> DriverCapabilities;
    fn media(&self) -> Option<DriverMedia> {
        None
    }
    fn session_status(&self) -> DesktopSessionStatus {
        self.status_changes().borrow().clone()
    }
    fn status_changes(&self) -> watch::Receiver<DesktopSessionStatus>;
    /// Refreshes dynamically probeable prerequisites (such as AT-SPI) before reading
    /// capabilities and remedies so recovery takes effect without restarting the helper.
    async fn refresh_permissions(&self) {}
    fn permissions_get(&self) -> Vec<PermissionRemedy>;
    async fn permissions_request(
        &self,
        remedy: PermissionRemedyCode,
    ) -> DriverResult<Vec<PermissionRemedy>>;
    async fn source_pick(&self, source: &Source) -> DriverResult<CaptureTarget>;
    async fn apps_installed(&self, query: &AppsQuery) -> DriverResult<InstalledApps>;
    async fn app_resolve(&self, query: AppSelector<'_>) -> DriverResult<ResolvedApp>;
    async fn app_launch(&self, identity: &DesktopAppIdentity) -> DriverResult<()>;
    async fn list_windows(
        &self,
        identity: Option<&DesktopAppIdentity>,
        options: WindowOptions,
    ) -> DriverResult<Vec<NativeWindow>>;
    async fn observe(
        &self,
        window: &NativeWindow,
        options: ObserveOptions,
        budget: WalkBudget,
    ) -> DriverResult<Observation>;
    async fn perform_semantic_action(
        &self,
        window: &NativeWindow,
        element: Element<'_>,
        action: &Action,
        permit: &InputPermit,
    ) -> DriverResult<()>;
    async fn perform_shared_desktop_action(
        &self,
        window: &NativeWindow,
        geometry: &Geometry,
        action: &Action,
        permit: &InputPermit,
    ) -> DriverResult<()>;
    async fn display_start(
        &self,
        target: CaptureTarget,
        params: DisplayStart,
        sink: MediaSink,
    ) -> DriverResult<()>;
    async fn display_demand(&self, params: &DisplayDemand) -> DriverResult<()>;
    async fn display_refresh(&self, stream_id: &str) -> DriverResult<()>;
    async fn display_stop(&self, stream_id: &str) -> DriverResult<()>;
    async fn display_input(
        &self,
        params: &DisplayInput,
        permit: &InputPermit,
    ) -> DriverResult<InputResult>;
    async fn display_input_reset(&self, stream_id: Option<&str>) -> DriverResult<()>;
}
