//! Field order is significant. Required nullable fields and omitted optionals
//! have distinct serde rules, just as they do in computer-use-driver.ts.
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

fn nullable<'de, T: Deserialize<'de>, D: Deserializer<'de>>(d: D) -> Result<T, D::Error> {
    T::deserialize(d)
}
fn optional<'de, T: Deserialize<'de>, D: Deserializer<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

pub const PROTOCOL_VERSION: u16 = 12;
pub const MAX_ELEMENTS: usize = 1500;
pub const MAX_TREE_BYTES: usize = 32000;
pub const MAX_ACTIONS: usize = 32;
pub const MAX_LEASE_MS: u32 = 900_000;
pub(crate) const MAX_SESSION_APP_KEY: usize = 255;
pub const MAX_SAFE: u64 = 9_007_199_254_740_991;
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DriverBackend {
    Macos,
    Windows,
    LinuxX11,
    LinuxWayland,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CaptureScope {
    Window,
    Display,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InputScope {
    BackgroundWindow,
    SharedDesktop,
    None,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DesktopSessionState {
    Interactive,
    Locked,
    LockedAvailable,
    Inactive,
    SecureDesktop,
    Disconnected,
    Unknown,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Consent {
    None,
    PerSession,
    PerCapture,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PermissionRemedyCode {
    MacosScreenRecording,
    MacosAccessibility,
    MacosFullDiskAccess,
    MacosAutomation,
    WindowsSecureDesktop,
    WindowsElevatedTarget,
    WindowsGraphicsCaptureUnavailable,
    WindowsSessionDisconnected,
    LinuxPortalScreencast,
    LinuxPortalRemoteDesktop,
    LinuxPortalUnavailable,
    LinuxX11XtestUnavailable,
    LinuxAtspiDisabled,
    DesktopSessionLocked,
    DriverUpdateRequired,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Block {
    Capture,
    Input,
    Tree,
    Apps,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorCode {
    DeviceAccessOff,
    DeviceOffline,
    PermissionRequired,
    AppNotAllowed,
    AppNotFound,
    AppNotRunning,
    NoSession,
    Busy,
    SeatBusy,
    OwnerInControl,
    StaleObservation,
    StoppedByUser,
    Unsupported,
    Failed,
    OutcomeUnknown,
    DeliveryUnconfirmed,
    IncompatibleVersion,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PermissionRemedy {
    pub code: PermissionRemedyCode,
    pub blocks: Vec<Block>,
    pub detail: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub settings_uri: Option<String>,
    pub requestable: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DriverError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub remedy: Option<Box<PermissionRemedy>>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ErrorResponse {
    pub id: u64,
    pub error: DriverError,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionError {
    pub code: ErrorCode,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub machine_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub capability: Option<String>,
    pub message: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionReceipt {
    #[serde(deserialize_with = "nullable")]
    pub error: Option<ActionError>,
    pub performed: Vec<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureCapabilities {
    pub scopes: Vec<CaptureScope>,
    pub occluded_windows: bool,
    pub video: bool,
    pub consent: Consent,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputCapabilities {
    pub scope: InputScope,
    pub background_control: bool,
    pub shared_desktop_input: bool,
    pub elevated_targets: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppsCapabilities {
    pub installed: bool,
    pub launch: bool,
}
#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppleCapabilities {
    pub protected_login_text: bool,
    pub password_sign_in: bool,
    pub card_use: bool,
    pub iphone_bridge: bool,
    pub locked_use: bool,
    pub apple_data: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DriverCapabilities {
    pub backend: DriverBackend,
    pub capture: CaptureCapabilities,
    pub input: InputCapabilities,
    pub accessibility_tree: bool,
    pub apps: AppsCapabilities,
    pub owner_input: bool,
    pub owner_views: bool,
    pub apple: AppleCapabilities,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Permissions {
    pub capabilities: DriverCapabilities,
    pub remedies: Vec<PermissionRemedy>,
    pub session: DesktopSessionState,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SeatState {
    Free,
    Held,
    Yielded,
    Revoked,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SeatScope {
    App,
    Window,
    Display,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SeatReason {
    PersonInput,
    SessionLocked,
    Expired,
    Released,
    RevokedByOwner,
    HolderEnded,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeatHolder {
    pub session_id: String,
    #[serde(deserialize_with = "nullable")]
    pub run_id: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConsentRequest {
    pub scope: SeatScope,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub app_key: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub window_id: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeatConsent {
    pub scope: SeatScope,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub app_key: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub window_id: Option<String>,
    pub granted_at: String,
    pub expires_at: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PhysicalInputSeatLease {
    #[serde(deserialize_with = "nullable")]
    pub lease_id: Option<Uuid>,
    pub graphical_session_id: String,
    pub state: SeatState,
    #[serde(deserialize_with = "nullable")]
    pub holder: Option<SeatHolder>,
    #[serde(deserialize_with = "nullable")]
    pub consent: Option<SeatConsent>,
    pub since: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub reason: Option<SeatReason>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeatAcquire {
    pub session_id: String,
    #[serde(deserialize_with = "nullable")]
    pub run_id: Option<String>,
    pub consent: ConsentRequest,
    pub ttl_ms: u32,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeatRelease {
    pub lease_id: Uuid,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Seat {
    pub seat: PhysicalInputSeatLease,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HelloParams {
    pub protocol_version: u16,
    pub min_protocol_version: u16,
    pub client_version: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub owner_input_version: Option<u32>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub video_profile: Option<u32>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[repr(u8)]
pub enum MediaCodecName {
    H264 = 1,
    Jpeg = 2,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DriverMedia {
    pub wire_version: u8,
    pub codecs: Vec<MediaCodecName>,
}
impl DriverMedia {
    pub fn with_jpeg_fallback(h264: bool) -> Self {
        use MediaCodecName::*;
        Self {
            wire_version: crate::media::VERSION,
            codecs: if h264 { vec![H264, Jpeg] } else { vec![Jpeg] },
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Hello {
    pub protocol_version: u16,
    pub min_protocol_version: u16,
    pub helper_version: String,
    pub capabilities: DriverCapabilities,
    pub remedies: Vec<PermissionRemedy>,
    pub session: DesktopSessionState,
    pub graphical_session_id: String,
    #[serde(deserialize_with = "nullable")]
    pub seat: Option<PhysicalInputSeatLease>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub owner_input_version: Option<u32>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub video_profile: Option<u32>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub media: Option<DriverMedia>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Access {
    Read,
    ReadWrite,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Risk {
    Standard,
    Elevated,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WindowsKind {
    Desktop,
    Packaged,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "platform",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum DesktopAppIdentity {
    Macos {
        bundle_id: String,
        display_name: String,
        #[serde(deserialize_with = "nullable")]
        team_id: Option<String>,
    },
    Windows {
        kind: WindowsKind,
        #[serde(deserialize_with = "nullable")]
        app_user_model_id: Option<String>,
        #[serde(deserialize_with = "nullable")]
        package_family: Option<String>,
        executable_identity: String,
        #[serde(deserialize_with = "nullable")]
        publisher_identity: Option<String>,
        display_name: String,
    },
    Linux {
        #[serde(deserialize_with = "nullable")]
        desktop_id: Option<String>,
        #[serde(deserialize_with = "nullable")]
        package_identity: Option<String>,
        executable_identity: String,
        display_name: String,
    },
}
/// Match boundedComputerUseSessionAppKey in the protocol. Only session display
/// lookups use the wire name. Claims and seat consent keep the full identity.
pub(crate) fn bounded_session_app_key(key: &str) -> String {
    let units: Vec<_> = key.encode_utf16().collect();
    if units.len() <= MAX_SESSION_APP_KEY {
        return key.to_owned();
    }
    let fnv1a = |basis: u32| {
        units.iter().fold(basis, |hash, &unit| {
            (hash ^ u32::from(unit)).wrapping_mul(0x01000193)
        })
    };
    let digest = format!("{:08x}{:08x}", fnv1a(0x811c9dc5), fnv1a(0x050c5d1f));
    let mut end = MAX_SESSION_APP_KEY - digest.len() - 1;
    if (0xd800..=0xdbff).contains(&units[end - 1]) {
        end -= 1;
    }
    let prefix = String::from_utf16(&units[..end]).expect("complete UTF-16 prefix");
    format!("{prefix}#{digest}")
}

impl DesktopAppIdentity {
    pub fn key(&self) -> String {
        match self {
            Self::Macos { bundle_id, .. } => format!("macos:{}", bundle_id.to_lowercase()),
            Self::Windows {
                kind: WindowsKind::Desktop,
                executable_identity,
                ..
            } => format!("windows:desktop:{}", executable_identity.to_lowercase()),
            Self::Windows {
                app_user_model_id,
                package_family,
                executable_identity,
                ..
            } => format!(
                "windows:packaged:{}",
                app_user_model_id
                    .as_ref()
                    .or(package_family.as_ref())
                    .unwrap_or(executable_identity)
                    .to_lowercase()
            ),
            Self::Linux {
                desktop_id,
                package_identity,
                executable_identity,
                ..
            } => format!(
                "linux:{}",
                desktop_id
                    .as_ref()
                    .or(package_identity.as_ref())
                    .unwrap_or(executable_identity)
            ),
        }
    }
    pub fn name(&self) -> &str {
        match self {
            Self::Macos { display_name, .. }
            | Self::Windows { display_name, .. }
            | Self::Linux { display_name, .. } => display_name,
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionApp {
    pub access: Access,
    pub identity: DesktopAppIdentity,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstalledApp {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub icon_png: Option<String>,
    pub identity: DesktopAppIdentity,
    pub running: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstalledApps {
    pub apps: Vec<InstalledApp>,
    pub total: usize,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedApp {
    pub allowed: bool,
    pub identity: DesktopAppIdentity,
    pub path: String,
    #[serde(deserialize_with = "nullable")]
    pub reason: Option<String>,
    pub risk: Risk,
    pub running: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppResult {
    pub app: ResolvedApp,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CoordinateSpace {
    Points,
    Pixels,
}
#[derive(Copy, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}
#[derive(Copy, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Size {
    pub width: u32,
    pub height: u32,
}
#[derive(Copy, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Geometry {
    pub coordinate_space: CoordinateSpace,
    pub origin: Point,
    pub scale: f64,
    pub screenshot: Size,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub os_scale: Option<f64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub display_id: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnerWindow {
    pub window_id: String,
    pub title: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub minimized: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub on_screen: Option<bool>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WindowInfo {
    pub window_id: String,
    pub title: String,
    pub minimized: bool,
    pub on_screen: bool,
    pub focused: bool,
    pub main: bool,
    pub r#ref: String,
    pub modal: bool,
    pub current: bool,
    pub frame: Rect,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Window {
    pub r#ref: String,
    pub window_id: String,
    pub frame: Rect,
    pub scale: f64,
    pub title: String,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BlockerKind {
    Dialog,
    Menu,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Blocker {
    pub window_id: String,
    pub title: String,
    pub kind: BlockerKind,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Mime {
    #[serde(rename = "image/jpeg")]
    Jpeg,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Screenshot {
    pub base64: String,
    pub height: u32,
    pub mime: Mime,
    pub width: u32,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Observation {
    pub app: DesktopAppIdentity,
    pub captured_at: String,
    pub element_count: usize,
    pub focus_changed: bool,
    pub geometry: Size,
    pub snapshot: String,
    pub windows: Vec<WindowInfo>,
    pub blocked_by: Vec<Blocker>,
    pub alone: bool,
    #[serde(deserialize_with = "nullable")]
    pub screenshot: Option<Screenshot>,
    pub tree: String,
    pub truncated: bool,
    pub window: Window,
    pub transform: Geometry,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Observed {
    pub observation: Observation,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Windows {
    pub windows: Vec<WindowInfo>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Bound {
    pub window: WindowInfo,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ViewWindows {
    pub windows: Vec<OwnerWindow>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WindowResult {
    #[serde(deserialize_with = "nullable")]
    pub window_id: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub app: Option<DesktopAppIdentity>,
    #[serde(deserialize_with = "nullable")]
    pub title: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub unavailable_reason: Option<String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Button {
    Left,
    Middle,
    Right,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Direction {
    Up,
    Down,
    Left,
    Right,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LoginField {
    Username,
    Password,
    Code,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Text {
    Plain(String),
    Login {
        #[serde(rename = "loginRef")]
        login_ref: String,
        field: LoginField,
    },
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Target {
    Element { index: usize },
    Pixel { x: u32, y: u32 },
}
fn left() -> Button {
    Button::Left
}
fn one() -> u8 {
    1
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Click {
        #[serde(default = "left")]
        button: Button,
        #[serde(default = "one")]
        count: u8,
        target: Target,
    },
    Type {
        #[serde(default, deserialize_with = "optional")]
        target: Option<Target>,
        text: Text,
    },
    Key {
        keys: String,
    },
    SetValue {
        index: usize,
        value: String,
    },
    Scroll {
        amount: u8,
        direction: Direction,
        target: Target,
    },
}
impl Serialize for Action {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = s.serialize_map(None)?;
        match self {
            Self::Click {
                button,
                count,
                target,
            } => {
                map.serialize_entry("button", button)?;
                map.serialize_entry("count", count)?;
                map.serialize_entry("target", target)?;
                map.serialize_entry("type", "click")?;
            }
            Self::Type { target, text } => {
                if let Some(t) = target {
                    map.serialize_entry("target", t)?
                }
                map.serialize_entry("text", text)?;
                map.serialize_entry("type", "type")?;
            }
            Self::Key { keys } => {
                map.serialize_entry("keys", keys)?;
                map.serialize_entry("type", "key")?;
            }
            Self::SetValue { index, value } => {
                map.serialize_entry("index", index)?;
                map.serialize_entry("type", "setValue")?;
                map.serialize_entry("value", value)?;
            }
            Self::Scroll {
                amount,
                direction,
                target,
            } => {
                map.serialize_entry("amount", amount)?;
                map.serialize_entry("direction", direction)?;
                map.serialize_entry("target", target)?;
                map.serialize_entry("type", "scroll")?;
            }
        }
        map.end()
    }
}
impl Action {
    pub fn target(&self) -> Option<Target> {
        match self {
            Self::Click { target, .. } | Self::Scroll { target, .. } => Some(*target),
            Self::SetValue { index, .. } => Some(Target::Element { index: *index }),
            Self::Type { target, .. } => *target,
            Self::Key { .. } => None,
        }
    }
    pub fn receipt(&self) -> String {
        match self {
            Self::Click { .. } => "Clicked",
            Self::Type { .. } => "Typed text",
            Self::Key { .. } => "Pressed keys",
            Self::SetValue { .. } => "Set value",
            Self::Scroll { .. } => "Scrolled",
        }
        .into()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Source {
    TaskSession {
        session_id: String,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional"
        )]
        app_key: Option<String>,
    },
    OwnerView {
        view_id: String,
        generation: u64,
    },
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Platform {
    Windows,
    Linux,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TargetKind {
    MacWindow,
    NativeWindow,
    NativeDisplay,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeTarget {
    pub kind: TargetKind,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub platform: Option<Platform>,
    pub binding_id: Uuid,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub editing_version: Option<u8>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DisplayResolve {
    pub source: Source,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub owner_input_version: Option<u32>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub expected_window_id: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DisplayResolved {
    pub target: NativeTarget,
    pub window_id: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DisplayStart {
    pub stream_id: String,
    pub target: NativeTarget,
    pub sources: Vec<Source>,
    pub max_long_side: u16,
    pub max_fps: u16,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "nullable"
    )]
    pub max_bitrate: Option<Option<u32>>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Warm {
    pub sources: Vec<Source>,
    pub duration_ms: u32,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DisplayDemand {
    pub stream_id: String,
    pub revision: u64,
    pub sources: Vec<Source>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "nullable"
    )]
    pub max_bitrate: Option<Option<u32>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub warm: Option<Warm>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub max_long_side: Option<u16>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Stream {
    pub stream_id: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Attach {
    pub token: Uuid,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Started {
    pub attachment_token: Uuid,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Phase {
    Down,
    Move,
    Up,
    Cancel,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Nav {
    Back,
    Home,
    Recents,
    Notifications,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Modifier {
    Alt,
    Control,
    Meta,
    Shift,
    Primary,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum KeyAction {
    Down,
    Up,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EditingCommand {
    SelectAll,
    Undo,
    Redo,
    MoveBackward,
    MoveForward,
    MoveUp,
    MoveDown,
    MoveWordLeft,
    MoveWordRight,
    MoveWordLeftAndModifySelection,
    MoveWordRightAndModifySelection,
    MoveToLeftEndOfLine,
    MoveToRightEndOfLine,
    MoveToLeftEndOfLineAndModifySelection,
    MoveToRightEndOfLineAndModifySelection,
    MoveToBeginningOfLine,
    MoveToEndOfLine,
    MoveToBeginningOfLineAndModifySelection,
    MoveToEndOfLineAndModifySelection,
    MoveToBeginningOfParagraph,
    MoveToEndOfParagraph,
    MoveToBeginningOfParagraphAndModifySelection,
    MoveToEndOfParagraphAndModifySelection,
    MoveToBeginningOfDocument,
    MoveToEndOfDocument,
    MoveToBeginningOfDocumentAndModifySelection,
    MoveToEndOfDocumentAndModifySelection,
    DeleteBackward,
    DeleteForward,
    DeleteWordBackward,
    DeleteWordForward,
    DeleteToBeginningOfLine,
    DeleteToEndOfLine,
    DeleteToEndOfParagraph,
    Transpose,
    Yank,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Edit {
    pub context_id: Uuid,
    pub text: String,
    pub before: String,
    pub after: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClipboardItem {
    pub r#type: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub name: Option<String>,
    pub size: u32,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum InputEvent {
    Pointer {
        phase: Phase,
        x: f64,
        y: f64,
        t: f64,
    },
    Scroll {
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
    },
    Nav {
        to: Nav,
    },
    Text {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional"
        )]
        insert: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional"
        )]
        delete_backward: Option<u8>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional"
        )]
        submit: Option<bool>,
    },
    Key {
        action: KeyAction,
        code: String,
        key: String,
        modifiers: Vec<Modifier>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional"
        )]
        location: Option<u8>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional"
        )]
        repeat: Option<bool>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional"
        )]
        text: Option<String>,
    },
    Command {
        command: EditingCommand,
        context_id: Uuid,
    },
    Edit {
        edit: Edit,
    },
    Copy {
        context_id: Uuid,
    },
    Cut {
        context_id: Uuid,
    },
    Paste {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional"
        )]
        text: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional"
        )]
        context_id: Option<Uuid>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional"
        )]
        items: Option<Vec<ClipboardItem>>,
    },
    Mouse {
        phase: Phase,
        #[serde(with = "mouse_button")]
        button: Option<Button>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional"
        )]
        click_count: Option<u8>,
        modifiers: Vec<Modifier>,
        x: f64,
        y: f64,
    },
}
mod mouse_button {
    use super::*;
    pub fn serialize<S: serde::Serializer>(b: &Option<Button>, s: S) -> Result<S::Ok, S::Error> {
        match b {
            None => s.serialize_str("none"),
            Some(b) => b.serialize(s),
        }
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Button>, D::Error> {
        match String::deserialize(d)?.as_str() {
            "none" => Ok(None),
            "left" => Ok(Some(Button::Left)),
            "middle" => Ok(Some(Button::Middle)),
            "right" => Ok(Some(Button::Right)),
            _ => Err(serde::de::Error::custom("Invalid mouse button")),
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DisplayInput {
    pub stream_id: String,
    pub source: Source,
    pub geometry: u64,
    pub sequence: u64,
    pub events: Vec<InputEvent>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputReset {
    pub stream_id: String,
    pub source: Source,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InputOutcome {
    Dispatched,
    Refused,
    Stale,
    Unknown,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InputRefusal {
    NoField,
    Sensitive,
    Stale,
    Unsupported,
    TooLarge,
    Unavailable,
    Contended,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputResult {
    pub sequence: u64,
    pub outcome: InputOutcome,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub reason: Option<InputRefusal>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StreamState {
    Starting,
    Warming,
    Live,
    Protected,
    ScreenOff,
    Stopped,
    Failed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StreamReason {
    DeviceRestarting,
    PermissionRequired,
    EncoderFailed,
    Capacity,
    CaptureTimeout,
    CaptureFailed,
    WindowClosed,
    Minimized,
    TargetUnavailable,
    SharingStopped,
    ProjectionEnded,
    Paused,
    OpensteerApp,
    SessionEnded,
    OwnerEnded,
    OwnerExpired,
    OwnerRevoked,
    LockedScreen,
    DataSocketFailed,
    WindowNotCurrent,
    NoCurrentSession,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DisplayState {
    pub stream_id: String,
    pub state: StreamState,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub reason: Option<StreamReason>,
    pub generation: u32,
    pub width: u32,
    pub height: u32,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SourceReason {
    SessionEnded,
    OwnerEnded,
    OwnerExpired,
    OwnerRevoked,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceEvent {
    pub stream_id: String,
    pub source: Source,
    pub reason: SourceReason,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StopReason {
    User,
    AppQuit,
    SeatLost,
    Idle,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Stopped {
    pub reason: StopReason,
    pub session_id: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionChanged {
    pub session: DesktopSessionState,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PermissionsChanged {
    pub remedies: Vec<PermissionRemedy>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ClipboardOutcome {
    Copied,
    Cut,
    Empty,
    Refused,
    TooLarge,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FieldKind {
    Text,
    Rich,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InputMode {
    Text,
    Decimal,
    Numeric,
    Tel,
    Search,
    Email,
    Url,
    None,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EnterHint {
    Enter,
    Done,
    Go,
    Next,
    Previous,
    Search,
    Send,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Capitalize {
    Off,
    None,
    On,
    Sentences,
    Words,
    Characters,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Field {
    pub kind: FieldKind,
    pub multiline: bool,
    pub sensitive: bool,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub input_mode: Option<InputMode>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub enter_key_hint: Option<EnterHint>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub autocapitalize: Option<Capitalize>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditingContext {
    pub context_id: Uuid,
    #[serde(deserialize_with = "nullable")]
    pub field: Option<Field>,
    #[serde(deserialize_with = "nullable")]
    pub caret: Option<Rect>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum OwnerMessage {
    #[serde(rename = "display.input.result")]
    Result(InputResult),
    #[serde(rename = "display.editing")]
    Editing {
        generation: u64,
        context: EditingContext,
    },
    #[serde(rename = "display.clipboard")]
    Clipboard {
        sequence: u64,
        outcome: ClipboardOutcome,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnerEvent {
    pub stream_id: String,
    pub source: Source,
    pub message: OwnerMessage,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "event", content = "params", deny_unknown_fields)]
pub enum Event {
    #[serde(rename = "display.state")]
    DisplayState(DisplayState),
    #[serde(rename = "display.source-ended")]
    SourceEnded(SourceEvent),
    #[serde(rename = "display.source-changed")]
    SourceChanged(SourceEvent),
    #[serde(rename = "display.owner-input")]
    OwnerInput(OwnerEvent),
    #[serde(rename = "session.stopped")]
    Stopped(Stopped),
    #[serde(rename = "desktop.session")]
    DesktopSession(SessionChanged),
    #[serde(rename = "permissions.changed")]
    PermissionsChanged(PermissionsChanged),
    #[serde(rename = "seat.changed")]
    SeatChanged(Seat),
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Empty {}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Exiting {
    pub exiting: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PermissionRequest {
    pub remedy: PermissionRemedyCode,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AppsQuery {
    pub query: String,
    pub limit: usize,
    pub offset: usize,
    pub icons: bool,
}
impl Default for AppsQuery {
    fn default() -> Self {
        Self {
            query: String::new(),
            limit: 50,
            offset: 0,
            icons: false,
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppQuery {
    pub app: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionId {
    pub session_id: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Open {
    pub session_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub run_id: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub thread_title: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionWindows {
    pub session_id: String,
    pub app: SessionApp,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Bind {
    pub session_id: String,
    pub app: SessionApp,
    #[serde(deserialize_with = "nullable")]
    pub window_id: Option<String>,
    #[serde(
        default,
        rename = "noLaunch",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub no_launch: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Observe {
    pub session_id: String,
    pub app: SessionApp,
    pub window: String,
    pub include_screenshot: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Act {
    pub session_id: String,
    pub app: SessionApp,
    pub window: String,
    #[serde(deserialize_with = "nullable")]
    pub snapshot: Option<String>,
    pub actions: Vec<Action>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub seat_lease_id: Option<Uuid>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct View {
    pub app: DesktopAppIdentity,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum WindowQuery {
    Id {
        #[serde(rename = "windowId")]
        window_id: String,
    },
    App {
        app: DesktopAppIdentity,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params", deny_unknown_fields)]
pub enum Method {
    #[serde(rename = "hello")]
    Hello(HelloParams),
    #[serde(rename = "helper.exit")]
    HelperExit(Empty),
    #[serde(rename = "permissions.get")]
    PermissionsGet(Empty),
    #[serde(rename = "permissions.request")]
    PermissionsRequest(PermissionRequest),
    #[serde(rename = "apps.installed")]
    AppsInstalled(AppsQuery),
    #[serde(rename = "app.resolve")]
    AppResolve(AppQuery),
    #[serde(rename = "session.open")]
    SessionOpen(Open),
    #[serde(rename = "session.close")]
    SessionClose(SessionId),
    #[serde(rename = "session.windows")]
    SessionWindows(SessionWindows),
    #[serde(rename = "session.bind")]
    SessionBind(Bind),
    #[serde(rename = "session.observe")]
    SessionObserve(Observe),
    #[serde(rename = "session.act")]
    SessionAct(Act),
    #[serde(rename = "window.resolve")]
    WindowResolve(WindowQuery),
    #[serde(rename = "view.windows")]
    ViewWindows(View),
    #[serde(rename = "display.resolve")]
    DisplayResolve(DisplayResolve),
    #[serde(rename = "display.start")]
    DisplayStart(DisplayStart),
    #[serde(rename = "display.demand")]
    DisplayDemand(DisplayDemand),
    #[serde(rename = "display.refresh")]
    DisplayRefresh(Stream),
    #[serde(rename = "display.stop")]
    DisplayStop(Stream),
    #[serde(rename = "display.attach")]
    DisplayAttach(Attach),
    #[serde(rename = "display.input")]
    DisplayInput(DisplayInput),
    #[serde(rename = "display.input-reset")]
    DisplayInputReset(InputReset),
    #[serde(rename = "seat.state")]
    SeatState(Empty),
    #[serde(rename = "seat.acquire")]
    SeatAcquire(SeatAcquire),
    #[serde(rename = "seat.release")]
    SeatRelease(SeatRelease),
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", try_from = "RequestFields")]
pub struct Request {
    pub id: u64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub timeout_ms: Option<u32>,
    #[serde(flatten)]
    pub method: Method,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Response<T> {
    pub id: u64,
    pub result: T,
}

// Serde's flattened adjacent tag otherwise ignores extra envelope keys.
// Validate the outer structure and dispatch to the method's strict params.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RequestFields {
    id: u64,
    #[serde(default, deserialize_with = "optional")]
    timeout_ms: Option<u32>,
    method: String,
    params: serde_json::Value,
}
impl TryFrom<RequestFields> for Request {
    type Error = String;
    fn try_from(fields: RequestFields) -> Result<Self, Self::Error> {
        let method = serde_json::Value::Object(
            [
                ("method".into(), serde_json::Value::String(fields.method)),
                ("params".into(), fields.params),
            ]
            .into_iter()
            .collect(),
        );
        let request = Self {
            id: fields.id,
            timeout_ms: fields.timeout_ms,
            method: serde_json::from_value(method).map_err(|e| e.to_string())?,
        };
        request.validate().map_err(|e| e.message)?;
        Ok(request)
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DriverEnvelope {
    Request(Box<Request>),
    Error(ErrorResponse),
    Response(Response<serde_json::Value>),
    Event(Box<Event>),
}
