@preconcurrency import Contacts
import Foundation

public struct ContactsPermission: PluginPermission {
  public let name = "contacts"
  public let sentence: String

  public init(sentence: String) { self.sentence = sentence }

  public func state() async -> PermissionState { Self.current() }

  public static func current() -> PermissionState {
    state(CNContactStore.authorizationStatus(for: .contacts))
  }

  public func request() async {
    _ = try? await CNContactStore().requestAccess(for: .contacts)
  }

  /// A limited grant still reads what the person chose to share.
  static func state(_ status: CNAuthorizationStatus) -> PermissionState {
    switch status {
    case .authorized, .limited: return .granted
    case .notDetermined: return .requestable
    case .denied, .restricted: return .denied
    @unknown default: return .denied
    }
  }
}
