import Foundation
import OpensteerAppleData

public enum IphonePermission: String, Codable, Sendable {
  case notDetermined = "not-determined", granted, limited, writeOnly = "write-only", denied, restricted
}
public enum FeatureRefusal: Equatable { case unsupported, permissionRequired(String) }
public struct FeatureError: Equatable {
  public enum Code: String { case outcomeUnknown = "outcome-unknown", failed }
  public let code: Code
  public let message: String
}

/// What this iPhone has of its own for agents beside its screen, as the Home names each, and when
/// iOS lets each run. A feature's operations are its tools, as this build lists them; a tool that
/// is not read only is a change.
public enum PhoneFeatures {
  public static let all = ["photos", "location", "calendar", "contacts", "reminders"]
  public static func tools(for feature: String) -> [PluginTool]? { IphoneFeatureTools.tools[feature] }
  public static func effect(_ feature: String, _ operation: String) -> DataEffect? {
    tools(for: feature)?.first { $0.name == operation }.map { $0.readOnly ? .read : .write }
  }
  /// Validates one tool call against the phone's rules. The Home decided whether the caller may
  /// change things; this checks the tool is one this build has, and that iOS allows it.
  public static func validate(feature: String, operation: String, effect: DataEffect,
    permission: IphonePermission) -> FeatureRefusal? {
    guard self.effect(feature, operation) == effect else { return .unsupported }
    return allows(permission, feature: feature, operation: operation)
      ? nil : .permissionRequired(refusal(permission, feature: feature))
  }
  /// Limited Photos and Contacts hold what the person picked. A Calendar iOS opens only for adding
  /// takes a new event and shows nothing.
  private static func allows(_ permission: IphonePermission, feature: String, operation: String) -> Bool {
    switch permission {
    case .granted: return true
    case .limited: return feature == "photos" || feature == "contacts"
    case .writeOnly: return feature == "calendar" && operation == "create_event"
    case .notDetermined, .denied, .restricted: return false
    }
  }
  /// The Home adds which iPhone it is.
  private static func refusal(_ permission: IphonePermission, feature: String) -> String {
    let name = feature.prefix(1).uppercased() + feature.dropFirst()
    switch permission {
    case .notDetermined: return "\(name) isn't turned on for Opensteer"
    case .restricted: return "Screen Time or a device policy keeps Opensteer from using \(name)"
    case .writeOnly: return "Opensteer can only add events"
    case .denied, .limited, .granted: return "\(name) is off for Opensteer in Settings"
    }
  }
  /// What the Home keeps as this phone's facts, in the words of `DevicePermissionState`. A feature
  /// it names is one this build offers. An approximate location is part of one.
  public static func facts(_ permissions: [String: IphonePermission], locationAccuracy: String?) -> [String: String] {
    Dictionary(uniqueKeysWithValues: all.map { feature in
      let state: String
      switch permissions[feature] ?? .notDetermined {
      case .granted: state = feature == "location" && locationAccuracy == "approximate" ? "limited" : "granted"
      case .limited: state = "limited"
      case .writeOnly: state = "write-only"
      case .notDetermined: state = "requestable"
      case .denied, .restricted: state = "denied"
      }
      return (feature == "calendar" ? "calendars" : feature, state)
    })
  }
  public static func providerError(effect: DataEffect) -> FeatureError {
    effect == .write
      ? FeatureError(code: .outcomeUnknown, message: "The request may already have taken effect.")
      : FeatureError(code: .failed, message: "This iPhone could not complete that request.")
  }
}
