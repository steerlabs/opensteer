import Foundation
import OpensteerAppleData

public enum IphonePermission: String, Codable, Sendable {
  case notDetermined = "not-determined", granted, limited, writeOnly = "write-only", denied, restricted
}
public struct IphonePermissionStatus: Equatable {
  public let ready: Bool
  public let detail: String?
  public let remedy: String?
}
public enum PluginRefusal: Equatable { case unsupported, permissionRequired }
public struct PluginProviderError: Equatable {
  public enum Code: String { case outcomeUnknown = "outcome-unknown", failed }
  public let code: Code
  public let message: String
}

/// What the plugins that come with the iPhone are, and when each may run. Each
/// plugin's operations are its tools, as this build lists them; a tool that is
/// not read only is a change.
public enum PluginRules {
  public static let apps = ["apple-calendar", "apple-contacts", "apple-reminders", "iphone-location", "iphone-photos"]
  public static func tools(for pluginId: String) -> [PluginTool]? {
    guard apps.contains(pluginId) else { return nil }
    return PluginTools.tools(for: pluginId) ?? IphonePluginTools.tools[pluginId]
  }
  /// Each operation of the app and whether it changes something, in the order its tools list them.
  public static func operations(_ definitionId: String) -> [(name: String, effect: DataEffect)] {
    (tools(for: definitionId) ?? []).map { ($0.name, $0.readOnly ? .read : .write) }
  }
  public static func effect(_ definitionId: String, _ operation: String) -> DataEffect? {
    operations(definitionId).first { $0.name == operation }?.effect
  }
  /// Validates one tool call against the phone's rules. The Home decided whether the caller may
  /// change things; this checks the tool is one this build has, and that iOS allows the app.
  public static func validate(definitionId: String, operation: String, effect: DataEffect,
    permission: IphonePermission) -> PluginRefusal? {
    guard self.effect(definitionId, operation) == effect else { return .unsupported }
    if !permissionStatus(permission, app: definitionId).ready { return .permissionRequired }
    return nil
  }
  /// How much of an app iOS shares when it is less than all of it: "limited" (only the photos or
  /// contacts chosen) or "write-only" (Calendar can add events without reading them); nil otherwise.
  public static func partialAccess(_ permission: IphonePermission, app: String) -> String? {
    switch (permission, app) {
    case (.limited, "iphone-photos"), (.limited, "apple-contacts"): return "limited"
    case (.writeOnly, "apple-calendar"): return "write-only"
    default: return nil
    }
  }
  public static func permissionStatus(_ permission: IphonePermission, app: String) -> IphonePermissionStatus {
    let noun: String
    let remedy: String?
    switch app {
    case "apple-calendar": noun = "Calendar"; remedy = "calendars"
    case "apple-reminders": noun = "Reminders"; remedy = "reminders"
    case "apple-contacts": noun = "Contacts"; remedy = "contacts"
    case "iphone-location": noun = "Location"; remedy = nil
    case "iphone-photos": noun = "Photos"; remedy = nil
    default: return IphonePermissionStatus(ready: false, detail: "This iPhone does not offer that app.", remedy: nil)
    }
    switch permission {
    case .notDetermined where app == "iphone-location" || app == "iphone-photos":
      return IphonePermissionStatus(ready: false,
        detail: "iPhone hasn't asked yet. Turn on \(noun) from Opensteer on this iPhone.", remedy: nil)
    case .granted: return IphonePermissionStatus(ready: true, detail: nil, remedy: nil)
    case .limited where app == "apple-contacts":
      return IphonePermissionStatus(ready: true, detail: "Only the contacts chosen in iPhone Settings are shared.", remedy: nil)
    case .limited where app == "iphone-photos":
      return IphonePermissionStatus(ready: true, detail: "Only the photos chosen in iPhone Settings are shared.", remedy: nil)
    case .restricted:
      return IphonePermissionStatus(ready: false,
        detail: "Screen Time or a device policy keeps Opensteer from using \(noun) on this iPhone.", remedy: remedy)
    case .writeOnly where app == "apple-calendar":
      return IphonePermissionStatus(ready: false,
        detail: "Opensteer can only add events on this iPhone. Calendar needs full access for Opensteer in iPhone Settings.", remedy: remedy)
    default:
      let detail = remedy == nil || noun == "Contacts" ? "\(noun) needs access for Opensteer in iPhone Settings."
        : "\(noun) needs full access for Opensteer in iPhone Settings."
      return IphonePermissionStatus(ready: false, detail: detail, remedy: remedy)
    }
  }
  public static func providerError(effect: DataEffect) -> PluginProviderError {
    effect == .write
      ? PluginProviderError(code: .outcomeUnknown, message: "The request may already have taken effect.")
      : PluginProviderError(code: .failed, message: "This iPhone could not complete that request.")
  }
}
