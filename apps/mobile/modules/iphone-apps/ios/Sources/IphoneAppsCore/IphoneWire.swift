import Foundation
import CryptoKit
import CoreFoundation

import OpensteerAppleData

public enum IphoneWireError: Error { case missing(String), invalid(String), unexpected(String), staleFence }

public struct PrimaryFence: Equatable, Sendable {
  public let runnerId: String
  public let bootId: String
  public let connectionId: String
  public let connectionLeaseId: String
  public let connectionGeneration: Int
  public init(_ frame: [String: Any]) throws {
    runnerId = try WireField.string(frame, "runnerId")
    bootId = try WireField.string(frame, "bootId")
    connectionId = try WireField.string(frame, "connectionId")
    connectionLeaseId = try WireField.string(frame, "connectionLeaseId")
    connectionGeneration = try WireField.int(frame, "connectionGeneration", range: 1...Int.max)
  }
  public var fields: [String: Any] {
    ["runnerId": runnerId, "bootId": bootId, "connectionId": connectionId,
     "connectionLeaseId": connectionLeaseId, "connectionGeneration": connectionGeneration]
  }
  public var tag: String {
    "\(connectionId):\(connectionLeaseId):\(connectionGeneration)"
  }
}

public struct AuxiliaryFence: Equatable, Sendable {
  public let primary: PrimaryFence
  public let streamId: String
  public let module: String
  public init(_ frame: [String: Any]) throws {
    primary = try PrimaryFence(frame)
    streamId = try WireField.string(frame, "auxiliaryStreamId")
    module = try WireField.string(frame, "module")
    guard ["integrations", "browser"].contains(module) else {
      throw IphoneWireError.invalid("module")
    }
  }
  public var fields: [String: Any] {
    primary.fields.merging(["auxiliaryStreamId": streamId, "module": module]) { _, new in new }
  }
  public var tag: String { primary.tag + ":" + streamId }
}

public struct PrimaryWelcome {
  public let allowedModules: [String]
  public let fence: PrimaryFence
  public let serverTime: Date
  public let leaseExpiresAt: Date
  public let heartbeatIntervalMs: Int
}
public struct AuxiliaryWelcome {
  public let fence: AuxiliaryFence
  public let serverTime: Date
  public let leaseExpiresAt: Date
  public let heartbeatIntervalMs: Int
}
/// Kept for 0.1.998: older Homes invoke built-in iPhone providers with `host.integrations.invoke`
/// instead of MCP. Removal order: Homes stop sending `host.integrations.invoke` to iPhones
/// advertising `builtin-plugins-v1` first; the iPhone removes this invoke frame path once no
/// supported Home is 0.1.998 or older.
public struct IphoneInvoke {
  public let fence: AuxiliaryFence
  public let requestId: String
  public let definitionId: String
  public let operation: String
  public let contract: String
  public let effect: DataEffect
  public let access: DataAccess
  public let arguments: [String: JSONValue]
  public let timeoutMs: Int
}

public enum IphoneMcpCloseCode: String, Equatable, Sendable {
  case unapproved
  case failed
  case tooLarge = "too-large"
}

public struct IphoneMcpOpen: Equatable, Sendable {
  public let fence: AuxiliaryFence
  public let sessionId: String
  public let serverId: String
  /// Non-nil only when `launch` is strictly `{"type": "builtin", "pluginId": <non-empty>}`
  /// and no `packageSource` is carried.
  public let builtinPluginId: String?
}

public struct IphoneMcpMessage: Equatable, Sendable {
  public let fence: AuxiliaryFence
  public let sessionId: String
  public let message: JSONValue
}

public struct IphoneMcpClose: Equatable, Sendable {
  public let fence: AuxiliaryFence
  public let sessionId: String
}

public enum WireField {
  public static func string(_ frame: [String: Any], _ name: String) throws -> String {
    guard let value = frame[name] as? String, !value.isEmpty else { throw IphoneWireError.missing(name) }
    return value
  }
  public static func uuid(_ frame: [String: Any], _ name: String) throws -> String {
    let value = try string(frame, name)
    guard UUID(uuidString: value) != nil else { throw IphoneWireError.invalid(name) }
    return value
  }
  public static func jsonValue(_ frame: [String: Any], _ name: String) throws -> JSONValue {
    guard let raw = frame[name] else { throw IphoneWireError.missing(name) }
    let wrapper = [raw]
    guard JSONSerialization.isValidJSONObject(wrapper) else { throw IphoneWireError.invalid(name) }
    let data = try JSONSerialization.data(withJSONObject: wrapper)
    let decoded = try JSONCoding.decoder.decode([JSONValue].self, from: data)
    guard let first = decoded.first else { throw IphoneWireError.invalid(name) }
    return first
  }
  public static func int(_ frame: [String: Any], _ name: String, range: ClosedRange<Int>) throws -> Int {
    guard let value = frame[name] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(),
      value.doubleValue == Double(value.intValue), range.contains(value.intValue) else {
      throw IphoneWireError.invalid(name)
    }
    return value.intValue
  }
  public static func date(_ frame: [String: Any], _ name: String) throws -> Date {
    let text = try string(frame, name)
    let parser = ISO8601DateFormatter()
    parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    guard let date = parser.date(from: text) else { throw IphoneWireError.invalid(name) }
    return date
  }
  public static func object(_ frame: [String: Any], _ name: String) throws -> [String: Any] {
    guard let value = frame[name] as? [String: Any] else { throw IphoneWireError.invalid(name) }
    return value
  }
  public static func type(_ frame: [String: Any], _ expected: String) throws {
    guard try string(frame, "type") == expected else { throw IphoneWireError.unexpected(expected) }
  }
}

public enum IphoneWire {
  public static func challenge(_ frame: [String: Any], auxiliary: Bool = false, module: String = "integrations") throws -> ProofChallenge {
    try WireField.type(frame, auxiliary ? "host.auxiliary.challenge" : "host.challenge")
    if auxiliary {
      guard try WireField.string(frame, "module") == module else { throw IphoneWireError.invalid("module") }
    } else {
      guard try WireField.int(frame, "proofFormatVersion", range: 2...2) == 2 else {
        throw IphoneWireError.invalid("proofFormatVersion")
      }
    }
    _ = try WireField.date(frame, "expiresAt")
    return ProofChallenge(challengeId: try WireField.string(frame, "challengeId"),
      nonce: try WireField.string(frame, "nonce"),
      hostSessionId: try WireField.string(frame, "hostSessionId"),
      expiresAt: try WireField.string(frame, "expiresAt"))
  }

  public static func primaryWelcome(_ frame: [String: Any], runnerId: String, bootId: String) throws -> PrimaryWelcome {
    try WireField.type(frame, "host.welcome")
    let fence = try PrimaryFence(frame)
    guard fence.runnerId == runnerId, fence.bootId == bootId,
      let modules = frame["allowedModules"] as? [String],
      Set(modules) == Set(["integrations"]) || Set(modules) == Set(["browser", "integrations"]),
      Set(modules).count == modules.count else {
      throw IphoneWireError.invalid("allowedModules")
    }
    return PrimaryWelcome(allowedModules: modules, fence: fence, serverTime: try WireField.date(frame, "serverTime"),
      leaseExpiresAt: try WireField.date(frame, "connectionLeaseExpiresAt"),
      heartbeatIntervalMs: try WireField.int(frame, "heartbeatIntervalMs", range: 1_000...300_000))
  }

  public static func auxiliaryWelcome(_ frame: [String: Any], primary: PrimaryFence, module: String = "integrations") throws -> AuxiliaryWelcome {
    try WireField.type(frame, "host.auxiliary.welcome")
    let fence = try AuxiliaryFence(frame)
    guard fence.primary == primary, fence.module == module else { throw IphoneWireError.staleFence }
    return AuxiliaryWelcome(fence: fence, serverTime: try WireField.date(frame, "serverTime"),
      leaseExpiresAt: try WireField.date(frame, "streamLeaseExpiresAt"),
      heartbeatIntervalMs: try WireField.int(frame, "heartbeatIntervalMs", range: 1_000...300_000))
  }

  public static func authenticateFrame(challenge: ProofChallenge, descriptor: [String: Any], key: Curve25519.Signing.PrivateKey,
    token: String?) throws -> [String: Any] {
    var frame: [String: Any] = ["challengeId": challenge.challengeId,
      "descriptor": descriptor, "proofFormatVersion": 2]
    if let token {
      frame["type"] = "runner.enroll"
      frame["credential"] = ["kind": "host-enrollment-token", "enrollmentToken": token]
      frame["publicKeyPem"] = IphoneProofs.publicKeyPem(key)
      frame["signature"] = try IphoneProofs.enroll(key, challenge: challenge, descriptor: descriptor, token: token)
    } else {
      frame["type"] = "runner.authenticate"
      frame["signature"] = try IphoneProofs.authenticate(key, challenge: challenge, descriptor: descriptor)
    }
    return frame
  }

  public static func auxiliaryAuthenticateFrame(challenge: ProofChallenge, key: Curve25519.Signing.PrivateKey,
    runnerId: String, bootId: String, ticket: String, module: String = "integrations") throws -> [String: Any] {
    ["type": "runner.auxiliary.authenticate", "challengeId": challenge.challengeId,
     "runnerId": runnerId, "bootId": bootId, "module": module, "ticket": ticket,
     "signature": try IphoneProofs.auxiliary(key, challenge: challenge, runnerId: runnerId, bootId: bootId, ticket: ticket, module: module)]
  }

  public static func heartbeat(_ fence: PrimaryFence, sentAt: String) -> [String: Any] {
    fence.fields.merging(["type": "runner.heartbeat", "sentAt": sentAt,
      "activeRunIds": [String](), "activeTriggerOccurrenceIds": [String](),
      "activeWatchActivationIds": [String]()]) { _, new in new }
  }

  public static func modulesReport(_ fence: PrimaryFence, checkedAt: String, browser: String? = nil) -> [String: Any] {
    var modules: [[String: Any]] = [["module": "integrations", "readiness": "ready", "detail": NSNull(), "checkedAt": checkedAt]]
    if let browser { modules.append(["module": "browser", "readiness": browser, "detail": NSNull(), "checkedAt": checkedAt]) }
    return fence.fields.merging(["type": "runner.modules.report", "modules": modules]) { _, new in new }
  }

  public static func ticketRequest(_ fence: PrimaryFence, requestId: String, module: String = "integrations") -> [String: Any] {
    fence.fields.merging(["type": "runner.auxiliary.ticket-request", "module": module, "requestId": requestId]) { _, new in new }
  }

  public static func auxiliaryHeartbeat(_ fence: AuxiliaryFence, sentAt: String) -> [String: Any] {
    fence.fields.merging(["type": "runner.auxiliary.heartbeat", "sentAt": sentAt]) { _, new in new }
  }

  public static func status(_ fence: AuxiliaryFence, permissions: [String: IphonePermission], locationAccuracy: String? = nil) -> [String: Any] {
    let apps: [[String: Any]] = InvokeRules.apps.map { app in
      let state = InvokeRules.permissionStatus(permissions[app] ?? .notDetermined, app: app)
      let detail = app == "iphone-location" && state.ready && locationAccuracy == "approximate"
        ? "Approximate location only (Precise Location is off in iPhone Settings)." : state.detail
      let partial = InvokeRules.partialAccess(permissions[app] ?? .notDetermined, app: app)
      let operations: [[String: Any]] = InvokeRules.operations(app).keys.sorted().map { operation in
        var entry: [String: Any] = ["operation": operation, "state": state.ready ? "ready" : "permission-required",
         "detail": detail ?? NSNull(), "remedy": state.remedy ?? NSNull()]
        // Sent only when iOS shares less than all of the app, so the Home can say so truthfully.
        if let partial { entry["access"] = partial }
        return entry
      }
      return ["definitionId": app, "operations": operations]
    }
    return fence.fields.merging(["type": "runner.integrations.status", "apps": apps]) { _, new in new }
  }

  /// Kept for 0.1.998: older Homes invoke built-in iPhone providers with `host.integrations.invoke`.
  /// Removal order: Homes stop sending invoke to iPhones with `builtin-plugins-v1` first; the
  /// iPhone drops `invoke`, `result`, and `error` once no supported Home is 0.1.998 or older.
  public static func invoke(_ frame: [String: Any], expected: AuxiliaryFence) throws -> IphoneInvoke {
    try WireField.type(frame, "host.integrations.invoke")
    let fence = try AuxiliaryFence(frame)
    guard fence == expected else { throw IphoneWireError.staleFence }
    let definitionId = try WireField.string(frame, "definitionId")
    let operation = try WireField.string(frame, "operation")
    let arguments = try WireField.object(frame, "arguments")
    let args = try JSONDecoder().decode([String: JSONValue].self,
      from: JSONSerialization.data(withJSONObject: arguments))
    let access = try WireField.string(frame, "access")
    guard let parsedAccess = DataAccess(rawValue: access) else { throw IphoneWireError.invalid("access") }
    let effect = InvokeRules.effect(definitionId, operation) ?? .read
    return IphoneInvoke(fence: fence, requestId: try WireField.string(frame, "requestId"),
      definitionId: definitionId, operation: operation, contract: try WireField.string(frame, "contract"),
      effect: effect, access: parsedAccess, arguments: args,
      timeoutMs: try WireField.int(frame, "timeoutMs", range: 1...60_000))
  }

  /// Kept for 0.1.998: see `invoke(_:expected:)`.
  public static func result(_ fence: AuxiliaryFence, requestId: String, value: JSONValue) -> [String: Any] {
    let valueAny = (try? JSONSerialization.jsonObject(with: JSONCoding.encoder.encode(value), options: .fragmentsAllowed)) ?? NSNull()
    return fence.fields.merging(["type": "runner.integrations.result", "requestId": requestId,
      "result": ["kind": "ok", "value": valueAny]]) { _, new in new }
  }

  /// Kept for 0.1.998: see `invoke(_:expected:)`.
  public static func error(_ fence: AuxiliaryFence, requestId: String, code: String, message: String) -> [String: Any] {
    fence.fields.merging(["type": "runner.integrations.result", "requestId": requestId,
      "result": ["kind": "error", "code": code, "message": message]]) { _, new in new }
  }

  public static func mcpOpen(_ frame: [String: Any], expected: AuxiliaryFence) throws -> IphoneMcpOpen {
    try WireField.type(frame, "host.integrations.mcp.open")
    let fence = try AuxiliaryFence(frame)
    guard fence == expected else { throw IphoneWireError.staleFence }
    let sessionId = try WireField.uuid(frame, "sessionId")
    let serverId = try WireField.string(frame, "serverId")
    let launch = try WireField.object(frame, "launch")
    let builtinPluginId: String?
    if frame["packageSource"] == nil,
      launch.count == 2,
      let launchType = launch["type"] as? String, launchType == "builtin",
      let pluginId = launch["pluginId"] as? String, !pluginId.isEmpty {
      builtinPluginId = pluginId
    } else {
      builtinPluginId = nil
    }
    return IphoneMcpOpen(fence: fence, sessionId: sessionId, serverId: serverId,
      builtinPluginId: builtinPluginId)
  }

  public static func mcpMessage(_ frame: [String: Any], expected: AuxiliaryFence) throws -> IphoneMcpMessage {
    try WireField.type(frame, "host.integrations.mcp.message")
    let fence = try AuxiliaryFence(frame)
    guard fence == expected else { throw IphoneWireError.staleFence }
    let sessionId = try WireField.uuid(frame, "sessionId")
    let message = try WireField.jsonValue(frame, "message")
    return IphoneMcpMessage(fence: fence, sessionId: sessionId, message: message)
  }

  public static func mcpClose(_ frame: [String: Any], expected: AuxiliaryFence) throws -> IphoneMcpClose {
    try WireField.type(frame, "host.integrations.mcp.close")
    let fence = try AuxiliaryFence(frame)
    guard fence == expected else { throw IphoneWireError.staleFence }
    let sessionId = try WireField.uuid(frame, "sessionId")
    return IphoneMcpClose(fence: fence, sessionId: sessionId)
  }

  public static func mcpOpened(_ fence: AuxiliaryFence, sessionId: String) -> [String: Any] {
    fence.fields.merging(["type": "runner.integrations.mcp.opened", "sessionId": sessionId]) { _, new in new }
  }

  public static func mcpMessage(_ fence: AuxiliaryFence, sessionId: String, message: JSONValue) -> [String: Any] {
    let messageAny = (try? JSONSerialization.jsonObject(with: JSONCoding.encoder.encode(message), options: .fragmentsAllowed)) ?? NSNull()
    return fence.fields.merging([
      "type": "runner.integrations.mcp.message",
      "sessionId": sessionId,
      "message": messageAny,
    ]) { _, new in new }
  }

  public static func mcpClosed(
    _ fence: AuxiliaryFence,
    sessionId: String,
    code: IphoneMcpCloseCode? = nil,
    message: String? = nil,
    confirmed: Bool = true
  ) -> [String: Any] {
    let errorField: Any
    if let code {
      let text = (message?.isEmpty == false ? message! : "The MCP session ended.")
      errorField = ["code": code.rawValue, "message": String(text.prefix(4_096))]
    } else {
      errorField = NSNull()
    }
    return fence.fields.merging([
      "type": "runner.integrations.mcp.closed",
      "sessionId": sessionId,
      "confirmed": confirmed,
      "error": errorField,
    ]) { _, new in new }
  }
}
