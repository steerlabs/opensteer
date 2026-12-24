import Foundation
import MacPluginKit

/// This process's own Full Disk Access, which macOS gives no way to ask for or read: a gated open
/// is the only honest probe. `~/.Trash` exists for every account and only this permission gates it.
/// macOS settles it as the process starts, so one that is refused stays refused; the desktop starts
/// another to look again.
struct FullDiskAccessPermission: PluginPermission {
  let name = "full-disk-access"
  let sentence = "Messages needs Full Disk Access in macOS for Opensteer Messages."

  func state() async -> PermissionState {
    let trash = PluginAppIdentity.systemHome.appendingPathComponent(".Trash")
    let descriptor = open(trash.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
    if descriptor >= 0 {
      close(descriptor)
      return .granted
    }
    return errno == EPERM ? .denied : .unknown
  }

  /// Nothing asks for it: only System Settings gives it, and that probe is what lists this app
  /// there.
  func request() async { _ = await state() }
}
