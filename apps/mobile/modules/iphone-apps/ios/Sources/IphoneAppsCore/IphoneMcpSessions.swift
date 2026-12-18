import Foundation
import OpensteerAppleData

/// Thread-safe per-call flag set when `IphoneDispatch.execute` drops a cancelled
/// or stale call so `IphoneMcpSessions` suppresses any JSON-RPC error fallback.
private final class CallDropFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var dropped = false

  func markDropped() {
    lock.lock()
    dropped = true
    lock.unlock()
  }

  var isDropped: Bool {
    lock.lock()
    defer { lock.unlock() }
    return dropped
  }
}

/// Normalized JSON-RPC request id for matching `notifications/cancelled` to an in-flight call.
fileprivate enum JsonRpcRequestId: Hashable, Sendable {
  case string(String)
  case number(Double)

  init?(_ value: JSONValue?) {
    guard let value else { return nil }
    switch value {
    case .string(let text):
      self = .string(text)
    case .number(let number) where number.isFinite:
      self = .number(number == 0 ? 0 : number)
    default:
      return nil
    }
  }
}

/// An accepted MCP message whose session binding and dispatch call reservation have been
/// recorded synchronously in stream arrival order before async execution starts.
public struct PreparedMcpMessage: Sendable {
  public let message: IphoneMcpMessage
  fileprivate let pluginId: String
  fileprivate let sessionToken: UUID
  fileprivate let requestId: JsonRpcRequestId?
  fileprivate let callId: String
}

/// Bridges `PluginMCPResponder` onto `IphoneDispatch` so MCP `tools/call` and
/// legacy `host.integrations.invoke` share one admission, permission, effect,
/// concurrency, and work-budget implementation.
private struct IphonePluginHost: PluginHost, Sendable {
  let dispatch: IphoneDispatch
  let fence: AuxiliaryFence
  let sessionId: String
  let sessionToken: UUID
  let callId: String
  let receivedAt: UInt64
  let timeoutMs: Int
  let permission: @Sendable (String) -> IphonePermission
  let deviceName: String
  let dropFlag: CallDropFlag

  func tools(for pluginId: String) -> [PluginTool]? {
    guard dispatch.serves(pluginId) else { return nil }
    return InvokeRules.tools(for: pluginId)
  }

  func call(
    pluginId: String,
    tool: String,
    arguments: [String: JSONValue],
    scratchDirectory: URL?
  ) async throws -> JSONValue {
    guard let definition = tools(for: pluginId)?.first(where: { $0.name == tool }) else {
      throw HelperError(.unsupported, "This operation is not supported.")
    }
    let effect: DataEffect = definition.readOnly ? .read : .write
    let outcome = await dispatch.execute(
      callId: callId,
      sessionId: sessionId,
      sessionToken: sessionToken,
      fence: fence,
      receivedAt: receivedAt,
      timeoutMs: timeoutMs,
      definitionId: pluginId,
      operation: tool,
      contract: nil,
      effect: effect,
      access: nil,
      arguments: arguments,
      permission: permission(pluginId),
      deviceName: deviceName
    )
    switch outcome {
    case .success(let value):
      return value
    case .failure(.dropped):
      dropFlag.markDropped()
      throw CancellationError()
    case .failure(.invalidArguments(let message)):
      throw PluginArgumentsError(message)
    case .failure(.helper(let error)):
      throw error
    }
  }
}

/// Manages built-in plugin MCP sessions on the iPhone integrations stream.
///
/// Each session maps a Host-assigned UUID to one of the phone's built-in plugin
/// keys. Sessions live only for the stream that opened them and end silently
/// when that stream detaches.
public final class IphoneMcpSessions: @unchecked Sendable {
  /// Matches `computerMcpMaxSessions` in `packages/protocol/src/computer-apps.ts`.
  public static let maxSessions = 16
  /// Matches `computerAppMaxTimeoutMs` in `packages/protocol/src/computer-apps.ts`.
  public static let defaultTimeoutMs = 60_000
  public static let capacityMessage =
    "Already running as many MCP server sessions as it can; try again when one ends."
  public static let unapprovedMessage = "This iPhone has no such plugin."
  public static let tooLargeMessage =
    "The MCP server sent a message larger than its stream carries, so its session ended."

  private struct Session {
    let id: String
    let token: UUID
    let pluginId: String
    let fence: AuxiliaryFence
    let gateGeneration: UInt64
    var inFlight: [JsonRpcRequestId: [String]] = [:]
  }

  private let lock = NSRecursiveLock()
  private let dispatch: IphoneDispatch
  private let serverVersion: String
  private let timeoutMs: Int
  private var sessions: [String: Session] = [:]

  public init(
    dispatch: IphoneDispatch,
    serverVersion: String,
    timeoutMs: Int = defaultTimeoutMs
  ) {
    self.dispatch = dispatch
    self.serverVersion = serverVersion
    self.timeoutMs = timeoutMs
  }

  public var activeSessionCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return sessions.count
  }

  /// Drops open sessions when the integrations stream ends or the runtime resets.
  /// Mirrors `LocalMcpServers.detach()`: sessions end without emitting close frames.
  public func detach(generation: UInt64? = nil) {
    lock.lock()
    let removed: [Session]
    if let generation {
      removed = sessions.values.filter { $0.gateGeneration == generation }
      for session in removed { sessions.removeValue(forKey: session.id) }
    } else {
      removed = Array(sessions.values)
      sessions.removeAll()
    }
    lock.unlock()
    for session in removed {
      dispatch.cancelSession(session.id, token: session.token)
    }
  }

  public func open(_ frame: [String: Any], fence: AuxiliaryFence, gateGeneration: UInt64) throws -> [String: Any]? {
    let parsed = try IphoneWire.mcpOpen(frame, expected: fence)
    return open(parsed, gateGeneration: gateGeneration)
  }

  public func open(_ open: IphoneMcpOpen, gateGeneration: UInt64) -> [String: Any]? {
    lock.lock()
    if sessions[open.sessionId] != nil {
      lock.unlock()
      return nil
    }
    guard let pluginId = open.builtinPluginId,
      dispatch.serves(pluginId),
      InvokeRules.tools(for: pluginId) != nil
    else {
      lock.unlock()
      return IphoneWire.mcpClosed(
        open.fence,
        sessionId: open.sessionId,
        code: .unapproved,
        message: Self.unapprovedMessage,
        confirmed: true
      )
    }
    guard sessions.count < Self.maxSessions else {
      lock.unlock()
      return IphoneWire.mcpClosed(
        open.fence,
        sessionId: open.sessionId,
        code: .failed,
        message: Self.capacityMessage,
        confirmed: true
      )
    }
    let token = UUID()
    sessions[open.sessionId] = Session(
      id: open.sessionId,
      token: token,
      pluginId: pluginId,
      fence: open.fence,
      gateGeneration: gateGeneration
    )
    dispatch.openSession(token, sessionId: open.sessionId, generation: gateGeneration)
    lock.unlock()
    return IphoneWire.mcpOpened(open.fence, sessionId: open.sessionId)
  }

  public func close(_ frame: [String: Any], fence: AuxiliaryFence) throws -> [String: Any] {
    let parsed = try IphoneWire.mcpClose(frame, expected: fence)
    return close(parsed)
  }

  public func close(_ close: IphoneMcpClose) -> [String: Any] {
    lock.lock()
    let removed = sessions.removeValue(forKey: close.sessionId)
    lock.unlock()
    let confirmed = dispatch.cancelSession(close.sessionId, token: removed?.token)
    return IphoneWire.mcpClosed(close.fence, sessionId: close.sessionId, confirmed: confirmed)
  }

  /// Synchronously consumes `notifications/cancelled` or registers an incoming message
  /// against its open session so later close/cancel frames observe it in stream order.
  public func prepareMessage(_ message: IphoneMcpMessage) -> PreparedMcpMessage? {
    let cancel = Self.parseCancelNotification(message.message)
    if cancel.isCancel {
      let callIds: [String]
      lock.lock()
      if let requestId = cancel.requestId,
        let session = sessions[message.sessionId],
        session.fence == message.fence
      {
        callIds = session.inFlight[requestId] ?? []
      } else {
        callIds = []
      }
      lock.unlock()
      for callId in callIds {
        dispatch.cancel(callId)
      }
      return nil
    }

    let requestId = Self.extractRequestId(from: message.message)
    let callId = "mcp:\(message.sessionId):\(UUID().uuidString)"

    lock.lock()
    guard var session = sessions[message.sessionId], session.fence == message.fence else {
      lock.unlock()
      return nil
    }
    let sessionToken = session.token
    let pluginId = session.pluginId
    let gateGeneration = session.gateGeneration
    guard dispatch.prepareCall(
      callId: callId,
      sessionId: message.sessionId,
      sessionToken: sessionToken,
      generation: gateGeneration
    ) else {
      lock.unlock()
      return nil
    }
    if let requestId {
      session.inFlight[requestId, default: []].append(callId)
      sessions[message.sessionId] = session
    }
    lock.unlock()

    return PreparedMcpMessage(
      message: message,
      pluginId: pluginId,
      sessionToken: sessionToken,
      requestId: requestId,
      callId: callId
    )
  }

  /// Releases a prepared message that will not be passed to `execute`.
  public func abandon(_ prepared: PreparedMcpMessage) {
    cleanupPrepared(prepared)
  }

  public func execute(
    _ prepared: PreparedMcpMessage,
    receivedAt: UInt64,
    permission: @escaping @Sendable (String) -> IphonePermission,
    deviceName: String
  ) async -> [String: Any]? {
    defer { cleanupPrepared(prepared) }
    let message = prepared.message
    let pluginId = prepared.pluginId
    let sessionToken = prepared.sessionToken

    guard isSessionCurrent(message.sessionId, token: sessionToken, fence: message.fence),
      !dispatch.isPendingCallCancelled(prepared.callId)
    else {
      return nil
    }

    let dropFlag = CallDropFlag()
    let host = IphonePluginHost(
      dispatch: dispatch,
      fence: message.fence,
      sessionId: message.sessionId,
      sessionToken: sessionToken,
      callId: prepared.callId,
      receivedAt: receivedAt,
      timeoutMs: timeoutMs,
      permission: permission,
      deviceName: deviceName,
      dropFlag: dropFlag
    )
    let responder = PluginMCPResponder(host: host, serverVersion: serverVersion)
    guard let reply = await responder.respond(pluginId: pluginId, message: message.message) else {
      return nil
    }
    if dropFlag.isDropped {
      return nil
    }
    guard isSessionCurrent(message.sessionId, token: sessionToken, fence: message.fence) else {
      return nil
    }

    let outgoing = IphoneWire.mcpMessage(message.fence, sessionId: message.sessionId, message: reply)
    do {
      _ = try FrameDecoder.encode(outgoing)
      guard isSessionCurrent(message.sessionId, token: sessionToken, fence: message.fence) else {
        return nil
      }
      return outgoing
    } catch FrameDecodeError.tooLarge {
      let ended = endSessionIfCurrent(message.sessionId, token: sessionToken, fence: message.fence)
      guard ended.ended else { return nil }
      return IphoneWire.mcpClosed(
        message.fence,
        sessionId: message.sessionId,
        code: .tooLarge,
        message: Self.tooLargeMessage,
        confirmed: ended.confirmed
      )
    } catch {
      let ended = endSessionIfCurrent(message.sessionId, token: sessionToken, fence: message.fence)
      guard ended.ended else { return nil }
      return IphoneWire.mcpClosed(
        message.fence,
        sessionId: message.sessionId,
        code: .failed,
        message: "The MCP server response could not be encoded.",
        confirmed: ended.confirmed
      )
    }
  }

  public func message(
    _ frame: [String: Any],
    fence: AuxiliaryFence,
    receivedAt: UInt64,
    permission: @escaping @Sendable (String) -> IphonePermission,
    deviceName: String
  ) async throws -> [String: Any]? {
    let parsed = try IphoneWire.mcpMessage(frame, expected: fence)
    return await message(parsed, receivedAt: receivedAt, permission: permission, deviceName: deviceName)
  }

  public func message(
    _ message: IphoneMcpMessage,
    receivedAt: UInt64,
    permission: @escaping @Sendable (String) -> IphonePermission,
    deviceName: String
  ) async -> [String: Any]? {
    guard let prepared = prepareMessage(message) else {
      return nil
    }
    return await execute(prepared, receivedAt: receivedAt, permission: permission, deviceName: deviceName)
  }

  private static func parseCancelNotification(_ message: JSONValue) -> (isCancel: Bool, requestId: JsonRpcRequestId?) {
    guard case .object(let envelope) = message,
      envelope["id"] == nil,
      envelope["jsonrpc"] == .string("2.0"),
      envelope["method"] == .string("notifications/cancelled")
    else {
      return (false, nil)
    }
    if case .object(let params) = envelope["params"] {
      return (true, JsonRpcRequestId(params["requestId"]))
    }
    return (true, nil)
  }

  private static func extractRequestId(from message: JSONValue) -> JsonRpcRequestId? {
    guard case .object(let envelope) = message else { return nil }
    return JsonRpcRequestId(envelope["id"])
  }

  private func cleanupPrepared(_ prepared: PreparedMcpMessage) {
    if let requestId = prepared.requestId {
      removeInFlight(
        sessionId: prepared.message.sessionId,
        sessionToken: prepared.sessionToken,
        requestId: requestId,
        callId: prepared.callId
      )
    }
    dispatch.finishCall(prepared.callId)
  }

  private func removeInFlight(
    sessionId: String,
    sessionToken: UUID,
    requestId: JsonRpcRequestId,
    callId: String
  ) {
    lock.lock()
    defer { lock.unlock() }
    guard var session = sessions[sessionId], session.token == sessionToken else { return }
    if var ids = session.inFlight[requestId] {
      ids.removeAll { $0 == callId }
      if ids.isEmpty {
        session.inFlight.removeValue(forKey: requestId)
      } else {
        session.inFlight[requestId] = ids
      }
      sessions[sessionId] = session
    }
  }

  private func isSessionCurrent(_ sessionId: String, token expected: UUID, fence: AuxiliaryFence) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard let current = sessions[sessionId] else { return false }
    return current.token == expected && current.fence == fence
  }

  private func endSessionIfCurrent(_ sessionId: String, token expected: UUID, fence: AuxiliaryFence) -> (ended: Bool, confirmed: Bool) {
    lock.lock()
    guard let current = sessions[sessionId],
      current.token == expected,
      current.fence == fence
    else {
      lock.unlock()
      return (false, false)
    }
    sessions.removeValue(forKey: sessionId)
    lock.unlock()
    let confirmed = dispatch.cancelSession(sessionId, token: expected)
    return (true, confirmed)
  }
}
