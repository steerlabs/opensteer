import Foundation
import OpensteerHelperWire

public enum PermissionState: String, Codable, Sendable {
  /// `requestable`: macOS asks the person when asked to. `denied`: only System Settings changes
  /// it. `unknown`: macOS will not say yet.
  case granted, requestable, denied, unknown
}

/// One macOS permission of this app, which macOS keeps under the app's own name.
public protocol PluginPermission: Sendable {
  /// As the wire names it: `calendars`, `full-disk-access`.
  var name: String { get }
  /// Why a tool that needs it did not run.
  var sentence: String { get }
  /// Never prompts.
  func state() async -> PermissionState
  /// Puts macOS's own question in front of the person, where it has one, and waits for them.
  func request() async
}

extension PluginPermission {
  public var refusal: HelperError {
    HelperError(.permissionRequired, sentence, permission: name)
  }
}
