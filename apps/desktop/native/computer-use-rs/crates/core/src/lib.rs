pub mod protocol;
pub use protocol::*;
pub mod framing;
mod validation;
pub use uuid::Uuid;

pub type DriverResult<T> = Result<T, DriverError>;
impl DriverError {
    pub fn new(code: ErrorCode, message: impl AsRef<str>) -> Self {
        Self {
            code,
            message: message
                .as_ref()
                .chars()
                .scan(0, |n, c| {
                    *n += c.len_utf16();
                    (*n <= 1000).then_some(c)
                })
                .collect(),
            remedy: None,
        }
    }
    pub fn failed(message: impl ToString) -> Self {
        Self::new(ErrorCode::Failed, message.to_string())
    }
    pub fn unsupported() -> Self {
        Self::new(
            ErrorCode::Unsupported,
            "This driver does not support that operation.",
        )
    }
    pub fn stale() -> Self {
        Self::new(ErrorCode::StaleObservation, "Observe this window again.")
    }
    pub fn stopped() -> Self {
        Self::new(ErrorCode::StoppedByUser, "Computer use stopped.")
    }
    pub fn permission(remedy: PermissionRemedy) -> Self {
        Self {
            code: ErrorCode::PermissionRequired,
            message: remedy.detail.clone(),
            remedy: Some(Box::new(remedy)),
        }
    }
}
impl std::fmt::Display for DriverError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for DriverError {}
pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub mod backend;
mod geometry;
pub mod media;
pub use backend::*;
mod registry;
pub use registry::{PROCESS_IDLE, SESSION_IDLE, SessionRegistry};
mod runtime;
pub use runtime::SessionRuntime;
pub mod h264;
