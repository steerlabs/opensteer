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

/// Bridges `PluginMCPResponder` onto `IphoneDispatch` so MCP `tools/call` and
/// legacy `host.integrations.invoke` share one admission, permission, effect,
/// concurrency, and work-budget implementation.
private struct IphonePluginHost: PluginHost, Sendable {
  let dispatch: IphoneDispatch
  let fence: AuxiliaryFence
  let sessionId: String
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
      callId: "mcp:\(sessionId):\(UUID().uuidString)",
      sessionId: sessionId,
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
      throw HelperError(.failed, message)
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
    let pluginId: String
    let fence: AuxiliaryFence
    let gateGeneration: UInt64
    let streamGeneration: UInt64
  }

  private let lock = NSRecursiveLock()
  private let dispatch: IphoneDispatch
  private let serverVersion: String
  private let timeoutMs: Int
  private var sessions: [String: Session] = [:]
  private var streamGeneration: UInt64 = 0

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
    streamGeneration &+= 1
    let removedIds: [String]
    if let generation {
      removedIds = sessions.values.filter { $0.gateGeneration == generation }.map(\.id)
      for id in removedIds { sessions.removeValue(forKey: id) }
    } else {
      removedIds = Array(sessions.keys)
      sessions.removeAll()
    }
    lock.unlock()
    for id in removedIds {
      dispatch.cancelSession(id)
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
    sessions[open.sessionId] = Session(
      id: open.sessionId,
      pluginId: pluginId,
      fence: open.fence,
      gateGeneration: gateGeneration,
      streamGeneration: streamGeneration
    )
    lock.unlock()
    return IphoneWire.mcpOpened(open.fence, sessionId: open.sessionId)
  }

  public func close(_ frame: [String: Any], fence: AuxiliaryFence) throws -> [String: Any] {
    let parsed = try IphoneWire.mcpClose(frame, expected: fence)
    return close(parsed)
  }

  public func close(_ close: IphoneMcpClose) -> [String: Any] {
    lock.lock()
    _ = sessions.removeValue(forKey: close.sessionId)
    lock.unlock()
    dispatch.cancelSession(close.sessionId)
    return IphoneWire.mcpClosed(close.fence, sessionId: close.sessionId, confirmed: true)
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
    guard let session = lookupSession(message.sessionId, fence: message.fence) else {
      return nil
    }
    let pluginId = session.pluginId
    let sessionStreamGen = session.streamGeneration

    let dropFlag = CallDropFlag()
    let host = IphonePluginHost(
      dispatch: dispatch,
      fence: message.fence,
      sessionId: message.sessionId,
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
    guard isSessionCurrent(message.sessionId, fence: message.fence, streamGeneration: sessionStreamGen) else {
      return nil
    }

    let outgoing = IphoneWire.mcpMessage(message.fence, sessionId: message.sessionId, message: reply)
    do {
      _ = try FrameDecoder.encode(outgoing)
      guard isSessionCurrent(message.sessionId, fence: message.fence, streamGeneration: sessionStreamGen) else {
        return nil
      }
      return outgoing
    } catch FrameDecodeError.tooLarge {
      guard endSessionIfCurrent(message.sessionId, fence: message.fence, streamGeneration: sessionStreamGen) else {
        return nil
      }
      return IphoneWire.mcpClosed(
        message.fence,
        sessionId: message.sessionId,
        code: .tooLarge,
        message: Self.tooLargeMessage,
        confirmed: true
      )
    } catch {
      guard endSessionIfCurrent(message.sessionId, fence: message.fence, streamGeneration: sessionStreamGen) else {
        return nil
      }
      return IphoneWire.mcpClosed(
        message.fence,
        sessionId: message.sessionId,
        code: .failed,
        message: "The MCP server response could not be encoded.",
        confirmed: true
      )
    }
  }

  private func lookupSession(_ sessionId: String, fence: AuxiliaryFence) -> Session? {
    lock.lock()
    defer { lock.unlock() }
    guard let session = sessions[sessionId], session.fence == fence else { return nil }
    return session
  }

  private func isSessionCurrent(_ sessionId: String, fence: AuxiliaryFence, streamGeneration expected: UInt64) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard let current = sessions[sessionId] else { return false }
    return current.fence == fence && current.streamGeneration == expected
  }

  private func endSessionIfCurrent(_ sessionId: String, fence: AuxiliaryFence, streamGeneration expected: UInt64) -> Bool {
    lock.lock()
    guard let current = sessions[sessionId],
      current.fence == fence,
      current.streamGeneration == expected
    else {
      lock.unlock()
      return false
    }
    sessions.removeValue(forKey: sessionId)
    lock.unlock()
    dispatch.cancelSession(sessionId)
    return true
  }
}
