import Foundation
import MacOSSigning
import OpensteerHelperWire

/// The app's one socket: MCP messages in and out, the calls under way, and when the process goes.
///
/// Each connection is one MCP session of one Opensteer. The desktop decides which methods the
/// other end of a session may send; everything that reaches here, a verified Opensteer sent.
@MainActor
final class PluginServer: IPCServerDelegate {
  /// `pluginAppMaxFrameBytes` in `packages/protocol`.
  static let maxFrameBytes = 4 * 1_024 * 1_024
  /// What one tool's answer may weigh: a Home takes 1 MiB, its own envelope included.
  static let maxAnswerBytes = 1_000 * 1_024
  /// Where the desktop says until when a call may begin a change, in Unix milliseconds.
  static let deadlineKey = "opensteer/deadline"
  /// The longest a call may take, whatever it says or leaves out: as long as a Home gives one
  /// (`computerAppMaxTimeoutMs` in `packages/protocol`). None keeps the process from quitting.
  static let longestCall: TimeInterval = 60
  /// How long the process stays with no session and no work.
  static let idleSeconds: TimeInterval = 30
  /// How long a call stopped after its change began has to say how it ended.
  static let stopGrace: TimeInterval = 5
  /// The longest the process stays for answers it has given but not yet written.
  static let finalWrites: TimeInterval = 2

  private let pluginId: String
  private let plugin: any MacPlugin
  private let tools: [PluginTool]
  private let version: String
  private let idleSeconds: TimeInterval
  private let longestCall: TimeInterval
  private let stopGrace: TimeInterval
  private let ended: @MainActor () -> Void

  private var server: IPCServer?
  private var connections: Set<Int> = []
  private var calls: [Int: [JSONValue: PluginCall]] = [:]
  /// Work that may still touch the person's data, answered already or not.
  private var working = 0
  private var quitting = false
  private var idle: DispatchWorkItem?

  init(
    pluginId: String, plugin: any MacPlugin, tools: [PluginTool], version: String,
    idleSeconds: TimeInterval = PluginServer.idleSeconds,
    longestCall: TimeInterval = PluginServer.longestCall,
    stopGrace: TimeInterval = PluginServer.stopGrace, ended: @escaping @MainActor () -> Void
  ) {
    self.pluginId = pluginId
    self.plugin = plugin
    self.tools = tools
    self.version = version
    self.idleSeconds = idleSeconds
    self.longestCall = longestCall
    self.stopGrace = stopGrace
    self.ended = ended
  }

  // MARK: - Lifecycle

  func start(socketURL: URL, verifier: PeerVerifier) throws {
    let server = IPCServer(
      socketURL: socketURL, verifier: verifier, delegate: self,
      subsystem: PluginAppIdentity.current?.bundleIdentifier ?? "com.opensteer.plugin",
      maxFrameBytes: Self.maxFrameBytes)
    try server.start()
    self.server = server
    rest()
  }

  /// Takes no more calls and goes once none is under way: one cut off by the process ending would
  /// leave its change unknown. An open session is no reason to stay; its Opensteer opens another.
  func quit() {
    quitting = true
    rest()
  }

  /// Ends the process, now or once it has been idle long enough, if nothing keeps it.
  private func rest() {
    idle?.cancel()
    idle = nil
    guard working == 0 else { return }
    if quitting { return end() }
    guard connections.isEmpty else { return }
    let idle = DispatchWorkItem { [weak self] in
      MainActor.assumeIsolated { self?.end() }
    }
    self.idle = idle
    DispatchQueue.main.asyncAfter(deadline: .now() + idleSeconds, execute: idle)
  }

  private func end() {
    guard let server else { return }
    self.server = nil
    Log.lifecycle.notice("Quitting: nothing is under way.")
    // Every connection closes first, behind the answers already written.
    server.stop(writing: Self.finalWrites)
    ended()
  }

  // MARK: - Connections

  func connectionOpened(_ connection: IPCConnection) {
    connections.insert(connection.id)
    rest()
  }

  /// Nobody is left to hear how a call on it ends, so none of them starts a change any more.
  func connectionClosed(_ connection: IPCConnection) {
    connections.remove(connection.id)
    for call in calls.removeValue(forKey: connection.id)?.values ?? [:].values {
      _ = call.fence.close()
    }
    rest()
  }

  func connection(_ connection: IPCConnection, received frame: Data) {
    guard case .object(let message)? = try? JSONCoding.decoder.decode(JSONValue.self, from: frame),
      case .string(let method)? = message["method"]
    else {
      connection.close()
      return
    }
    var params: [String: JSONValue] = [:]
    if case .object(let given)? = message["params"] { params = given }
    guard let id = message["id"], id != .null else {
      if method == "notifications/cancelled", let cancelled = params["requestId"],
        let call = calls[connection.id]?[cancelled]
      {
        stop(call, "The call was stopped before anything was changed.")
      }
      return
    }
    let mcp = method == "initialize" || method == "ping" || method.hasPrefix("tools/")
    let limit = method == "tools/call" ? Self.maxAnswerBytes : Self.maxFrameBytes
    let call = PluginCall(
      limit: limit, send: { [weak connection] in connection?.send($0) },
      refuse: { method == "tools/call"
        ? PluginMCPResponder.refusal(id: id, $0) : Self.refusal(id: id, $0)
      })
    // Held from the frame's arrival, so a cancellation read after it always finds it.
    calls[connection.id, default: [:]][id] = call
    // A question waiting on the person is not work: nothing is lost when the app goes, and it stands
    // for as long as they take.
    let counts = !method.hasPrefix("opensteer/")
    let deadline = counts
      ? min(Self.deadline(params) ?? .distantFuture, Date(timeIntervalSinceNow: longestCall)) : nil
    if let deadline {
      DispatchQueue.main.asyncAfter(deadline: .now() + max(0, deadline.timeIntervalSinceNow)) {
        [weak self, weak call] in
        MainActor.assumeIsolated {
          if let call { self?.stop(call, "The request ran out of time before anything was changed.") }
        }
      }
    }
    if counts {
      guard !quitting else {
        return finish(
          call, id, on: connection.id,
          with: call.refuse(HelperError(.busy, "This plugin is restarting. Try again in a moment.")))
      }
      working += 1
      rest()
    }
    let budget = WorkBudget(requestEnd: deadline, writeStart: { try call.fence.startWrite() })
    Task {
      let reply: JSONValue
      if mcp {
        let responder = PluginMCPResponder(
          host: MacPluginHost(
            plugin: plugin, tools: tools, budget: budget, changing: { call.fence.writing }),
          serverVersion: version)
        reply = await responder.respond(pluginId: pluginId, message: .object(message)) ?? .null
      } else {
        do {
          let result = try await answer(method, params: params, budget: budget)
          reply = .object(["jsonrpc": .string("2.0"), "id": id, "result": result])
        } catch let error as HelperError {
          reply = Self.refusal(id: id, error)
        } catch {
          reply = Self.refusal(
            id: id,
            call.fence.writing
              ? HelperError(.outcomeUnknown, "The change may already have been made.")
              : HelperError(.failed, "This Mac could not complete that request."))
        }
      }
      finish(call, id, on: connection.id, with: reply)
      if counts { working -= 1 }
      rest()
    }
  }

  private func finish(_ call: PluginCall, _ id: JSONValue, on connection: Int, with reply: JSONValue) {
    call.settle(reply)
    if calls[connection]?[id] === call { calls[connection]?[id] = nil }
  }

  /// Answers a call that is to go no further: at once when no change of it began, and so none
  /// ever will; otherwise with how it ended, or that nobody can say.
  private func stop(_ call: PluginCall, _ sentence: String) {
    guard !call.settled else { return }
    if call.fence.close() { return call.settle(call.refuse(HelperError(.failed, sentence))) }
    DispatchQueue.main.asyncAfter(deadline: .now() + stopGrace) {
      MainActor.assumeIsolated {
        call.settle(
          call.refuse(HelperError(.outcomeUnknown, "The change may already have been made.")))
      }
    }
  }

  // MARK: - What only the desktop asks

  private func answer(_ method: String, params: [String: JSONValue], budget: WorkBudget)
    async throws -> JSONValue
  {
    switch method {
    case "opensteer/permissions":
      return await permissions()
    case "opensteer/permissions/request":
      guard case .string(let name)? = params["permission"],
        let permission = plugin.permissions.first(where: { $0.name == name })
      else { throw HelperError(.unsupported, "This plugin has no such permission.") }
      await permission.request()
      return await permissions()
    case "opensteer/quit":
      // Its answer is written before the process goes.
      DispatchQueue.main.async { [weak self] in
        MainActor.assumeIsolated { self?.quit() }
      }
      return .object([:])
    default:
      return try await plugin.request(method, params: params, budget: budget)
    }
  }

  /// Every permission, each on its own: one macOS is slow to answer for holds up no other.
  private func permissions() async -> JSONValue {
    await withTaskGroup(of: (String, JSONValue).self) { group in
      for permission in plugin.permissions {
        group.addTask { (permission.name, .string(await permission.state().rawValue)) }
      }
      var states: [String: JSONValue] = [:]
      for await (name, state) in group { states[name] = state }
      return .object(["permissions": .object(states)])
    }
  }

  // MARK: - The wire

  private static func deadline(_ params: [String: JSONValue]) -> Date? {
    guard case .object(let meta)? = params["_meta"], case .number(let at)? = meta[deadlineKey]
    else { return nil }
    return Date(timeIntervalSince1970: at / 1_000)
  }

  /// A refusal of a request that is not a tool call. Its code is in `data`, as JSON-RPC's own are
  /// numbers.
  private static func refusal(id: JSONValue, _ error: HelperError) -> JSONValue {
    .object([
      "jsonrpc": .string("2.0"),
      "id": id,
      "error": .object([
        "code": .number(-32_000),
        "message": .string(error.message),
        "data": .object(
          ["code": .string(error.code.rawValue)].merging(
            error.permission.map { ["permission": .string($0)] } ?? [:]) { own, _ in own }),
      ]),
    ])
  }
}

/// One request under way, answered once.
@MainActor
private final class PluginCall {
  let fence = WriteFence()
  let refuse: (HelperError) -> JSONValue
  private let limit: Int
  private var send: ((Data) -> Void)?

  init(
    limit: Int, send: @escaping (Data) -> Void, refuse: @escaping (HelperError) -> JSONValue
  ) {
    self.limit = limit
    self.send = send
    self.refuse = refuse
  }

  var settled: Bool { send == nil }

  /// An answer the wire cannot carry is said as one: the session, and every other call on it, goes
  /// on.
  func settle(_ reply: JSONValue) {
    guard let send else { return }
    self.send = nil
    if let payload = try? JSONCoding.encoder.encode(reply), payload.count <= limit {
      return send(payload)
    }
    let refusal = refuse(
      fence.writing
        ? HelperError(.outcomeUnknown, "The change was made, but its answer is too large to read.")
        : HelperError(.failed, "That answer is too large. Ask for less."))
    if let payload = try? JSONCoding.encoder.encode(refusal) { send(payload) }
  }
}

/// Where a call's change begins. Once closed the call can no longer start one, and closing says
/// whether one had already started.
final class WriteFence: @unchecked Sendable {
  private let lock = NSLock()
  private var closed = false
  private var started = false

  var writing: Bool { lock.withLock { started } }

  /// `WorkBudget.startWrite`, as a change of this call begins.
  func startWrite() throws {
    try lock.withLock {
      if closed { throw HelperError(.failed, "The call was stopped before anything was changed.") }
      started = true
    }
  }

  /// True when no change of this call had started, and so none ever will.
  func close() -> Bool {
    lock.withLock {
      closed = true
      return !started
    }
  }
}
