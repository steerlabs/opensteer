//! Native Linux driver. Selection is fixed for the lifetime of the helper:
//! an Xwayland DISPLAY never grants access to a Wayland desktop.
#[cfg(any(target_os = "linux", test))]
mod apps;
#[cfg(target_os = "linux")]
mod atspi;
#[cfg(target_os = "linux")]
mod input;
#[cfg(any(target_os = "linux", test))]
mod media;
#[cfg(any(target_os = "linux", test))]
mod model;
#[cfg(target_os = "linux")]
mod native;
#[cfg(target_os = "linux")]
mod session;
#[cfg(target_os = "linux")]
mod wayland;
#[cfg(target_os = "linux")]
mod x11;
#[cfg(target_os = "linux")]
pub use native::LinuxBackend;

#[cfg(not(target_os = "linux"))]
mod non_linux;
#[cfg(not(target_os = "linux"))]
pub use non_linux::LinuxBackend;
