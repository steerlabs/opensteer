//! Non-advertising placeholder until the X11 and portal backends are installed.
use driver_core::{media::MediaSink, *};
use tokio::sync::watch;

pub struct LinuxBackend(watch::Sender<DesktopSessionStatus>);
impl LinuxBackend {
    pub fn new() -> std::io::Result<Self> {
        let (tx, _) = watch::channel(DesktopSessionStatus {
            graphical_session_id: std::env::var("XDG_SESSION_ID")
                .ok()
                .filter(|s| !s.is_empty() && s.len() <= 128)
                .unwrap_or_else(|| "linux".into()),
            session: DesktopSessionState::Unknown,
            input_epoch: 0,
        });
        Ok(Self(tx))
    }
}
#[async_trait::async_trait]
impl PlatformBackend for LinuxBackend {
    fn capabilities(&self) -> DriverCapabilities {
        let session = std::env::var("XDG_SESSION_TYPE")
            .unwrap_or_default()
            .to_lowercase();
        let wayland = session == "wayland"
            || (session != "x11" && std::env::var("WAYLAND_DISPLAY").is_ok_and(|s| !s.is_empty()));
        DriverCapabilities {
            backend: if wayland {
                DriverBackend::LinuxWayland
            } else {
                DriverBackend::LinuxX11
            },
            capture: CaptureCapabilities {
                scopes: vec![],
                occluded_windows: false,
                video: false,
                consent: Consent::None,
            },
            input: InputCapabilities {
                scope: InputScope::None,
                background_control: false,
                shared_desktop_input: false,
                elevated_targets: false,
            },
            accessibility_tree: false,
            apps: AppsCapabilities {
                installed: false,
                launch: false,
            },
            owner_input: false,
            owner_views: false,
            apple: AppleCapabilities::default(),
        }
    }
    fn status_changes(&self) -> watch::Receiver<DesktopSessionStatus> {
        self.0.subscribe()
    }
    fn permissions_get(&self) -> Vec<PermissionRemedy> {
        vec![]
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
        Err(DriverError::unsupported())
    }
    async fn list_windows(
        &self,
        _identity: Option<&DesktopAppIdentity>,
        _options: WindowOptions,
    ) -> DriverResult<Vec<NativeWindow>> {
        Err(DriverError::unsupported())
    }
    async fn observe(
        &self,
        _window: &NativeWindow,
        _options: ObserveOptions,
        _budget: WalkBudget,
    ) -> DriverResult<Observation> {
        Err(DriverError::unsupported())
    }
    async fn perform_semantic_action(
        &self,
        _window: &NativeWindow,
        _element: Element<'_>,
        _action: &Action,
        _permit: &InputPermit,
    ) -> DriverResult<()> {
        Err(DriverError::unsupported())
    }
    async fn perform_shared_desktop_action(
        &self,
        _window: &NativeWindow,
        _geometry: &Geometry,
        _action: &Action,
        _permit: &InputPermit,
    ) -> DriverResult<()> {
        Err(DriverError::unsupported())
    }
    async fn display_start(
        &self,
        _target: CaptureTarget,
        _params: DisplayStart,
        _sink: MediaSink,
    ) -> DriverResult<()> {
        Err(DriverError::unsupported())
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
