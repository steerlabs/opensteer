import AppKit
import Foundation
import MacOSSigning
import OpensteerAppleData

/// The helper as one object: the connections, the calls under way, and when
/// the process goes away again.
///
/// Every request runs on its own: each app is its own lane (`DataProvider`),
/// so a contact search never waits behind a question macOS is showing the
/// person, nor one app behind another.
@MainActor
public final class HelperService: IPCServerDelegate {
  /// `appleDataHelperMaxFrameBytes` in the protocol.
  static let maxFrameBytes = 4 * 1_024 * 1_024
  /// No connection for this long and the helper quits; the desktop launches it
  /// again on demand.
  static let idleTimeout: TimeInterval = 15 * 60
  static let tickInterval: TimeInterval = 1
  /// How long a process that has to restart waits, so the answer to the
  /// request that found out has been read.
  static let restartDelay: TimeInterval = 0.5
  /// The longest the process stays for answers it has given but not yet written.
  static let finalWrites: TimeInterval = 2

  private let plane: DataPlane
  private let imessage: IMessageChannel
  private let version: String
  private let now: () -> Date
  private let terminate: @MainActor () -> Void

  private var server: IPCServer?
  private var ticker: Timer?
  private var connections: [Int: IPCConnection] = [:]
  /// The `plugins.mcp` calls under way on each connection, by request id: what `plugins.cancel`
  /// and a closed connection stop.
  private(set) var pluginCalls: [Int: [Int: PluginCallFence]] = [:]
  private var callsInFlight = 0
  private var idleSince: Date?
  /// The desktop is quitting, or another instance took the socket: the process
  /// goes once nothing is under way. Another desktop connecting cancels it.
  private var exitRequested = false
  /// A grant this process can only use as a new one. Work under way is the only
  /// reason to wait; an open connection is not, because the desktop always has
  /// one and reconnects.
  private var restartPending = false
  private var ended = false

  init(
    plane: DataPlane, imessage: IMessageChannel, version: String,
    now: @escaping () -> Date = { Date() },
    terminate: @escaping @MainActor () -> Void
  ) {
    self.plane = plane
    self.imessage = imessage
    self.version = version
    self.now = now
    self.terminate = terminate
  }

  // MARK: - Lifecycle

  func start(socketURL: URL, verifier: PeerVerifier) throws {
    let server = IPCServer(
      socketURL: socketURL, verifier: verifier, delegate: self,
      subsystem: HelperIdentity.subsystem, maxFrameBytes: Self.maxFrameBytes)
    try server.start()
    self.server = server
    ticker = Timer.scheduledTimer(withTimeInterval: Self.tickInterval, repeats: true) {
      [weak self] _ in
      MainActor.assumeIsolated { self?.tick() }
    }
  }

  func stop() {
    ticker?.invalidate()
    ticker = nil
    // Only ever on the way out of the process.
    server?.stop(writing: Self.finalWrites)
    server = nil
  }

  func tick() {
    // A desktop that launched a fresh instance removed this one's socket:
    // nobody new can reach this process.
    if server?.ownsSocketPath() == false {
      exitRequested = true
      connections.removeAll()
    }
    if connections.isEmpty, callsInFlight == 0 {
      let since = idleSince ?? now()
      idleSince = since
      if now().timeIntervalSince(since) >= Self.idleTimeout {
        Log.lifecycle.notice("Quitting after fifteen idle minutes.")
        return quit()
      }
    } else {
      idleSince = nil
    }
    settle()
  }

  /// Full Disk Access reached this helper's app after this process started,
  /// and macOS gives it to the next one.
  func restartForGrant(_ reason: String) {
    Log.permissions.notice("\(reason, privacy: .public)")
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.restartDelay) { [weak self] in
      MainActor.assumeIsolated {
        self?.restartPending = true
        self?.settle()
      }
    }
  }

  /// Quits when something asked for it and nothing is under way: a call cut
  /// off by the process ending would leave its change unknown.
  private func settle() {
    guard callsInFlight == 0, restartPending || (exitRequested && connections.isEmpty) else {
      return
    }
    Log.lifecycle.notice("Quitting: a grant arrived, or nothing uses this helper.")
    quit()
  }

  private func quit() {
    guard !ended else { return }
    ended = true
    // Every connection closes first, behind the answers already written, so
    // the desktop sees the socket go and reconnects.
    stop()
    terminate()
  }

  // MARK: - Connections

  public func connectionOpened(_ connection: IPCConnection) {
    connections[connection.id] = connection
    idleSince = nil
    exitRequested = false
  }

  /// Nobody is left to hear how a call on it ends, so none of them starts a change any more.
  public func connectionClosed(_ connection: IPCConnection) {
    connections[connection.id] = nil
    for fence in pluginCalls.removeValue(forKey: connection.id)?.values ?? [:].values {
      _ = fence.cancel()
    }
  }

  public func connection(_ connection: IPCConnection, received frame: Data) {
    let receivedAt = now()
    guard let request = try? HelperRequest.decode(frame) else {
      connection.close()
      return
    }
    // Held from the frame's arrival, so a `plugins.cancel` read after it always finds it.
    let fence = request.method == "plugins.mcp" ? PluginCallFence() : nil
    if let fence { pluginCalls[connection.id, default: [:]][request.id] = fence }
    callsInFlight += 1
    var writeStart: (@Sendable () throws -> Void)?
    if let fence { writeStart = { try fence.startWrite() } }
    let budget = request.budget(receivedAt: receivedAt, writeStart: writeStart)
    Task {
      let response = await answer(request, connection: connection, budget: budget)
      if let fence, pluginCalls[connection.id]?[request.id] === fence {
        pluginCalls[connection.id]?[request.id] = nil
        if pluginCalls[connection.id]?.isEmpty == true { pluginCalls[connection.id] = nil }
      }
      if let payload = encode(response) {
        connection.send(payload)
      } else {
        connection.close()
      }
      callsInFlight -= 1
      settle()
    }
  }

  /// An answer the wire cannot carry is said as one: the connection, and every
  /// other call on it, goes on.
  private func encode(_ response: HelperResponse) -> Data? {
    let payload = try? JSONCoding.encoder.encode(response)
    guard let payload, payload.count > Self.maxFrameBytes else { return payload }
    return try? JSONCoding.encoder.encode(
      HelperResponse.failure(
        id: response.id, error: HelperError(.failed, "That answer is too large. Ask for less.")))
  }

  private func answer(
    _ request: HelperRequest, connection: IPCConnection, budget: WorkBudget
  ) async -> HelperResponse {
    do {
      return try await perform(request, connection: connection, budget: budget)
    } catch let error as HelperError {
      return .failure(id: request.id, error: error)
    } catch {
      return .failure(
        id: request.id,
        error: HelperError(.failed, "This Mac could not complete that request."))
    }
  }

  private func perform(
    _ request: HelperRequest, connection: IPCConnection, budget: WorkBudget
  ) async throws -> HelperResponse {
    switch request.method {
    case "data.status":
      return .success(
        id: request.id, result: DataStatusResult(grants: await plane.grantReader.current()))
    case "data.request":
      let params = try request.decodeParams(DataRequestParams.self)
      let grants = await plane.grantReader.request(params.grant)
      // Nobody can ask for Full Disk Access; asking means the person may have
      // switched it on. A process that still cannot read has a fresh one look,
      // whatever the child probe said.
      if params.grant == .fullDiskAccess, grants.fullDiskAccess != .granted {
        restartForGrant("Checking Full Disk Access again in a fresh process.")
      }
      return .success(id: request.id, result: DataStatusResult(grants: grants))
    case "plugins.mcp":
      let params = try request.decodeParams(PluginsMcpParams.self)
      let responder = PluginMCPResponder(
        host: BuiltinPlugins(plane: plane, budget: budget), serverVersion: version)
      return .success(
        id: request.id,
        result: PluginsMcpResult(
          message: await responder.respond(
            pluginId: params.pluginId, message: params.message,
            scratchDirectory: params.scratchDirectory.map { URL(fileURLWithPath: $0) })))
    case "plugins.cancel":
      let params = try request.decodeParams(PluginsCancelParams.self)
      // A call no longer held here has ended, and its answer is on its way.
      let stopped = pluginCalls[connection.id]?[params.requestId]?.cancel() ?? true
      return .success(id: request.id, result: PluginsCancelResult(stopped: stopped))
    case "imessage.account":
      return .success(id: request.id, result: try await imessage.account())
    case "imessage.poll":
      let params = try request.decodeParams(IMessagePollParams.self)
      return .success(
        id: request.id,
        result: try await imessage.poll(
          owner: params.owner, accountId: params.accountId, after: params.after,
          limit: params.limit))
    case "imessage.send":
      let params = try request.decodeParams(IMessageSendParams.self)
      return .success(
        id: request.id,
        result: try await imessage.send(
          owner: params.owner, accountId: params.accountId, key: params.key, to: params.to,
          text: params.text, budget: budget))
    case "helper.exit":
      return .success(id: request.id, result: requestExit(connection))
    default:
      throw HelperError(.unsupported, "This helper has no \(request.method).")
    }
  }

  /// The desktop is quitting. The process goes too, unless another Opensteer
  /// on this Mac still holds a connection to it: one installed helper serves
  /// Stable and Beta.
  private func requestExit(_ connection: IPCConnection) -> HelperExitResult {
    connections[connection.id] = nil
    guard connections.isEmpty else {
      Log.lifecycle.notice("Another desktop still uses this helper; staying.")
      return HelperExitResult(exiting: false)
    }
    exitRequested = true
    return HelperExitResult(exiting: true)
  }
}
