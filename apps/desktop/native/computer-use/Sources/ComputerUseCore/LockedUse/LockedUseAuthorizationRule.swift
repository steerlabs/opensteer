import Foundation

/// Type-exact values used by Authorization Services rule dictionaries.
///
/// Foundation bridges both booleans and numbers through `NSNumber`. Checking
/// `intValue` or `boolValue` therefore accepts strings, fractions and numeric
/// booleans that authd does not treat as the policy shape we installed.
public enum LockedUseAuthorizationValue {
  public static func isIntegerOne(_ value: Any) -> Bool {
    guard let number = value as? NSNumber,
      CFGetTypeID(number) == CFNumberGetTypeID()
    else { return false }

    var decoded = 0.0
    guard CFNumberGetValue(number as CFNumber, .doubleType, &decoded) else { return false }
    return decoded.isFinite && decoded == 1
  }

  public static func isBooleanTrue(_ value: Any) -> Bool {
    guard let boolean = value as? NSNumber,
      CFGetTypeID(boolean) == CFBooleanGetTypeID()
    else { return false }
    return CFBooleanGetValue(boolean as CFBoolean)
  }
}

public enum LockedUseAuthorizationRule {
  /// `system.login.screensaver` is a class=rule right, so its entries are
  /// delegate rule names. This owned delegate evaluates the plug-in mechanism
  /// addressed by its bundle name under `/Library/Security/SecurityAgentPlugins`.
  public static let delegate = "com.opensteer.computer-use.locked-use"
  public static let mechanism = "OpensteerLockedUseAuthorizationPlugin:gate"
  /// Earlier pre-release builds registered the CFBundleIdentifier instead of
  /// the bundle filename. The installer accepts this shape only for upgrade/removal.
  public static let legacyMechanism = "com.opensteer.computer-use.authorization-plugin:gate"

  public enum CompositionError: Error, Sendable, Equatable {
    case missingAnchor
    case ambiguousAnchor
    case duplicateOwnedMechanism
    case misplacedOwnedMechanism
    case unsupportedRight
  }

  /// A failed write may already be live. Never remove a referenced delegate or
  /// undo a policy change made by another installer while we were running.
  public enum Rollback: Equatable { case keep, removeDelegate, restoreOriginal }

  public static func rollback(
    original: [String], proposed: [String], observed: [String]?
  ) -> Rollback {
    guard !original.contains(delegate), let observed else { return .keep }
    if !observed.contains(delegate) { return .removeDelegate }
    return observed == proposed ? .restoreOriginal : .keep
  }

  /// Compose just the mechanism array. The installer supplies the expected
  /// insertion anchor for the rule it has verified.
  public static func installing(before anchor: String, in mechanisms: [String]) throws -> [String] {
    guard !anchor.isEmpty, anchor != delegate,
      let index = mechanisms.firstIndex(of: anchor)
    else {
      throw CompositionError.missingAnchor
    }
    guard mechanisms.lastIndex(of: anchor) == index else { throw CompositionError.ambiguousAnchor }
    let owned = mechanisms.indices.filter { mechanisms[$0] == delegate }
    guard owned.count <= 1 else { throw CompositionError.duplicateOwnedMechanism }
    if let existing = owned.first {
      guard existing < index else {
        throw CompositionError.misplacedOwnedMechanism
      }
      return mechanisms
    }
    var result = mechanisms
    result.insert(delegate, at: index)
    return result
  }

  public static func removing(from mechanisms: [String]) throws -> [String] {
    let owned = mechanisms.indices.filter { mechanisms[$0] == delegate }
    guard owned.count <= 1 else { throw CompositionError.duplicateOwnedMechanism }
    guard let index = owned.first else { return mechanisms }
    var result = mechanisms
    result.remove(at: index)
    return result
  }

  /// Transforms a complete authorization right while preserving every key the
  /// installer does not own. Delegate strings, k-of-n values other than one,
  /// and malformed rule dictionaries are refused rather than normalized.
  public static func installing(
    before anchor: String, inPropertyList data: Data
  ) throws -> Data {
    try transform(data) { try installing(before: anchor, in: $0) }
  }

  public static func removing(fromPropertyList data: Data) throws -> Data {
    try transform(data) { try removing(from: $0) }
  }

  private static func transform(
    _ data: Data, mechanisms operation: ([String]) throws -> [String]
  ) throws -> Data {
    guard
      var dictionary = try? PropertyListSerialization.propertyList(
        from: data, options: [], format: nil) as? [String: Any],
      dictionary["class"] as? String == "rule",
      let mechanisms = rules(from: dictionary), !mechanisms.isEmpty
    else { throw CompositionError.unsupportedRight }
    if let kOfN = dictionary["k-of-n"],
      !LockedUseAuthorizationValue.isIntegerOne(kOfN)
    {
      throw CompositionError.unsupportedRight
    }
    let transformed = try operation(mechanisms)
    guard !transformed.isEmpty else { throw CompositionError.unsupportedRight }
    let changed = transformed != mechanisms
    if !changed { return data }
    if transformed.count == 1 {
      dictionary["rule"] = transformed
      dictionary.removeValue(forKey: "k-of-n")
    } else {
      dictionary["rule"] = transformed
      dictionary["k-of-n"] = 1
    }
    guard PropertyListSerialization.propertyList(dictionary, isValidFor: .binary) else {
      throw CompositionError.unsupportedRight
    }
    return try PropertyListSerialization.data(
      fromPropertyList: dictionary, format: .binary, options: 0)
  }

  private static func rules(from dictionary: [String: Any]) -> [String]? {
    if let rule = dictionary["rule"] as? String, !rule.isEmpty { return [rule] }
    if let rules = dictionary["rule"] as? [String], !rules.isEmpty { return rules }
    return nil
  }
}
