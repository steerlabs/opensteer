import AppKit
import Foundation
import LockedUseCore

/// The helper, as one object: the socket, the sessions, the overlay, and the
/// clocks that make it go away again.
///
/// It is the control plane and lives on the main actor with the overlay.
/// Accessibility reads and posted events run on the work executor
/// (`WorkActor`); passive capture runs in its own bounded lane. That lets
/// a window chip's `Stop`, `session.close`,
/// `session.open` and `hello` answer at once while an app is not answering.
@MainActor
public final class HelperRuntime {
  public nonisolated static let protocolVersion = 11
  /// Protocol 11 adds `helper.exit`, which the desktop sends as it quits. The
  /// app and its helper are one release, so no earlier protocol is served.
  public nonisolated static let minProtocolVersion = 11
  /// No session and no connection for this long and the helper quits; the
  /// desktop relaunches it on demand.
  static let processIdleTimeout: TimeInterval = 15 * 60
  /// A session nothing has used for this long closes itself, so a lost answer
  /// cannot leave the Mac busy forever.
  static let sessionIdleTimeout: TimeInterval = 10 * 60
  static let tickInterval: TimeInterval = 5

  /// The calls answered outside the serial work lane.
  ///
  /// Session work is answered in the order it arrived, which keeps `observe`
  /// and `act` coherent. Opening and ending a session are bookkeeping that the
  /// person's `Stop`, and the Host's own close, must not wait behind, and
  /// passive permission reads keep the desktop's health checks alive while a
  /// batch runs. The data plane never touches an app's interface: each app it
  /// serves is its own lane (`DataProvider`), so a contact search never waits
  /// behind an observation, nor one app behind another. `hello` is answered on
  /// the connection itself, before any of these.
  nonisolated static let outOfBandMethods: Set<String> = [
    "display.resolve", "display.start", "display.demand", "display.refresh", "display.stop",
    "display.attach", "display.input-reset", "display.input",
    "view.open", "view.activate", "view.renew", "view.close",
    "permissions.get", "point.pick", "session.open", "session.close", "helper.exit",
    "data.status", "data.request", "data.invoke",
    "imessage.account", "imessage.poll", "imessage.send",
  ]

  /// Apps one session may hold on one Mac (`computerUseMaxSessionApps`).
  static let maxSessionApps = 8

  /// Owner-view/input routes are not scoped to an agent session. While Locked
  /// Use has exposed the workspace for one Run, none may share that exposure.
  private nonisolated static let lockedUseExclusiveMethods: Set<String> = [
    "display.resolve", "display.start", "display.demand", "display.refresh", "display.stop",
    "display.attach", "display.input-reset", "display.input",
    "view.windows", "view.open", "view.activate", "view.renew", "view.close",
    "window.resolve", "permissions.request", "point.pick",
  ]

  public let helperVersion: String
  private let peerRequirement: PeerRequirementMode
  private let catalog: AppCatalog
  private let monitor = WindowMonitor()
  private var overlay: OverlayController?
  private var server: IPCServer?

  private var connections: [Int: IPCConnection] = [:]
  private var closedConnectionIDs: Set<Int> = []
  @MainActor private final class PendingSessionOpen {
    enum Completion: Sendable, Equatable {
      case secured
      case relockFailed
    }

    let connectionID: Int
    let token: UUID
    nonisolated let preparationGate = LockedUsePreparationGate()
    var cancelled: Bool { preparationGate.isCancelled }
    private var completion: Completion?
    private var waiters: [CheckedContinuation<Completion, Never>] = []

    init(connectionID: Int, token: UUID) {
      self.connectionID = connectionID
      self.token = token
    }

    func cancelAndWait() async -> Completion {
      cancel()
      if let completion { return completion }
      return await withCheckedContinuation { waiters.append($0) }
    }

    func cancel() {
      preparationGate.cancel()
    }

    func finish(_ completion: Completion) {
      guard self.completion == nil else { return }
      self.completion = completion
      for waiter in waiters { waiter.resume(returning: completion) }
      waiters.removeAll()
    }
  }
  private var pendingSessionOpens: [String: PendingSessionOpen] = [:]
  func isSessionOpenPending(_ sessionID: String) -> Bool {
    pendingSessionOpens[sessionID] != nil
  }
  @MainActor private final class LockedSessionCleanup {
    enum Outcome: Sendable, Equatable {
      case secured
      case relockFailed
    }

    let sessionID: String
    let connectionID: Int
    let lease: LockedUseLease?
    let expectedConsole: LockedUseConsoleSession
    private(set) var outcome: Outcome?
    private var waiters: [CheckedContinuation<Outcome, Never>] = []

    init(
      sessionID: String, connectionID: Int, lease: LockedUseLease?,
      expectedConsole: LockedUseConsoleSession
    ) {
      self.sessionID = sessionID
      self.connectionID = connectionID
      self.lease = lease
      self.expectedConsole = expectedConsole
    }

    func wait() async -> Outcome {
      if let outcome { return outcome }
      return await withCheckedContinuation { waiters.append($0) }
    }

    func relockFailed() {
      guard outcome != .secured else { return }
      outcome = .relockFailed
      resumeWaiters(with: .relockFailed)
    }

    func secured() {
      outcome = .secured
      resumeWaiters(with: .secured)
    }

    private func resumeWaiters(with outcome: Outcome) {
      for waiter in waiters { waiter.resume(returning: outcome) }
      waiters.removeAll()
    }
  }
  private var lockedSessionCleanups: [String: LockedSessionCleanup] = [:]
  /// Same-process receipts for a secure cleanup whose reply may have been
  /// lost with its socket. A replacement helper has no such receipt and must
  /// independently secure the console before answering a recovery close.
  private struct SecuredLockedUseSession {
    let console: LockedUseConsoleSession
    let securedAt: Date
  }
  private var securedLockedUseSessions: [String: SecuredLockedUseSession] = [:]
  let registry = SessionRegistry()
  nonisolated let executor = SerialTaskChain()
  private let captureTargets = CaptureTargetStore()
  private let ownerViews = OwnerViewRegistry()
  private var appMutations: [String: AppMutationCoordinator] = [:]
  struct OwnerFocusKey: Hashable {
    let connectionID: Int
    let streamID: String
    let viewId: String
    let generation: Int
    let pid: pid_t
  }
  struct OwnerFocusEntry {
    let source: MacVideoSource
    let connection: IPCConnection
    let binding: MacVideoBinding
    let producer: any MacVideoProducing
    let slot: FocusSlot
  }
  private(set) var ownerAttachments: [String: MacOwnerAttachment] = [:]
  private(set) var ownerFocusSlots: [OwnerFocusKey: OwnerFocusEntry] = [:]
  var videoProducerFactory: MacWindowVideoRegistry.ProducerFactory?
  var openOwnerWindow:
    @WorkActor (AppBundleRecord, String, SessionCancellation, WorkBudget) async throws
      -> (OwnerViewWindow.Binding, Wire.ViewStateResult.OwnerWindowSummary) = {
        record, windowID, cancellation, budget in
        let binding = try await OwnerViewWindow.open(
          record: record, windowID: windowID, cancellation: cancellation, budget: budget)
        return (binding, binding.summary())
      }
  private var screenOff = false
  private var videoStorage: MacWindowVideoRegistry?
  private var video: MacWindowVideoRegistry {
    if let existing = videoStorage { return existing }
    let created = MacWindowVideoRegistry(
      initialScreenOff: screenOff,
      makeProducer: videoProducerFactory,
      retainBinding: { [weak self] target in
        guard let self else { return false }
        return self.captureTargets.contains(target) || self.ownerViews.contains(target)
      },
      resolve: { [weak self] source, connection, expectedWindowId in
        guard let self else { throw HelperError(.noSession, "Window sharing authority ended.") }
        return try self.resolveVideo(
          source, connection: connection, expectedWindowId: expectedWindowId)
      })
    videoStorage = created
    return created
  }
  private var videoTicker: Timer?
  private var activeVideoStarts = 0
  private var activeVideoStops = 0
  private var trackedVideoStreams: [String: (connection: IPCConnection, probe: RequestEnvelope)] =
    [:]
  var hasRunningVideoTicker: Bool { videoTicker != nil }
  var isVideoInitialized: Bool { videoStorage != nil }
  private var sleepObservers: [any NSObjectProtocol] = []
  private let dataPlane: DataPlane
  private let imessage: IMessageChannel
  /// `data.invoke` calls under way, which a pending restart waits for.
  private var appCallsInFlight = 0
  /// Calls answered outside the serial lane and still running, which an exit
  /// waits for as it does the lane.
  private var outOfBandInFlight = 0
  private var activePointPickConnectionID: Int?
  /// `Stop` ends the session at once; the Run learns it on its next call.
  private var stoppedSessions: [String: Date] = [:]
  private var idleSince: Date? = Date()
  private var ticker: Timer?
  /// ScreenCaptureKit reads the Screen Recording grant at process start, so the
  /// first time it is granted the helper has to be restarted to use it.
  private var quitOnceIdleReason: String?
  /// A desktop quit and asked this process to go; it does once nothing else
  /// uses it (`helper.exit`). Another desktop connecting cancels it.
  private var exitRequested = false
  private var exiting = false
  private var lastPermissions: PermissionsState?

  private let permissions: @Sendable () -> PermissionsState
  private let appRunning: @Sendable (String, String) -> Bool
  private let ownerInputAccess: @Sendable () -> (trusted: Bool, unlocked: Bool)
  private nonisolated let lockedUse: (any LockedUseRuntimeServing)?
  private nonisolated let lockedUseAvailableState: Locked<Bool>
  private var lockedUseRefreshInFlight = false
  /// How this process ends when the desktop that quit asked it to. Tests
  /// replace it, so asking a test's runtime to exit never ends the test.
  private let terminate: @MainActor () -> Void

  public convenience init(
    helperVersion: String, peerRequirement: PeerRequirementMode,
    catalog: AppCatalog = AppCatalog(), dataPlane: DataPlane = .standard(),
    imessage: IMessageChannel = .standard()
  ) {
    self.init(
      helperVersion: helperVersion, peerRequirement: peerRequirement,
      catalog: catalog, dataPlane: dataPlane, imessage: imessage,
      permissions: { Permissions.current() },
      appRunning: { AppProcess.anyInstanceRunning(bundleId: $0, path: $1) },
      lockedUse: LockedUseRuntime.current())
  }

  init(
    helperVersion: String,
    peerRequirement: PeerRequirementMode,
    catalog: AppCatalog = AppCatalog(),
    dataPlane: DataPlane = .standard(),
    imessage: IMessageChannel = .standard(),
    permissions: @escaping @Sendable () -> PermissionsState,
    appRunning: @escaping @Sendable (String, String) -> Bool = {
      AppProcess.anyInstanceRunning(bundleId: $0, path: $1)
    },
    ownerInputAccess: @escaping @Sendable () -> (trusted: Bool, unlocked: Bool) = {
      (AXIsProcessTrusted(), (try? HelperRuntime.requireUnlocked()) != nil)
    },
    overlay: OverlayController? = nil,
    terminate: @escaping @MainActor () -> Void = { NSApplication.shared.terminate(nil) },
    lockedUse: (any LockedUseRuntimeServing)? = nil
  ) {
    self.permissions = permissions
    self.appRunning = appRunning
    self.ownerInputAccess = ownerInputAccess
    self.overlay = overlay
    self.terminate = terminate
    self.helperVersion = helperVersion
    self.peerRequirement = peerRequirement
    self.catalog = catalog
    self.dataPlane = dataPlane
    self.imessage = imessage
    self.lockedUse = lockedUse
    self.lockedUseAvailableState = Locked(lockedUse?.initialAvailable ?? false)
  }

  // MARK: - Lifecycle

  public func start(socketURL: URL = HelperPaths.socket) throws {
    _ = PrivateAPI.windowGroupsAvailable
    lastPermissions = permissions()
    // Full Disk Access switched on after launch reaches this process only
    // from its next launch, so the helper restarts once nothing is under way.
    let runtime = self
    Task {
      await FullDiskAccessGrant.shared.whenGrantedAfterLaunch {
        Task { @MainActor in
          runtime.restartForGrant(
            "Full Disk Access was granted; restarting so reads can see it.")
        }
      }
    }
    let overlay = OverlayController(onStop: { [weak self] key in self?.stopFromOverlay(app: key) })
    self.overlay = overlay
    // The chips follow the windows they sit on.
    monitor.onWindowEvent = { [weak overlay] in
      Task { @MainActor in overlay?.windowsChanged() }
    }
    monitor.start()
    let server = IPCServer(
      socketURL: socketURL,
      verifier: PeerVerifier(mode: peerRequirement),
      onFrame: { [weak self] connection, frame in
        self?.receive(connection: connection, frame: frame)
      },
      onConnectionClosed: { [weak self] connection in
        Task { @MainActor in self?.connectionClosed(connection) }
      }
    )
    try server.start()
    self.server = server

    let timer = Timer.scheduledTimer(withTimeInterval: Self.tickInterval, repeats: true) {
      [weak self] _ in
      MainActor.assumeIsolated { self?.tick() }
    }
    RunLoop.main.add(timer, forMode: .common)
    ticker = timer
    syncVideoTicker()
    for name in [
      NSWorkspace.willSleepNotification, NSWorkspace.didWakeNotification,
      NSWorkspace.screensDidSleepNotification, NSWorkspace.screensDidWakeNotification,
      NSWorkspace.sessionDidResignActiveNotification,
      NSWorkspace.sessionDidBecomeActiveNotification,
    ] {
      sleepObservers.append(
        NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: .main)
        { [weak self] _ in
          MainActor.assumeIsolated {
            self?.workspaceChanged(name)
          }
        })
    }
  }

  func workspaceChanged(_ name: Notification.Name) {
    if name == NSWorkspace.screensDidSleepNotification { screenOff = true }
    if name == NSWorkspace.screensDidWakeNotification { screenOff = false }
    videoStorage?.workspaceChanged(name)
    if name == NSWorkspace.screensDidSleepNotification {
      releaseAllOwnerInput(reason: "secure-lock")
      syncVideoTicker()
      return
    }
    guard
      name == NSWorkspace.willSleepNotification
        || name == NSWorkspace.sessionDidResignActiveNotification
    else { return }
    releaseAllOwnerInput(reason: "secure-lock")
    for pending in pendingSessionOpens.values { pending.cancel() }
    // Stop native work even if desktop main has already suspended. The bridge
    // owns the ordered receipt and session-end notifications to the Runner.
    for id in Array(registry.sessions.keys) { closeSession(id, reason: nil, overlayEnding: nil) }
    updateOverlay()
    syncVideoTicker()
  }

  private var needsVideoTicker: Bool {
    activeVideoStarts > 0
      || activeVideoStops > 0
      || !trackedVideoStreams.isEmpty
      || !ownerAttachments.isEmpty
      || !ownerFocusSlots.isEmpty
  }

  private func syncVideoTicker() {
    guard !exiting else {
      videoTicker?.invalidate()
      videoTicker = nil
      return
    }
    if needsVideoTicker {
      guard videoTicker == nil else { return }
      let timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
        MainActor.assumeIsolated { self?.tickVideoAndOwnerInput() }
      }
      RunLoop.main.add(timer, forMode: .common)
      videoTicker = timer
    } else {
      videoTicker?.invalidate()
      videoTicker = nil
    }
  }

  private func pruneTrackedVideoStreams() {
    guard let videoStorage else {
      trackedVideoStreams.removeAll()
      return
    }
    trackedVideoStreams = trackedVideoStreams.filter { _, entry in
      videoStorage.app(of: entry.probe, connection: entry.connection) != nil
    }
  }

  private func tickVideoAndOwnerInput() {
    videoStorage?.tick()
    pruneTrackedVideoStreams()
    tickOwnerInput()
    syncVideoTicker()
  }

  private static func videoStreamProbeEnvelope(streamId: String) -> RequestEnvelope {
    RequestEnvelope(
      id: .null,
      method: "display.demand",
      params: .object([
        "streamId": .string(streamId),
        "revision": .number(0),
        "sources": .array([]),
      ]))
  }

  /// Routes one frame, on the connection's read queue, in the order frames
  /// arrived.
  ///
  /// `hello` is answered right here, so the frame after it always finds the
  /// connection greeted. Bookkeeping goes to the main actor at once. Work
  /// joins the serial lane with its deadline, counted from now: when that
  /// passes while the work still waits, it is refused as not done.
  nonisolated func receive(connection: IPCConnection, frame: Data) {
    let receivedAt = Date()
    guard let envelope = try? JSONCoding.decoder.decode(RequestEnvelope.self, from: frame) else {
      connection.send(
        response: .failure(
          id: .null,
          error: HelperError(.failed, "That message was not a request this helper understands.")
        )
      )
      return
    }
    guard connection.isGreeted else {
      greet(connection: connection, envelope: envelope)
      return
    }
    let deadline: Date?
    do {
      deadline = try envelope.deadline(receivedAt: receivedAt)
    } catch let error as HelperError {
      connection.send(response: .failure(id: envelope.id, error: error))
      return
    } catch {
      return
    }

    // `HelperRuntime` is main-actor isolated; only the reference crosses into
    // these tasks, and `perform` itself always runs on the main actor.
    let runtime = self
    if envelope.method == "hello" || Self.outOfBandMethods.contains(envelope.method) {
      Task { @MainActor in
        await runtime.answer(connection: connection, envelope: envelope, deadline: deadline)
      }
      return
    }
    let work = QueuedWork()
    if let deadline {
      DispatchQueue.global(qos: .userInitiated).asyncAfter(
        wallDeadline: .now() + max(0, deadline.timeIntervalSinceNow)
      ) {
        if work.expire() {
          connection.send(response: .failure(id: envelope.id, error: QueuedWork.expired))
        }
      }
    }
    executor.enqueue {
      guard work.start() else { return }
      await runtime.answer(connection: connection, envelope: envelope, deadline: deadline)
    }
  }

  public func stop() {
    PointPicker.cancelActive()
    releaseAllOwnerInput(reason: "stream-lost")
    videoStorage?.close()
    trackedVideoStreams.removeAll()
    videoTicker?.invalidate()
    videoTicker = nil
    for observer in sleepObservers {
      NSWorkspace.shared.notificationCenter.removeObserver(observer)
    }
    sleepObservers.removeAll()
    ticker?.invalidate()
    ticker = nil
    closeAllSessions(reason: nil)
    monitor.stop()
    server?.stop()
    server = nil
  }

  // MARK: - Frames

  /// One frame, answered now rather than routed: what `receive` does for a
  /// frame once it has been let through, and what tests drive directly.
  func handle(connection: IPCConnection, frame: Data) async {
    guard let envelope = try? JSONCoding.decoder.decode(RequestEnvelope.self, from: frame) else {
      connection.send(
        response: .failure(
          id: .null,
          error: HelperError(.failed, "That message was not a request this helper understands.")
        )
      )
      return
    }
    guard connection.isGreeted else {
      greet(connection: connection, envelope: envelope)
      return
    }
    let deadline: Date?
    do {
      deadline = try envelope.deadline(receivedAt: Date())
    } catch let error as HelperError {
      connection.send(response: .failure(id: envelope.id, error: error))
      return
    } catch {
      return
    }
    await answer(connection: connection, envelope: envelope, deadline: deadline)
  }

  private func answer(connection: IPCConnection, envelope: RequestEnvelope, deadline: Date?)
    async
  {
    guard !closedConnectionIDs.contains(connection.id) else { return }
    connections[connection.id] = connection
    idleSince = nil
    let outOfBand =
      envelope.method != "helper.exit" && Self.outOfBandMethods.contains(envelope.method)
    if outOfBand { outOfBandInFlight += 1 }
    defer {
      if outOfBand {
        outOfBandInFlight -= 1
        if exitRequested { DispatchQueue.main.async { [weak self] in self?.exitIfUnused() } }
      }
    }
    do {
      let result = try await perform(
        method: envelope.method, envelope: envelope, connection: connection,
        budget: WorkBudget(requestEnd: deadline))
      connection.send(response: .success(id: envelope.id, result: result))
      if envelope.method == "display.attach" {
        connection.enableMedia()
        video.attachmentReady(connection)
      }
    } catch let error as HelperError {
      let cleanupPending = envelope.method == "session.open" && error == Self.relockUnconfirmed
      var cleanupConsole: LockedUseConsoleSession?
      if cleanupPending,
        let params = try? envelope.decodeParams(
          Wire.SessionOpenParams.self, method: envelope.method)
      {
        cleanupConsole = lockedSessionCleanups[params.sessionId]?.expectedConsole
        if cleanupConsole == nil, let lockedUse {
          cleanupConsole = await lockedUse.cleanupConsole(sessionID: params.sessionId)
        }
      }
      connection.send(
        response: .failure(
          id: envelope.id, error: error,
          cleanupPending: cleanupPending, lockedUseConsole: cleanupConsole)
      )
    } catch let error as OwnerViewWindow.Failure {
      connection.send(
        response: .failure(
          id: envelope.id,
          error: HelperError(
            .staleObservation,
            error.reason == "window-identity-lost"
              ? "This window's identity is no longer available." : "Window closed")))
    } catch {
      connection.send(
        response: .failure(
          id: envelope.id,
          error: HelperError(.failed, "This Mac could not complete that request.")
        )
      )
    }
  }

  /// The first frame on a connection. It touches nothing the main actor
  /// owns, so it is answered on the connection's own queue, ahead of every
  /// frame after it.
  private nonisolated func greet(connection: IPCConnection, envelope: RequestEnvelope) {
    guard envelope.method == "hello" else {
      connection.send(
        response: .failure(
          id: envelope.id,
          error: HelperError(.failed, "The first message on a connection must be hello.")
        )
      )
      connection.close()
      return
    }
    guard let params = try? envelope.params.decoded(as: Wire.HelloParams.self) else {
      connection.send(
        response: .failure(
          id: envelope.id,
          error: HelperError(.incompatibleVersion, "This helper could not read that hello.")
        )
      )
      connection.close()
      return
    }
    guard
      params.protocolVersion >= Self.minProtocolVersion,
      params.protocolVersion <= Self.protocolVersion
    else {
      connection.send(
        response: .failure(
          id: envelope.id,
          error: HelperError(
            .incompatibleVersion,
            "This Mac's Opensteer Computer Use speaks protocol "
              + "\(Self.minProtocolVersion)–\(Self.protocolVersion); update Opensteer."
          )
        )
      )
      connection.close()
      return
    }
    let videoProfile = params.videoProfile == 1 ? 1 : nil
    let login = params.lockedUseVersion == LockedUseRuntime.version ? lockedUse?.login : nil
    let lockedUseVersion = login == nil ? nil : LockedUseRuntime.version
    let lockedUseAvailable = lockedUseVersion == nil ? nil : lockedUseAvailableState.current
    connection.markGreeted(
      protocolVersion: params.protocolVersion,
      ownerViewVersion: params.ownerViewVersion == 3 ? 3 : nil, loginText: params.loginText,
      ownerInputVersion: params.ownerInputVersion == 2 ? 2 : nil, videoProfile: videoProfile,
      lockedUseVersion: lockedUseVersion)
    connection.send(
      response: .success(
        id: envelope.id,
        result: Wire.HelloResult(
          loginText: connection.loginReceiver?.key,
          lockedUseVersion: lockedUseVersion,
          lockedUseConsole: login,
          lockedUseAvailable: lockedUseAvailable,
          ownerViewVersion: params.ownerViewVersion == 3 ? 3 : nil,
          ownerInputVersion: params.ownerInputVersion == 2 ? 2 : nil,
          videoProfile: videoProfile,
          helperVersion: helperVersion,
          minProtocolVersion: Self.minProtocolVersion,
          permissions: permissions(),
          protocolVersion: Self.protocolVersion,
          routes: Wire.HelloResult.Routes(
            windowLocation: PrivateAPI.backgroundPointerDeliveryAvailable,
            windowGroups: PrivateAPI.windowGroupsAvailable
          )
        )
      )
    )
    let runtime = self
    Task { @MainActor in runtime.greeted(connection) }
  }

  private func greeted(_ connection: IPCConnection) {
    guard !closedConnectionIDs.contains(connection.id) else { return }
    connections[connection.id] = connection
    idleSince = nil
    exitRequested = false
  }

  private func perform(
    method: String,
    envelope: RequestEnvelope,
    connection: IPCConnection,
    budget: WorkBudget
  ) async throws -> any Encodable {
    if Self.lockedUseExclusiveMethods.contains(method),
      lockedUse?.accessFence.allowsOwnerAccess == false
    {
      throw HelperError(
        .unsupported, "That owner interface is unavailable while a Run is using Locked Use.")
    }
    switch method {
    case "hello":
      throw HelperError(.failed, "This connection has already said hello.")
    case "permissions.get":
      return Wire.PermissionsResult(permissions: refreshPermissions(deferRestart: true))
    case "point.pick":
      activePointPickConnectionID = connection.id
      defer {
        if activePointPickConnectionID == connection.id {
          activePointPickConnectionID = nil
        }
      }
      return try await PointPicker.pick {
        try budget.check()
        try Self.requireUnlocked()
        guard !self.closedConnectionIDs.contains(connection.id),
          self.lockedUse?.accessFence.allowsOwnerAccess != false
        else { throw HelperError(.unsupported, "Point is no longer available.") }
      }
    case "permissions.request":
      let params = try envelope.decodeParams(Wire.PermissionsRequestParams.self, method: method)
      let pane = try params.validatedPane()
      return Wire.PermissionsResult(permissions: requestPermissions(pane: pane))
    case "apps.installed":
      return await catalog.installed(
        try envelope.decodeParams(Wire.InstalledAppsParams.self, method: method))
    case "app.resolve":
      let params = try envelope.decodeParams(Wire.ResolveParams.self, method: method)
      let record = try await catalog.resolve(query: params.app)
      return Wire.ResolveAppResult(app: AppResolver.resolved(record))
    case "display.input-reset":
      return try await resetOwnerInput(envelope, connection: connection)
    case "display.input":
      return try await ownerInput(envelope, connection: connection, budget: budget)
    case "display.start":
      let streamId = (try? envelope.decodeParams(
        MacWindowVideoRegistry.StreamParams.self, method: method))?.streamId
      activeVideoStarts += 1
      syncVideoTicker()
      defer {
        activeVideoStarts -= 1
        syncVideoTicker()
      }
      let result = try await video.start(envelope, connection: connection, budget: budget)
      if let streamId {
        trackedVideoStreams[streamId] = (
          connection: connection, probe: Self.videoStreamProbeEnvelope(streamId: streamId)
        )
      }
      restoreConnection(video.app(of: envelope, connection: connection))
      return result
    case "display.stop":
      activeVideoStops += 1
      syncVideoTicker()
      defer {
        activeVideoStops -= 1
        videoStorage?.tick()
        pruneTrackedVideoStreams()
        syncVideoTicker()
      }
      let result = try await video.stop(envelope, connection: connection, budget: budget)
      tickOwnerInput()
      return result
    case "display.resolve", "display.demand", "display.refresh", "display.attach":
      let result = try video.perform(envelope, connection: connection)
      if method == "display.attach" || method == "display.demand" {
        restoreConnection(video.app(of: envelope, connection: connection))
      }
      tickOwnerInput()
      for attachment in ownerAttachments.values where !attachment.active.current {
        await waitForOwnerCleanup(attachment)
      }
      syncVideoTicker()
      return result
    case "view.windows":
      let params = try envelope.decodeParams(Wire.OwnerWindowsParams.self, method: method)
      let accessFence = lockedUse?.accessFence
      let requireOwnerAccess: @Sendable () throws -> Void = {
        try Self.requireOwnerAccess(accessFence)
      }
      let verdict = AppPolicy.verdict(for: params.app.bundleId)
      guard verdict.allowed else { throw HelperError(.appNotAllowed, verdict.reason) }
      let record = try await catalog.verifiedRecord(for: params.app)
      try requireOwnerAccess()
      return Wire.OwnerWindowsResult(
        windows: try await SessionWindows.ownerWindows(
          record: record, budget: budget, check: requireOwnerAccess
        ).windows)
    case "window.resolve":
      let params = try envelope.decodeParams(Wire.WindowResolveParams.self, method: method)
      let accessFence = lockedUse?.accessFence
      let requireOwnerAccess: @Sendable () throws -> Void = {
        try Self.requireOwnerAccess(accessFence)
      }
      if let id = params.windowId {
        guard (try? Self.requireUnlocked()) != nil else {
          return Wire.WindowResolveResult(
            windowId: nil, app: nil, title: nil, unavailableReason: "locked")
        }
        do {
          let app = try await WindowIdentities.app(id)
          try requireOwnerAccess()
          let verdict = AppPolicy.verdict(for: app.bundleId)
          guard verdict.allowed else { throw HelperError(.appNotAllowed, verdict.reason) }
          _ = try await catalog.verifiedRecord(for: app)
          try requireOwnerAccess()
          let result = try await Self.queryTabWindow(id: id, app: app)
          try requireOwnerAccess()
          return result
        } catch let error as OwnerViewWindow.Failure {
          return Wire.WindowResolveResult(
            windowId: nil, app: nil, title: nil, unavailableReason: error.reason)
        } catch let error as HelperError where error == SessionWindows.closed {
          return Wire.WindowResolveResult(
            windowId: nil, app: nil, title: nil, unavailableReason: "window-closed")
        }
      }
      guard let app = params.app else {
        throw HelperError(.failed, "Name an exact window or approved app.")
      }
      let verdict = AppPolicy.verdict(for: app.bundleId)
      guard verdict.allowed else { throw HelperError(.appNotAllowed, verdict.reason) }
      try Self.requireUnlocked()
      let record = try await catalog.verifiedRecord(for: app)
      try requireOwnerAccess()
      return try await Self.resolveTabWindow(
        record: record, budget: budget, check: requireOwnerAccess)
    case "session.windows", "session.windowsExisting", "session.bind", "session.bindExisting":
      let binding = method == "session.bind" || method == "session.bindExisting"
      let noLaunch = method == "session.windowsExisting" || method == "session.bindExisting"
      let requested: SessionApp
      let sessionID: String
      let window: String?
      if binding {
        let params = try envelope.decodeParams(Wire.BindParams.self, method: method)
        requested = params.app
        sessionID = params.sessionId
        window = params.windowId
      } else {
        let params = try envelope.decodeParams(Wire.WindowsParams.self, method: method)
        requested = params.app
        sessionID = params.sessionId
        window = nil
      }
      let opened = try await session(sessionID, connection: connection)
      let cancellation = opened.cancellation
      let accessFence = lockedUse?.accessFence
      let lease = opened.lockedUseLease
      let requireSessionAccess: @Sendable () throws -> Void = {
        try cancellation.check()
        try Self.requireSessionAccess(accessFence, sessionID: sessionID, lease: lease)
      }
      try requireSessionAccess()
      let state = try await appState(
        opened, requested, needsControl: false, check: requireSessionAccess)
      try requireSessionAccess()
      let inventory = try await SessionWindows.windows(
        app: state, monitor: monitor, budget: budget,
        check: requireSessionAccess, launching: !noLaunch && window == nil,
        processAcquired: { pid in
          try await MainActor.run {
            try requireSessionAccess()
            try Self.validateObservationCommit(
              current: self.registry.sessions[sessionID], expected: opened, app: state,
              connectionID: connection.id)
            if let old = opened.processIdentifiers[state.key], old != pid {
              self.monitor.forget(processIdentifier: old)
            }
            opened.processIdentifiers[state.key] = pid
            try cancellation.check()
            try budget.check()
          }
        })
      try requireSessionAccess()
      try Self.validateObservationCommit(
        current: registry.sessions[sessionID], expected: opened, app: state,
        connectionID: connection.id)
      if !binding { return Wire.WindowsResult(windows: inventory) }
      let requireBindAccess: @Sendable () throws -> Void = {
        try requireSessionAccess()
        try budget.check()
      }
      let selected = try await SessionWindows.bind(
        app: state, window: window, monitor: monitor,
        check: requireBindAccess)
      try requireSessionAccess()
      try await publishCurrent(of: state, in: opened, connectionID: connection.id)
      return Wire.BindResult(window: selected)
    case "view.open", "view.activate", "view.renew", "view.close":
      guard connection.negotiatedOwnerViewVersion == 3 else {
        throw HelperError(
          .unsupported, "Negotiate owner-view version 3 before opening an owner view.")
      }
      let params = try envelope.decodeParams(Wire.ViewParams.self, method: method)
      return try await ownerView(
        method: method, params: params, connection: connection, budget: budget)
    case "session.open":
      return try await openSession(
        params: try envelope.decodeParams(Wire.SessionOpenParams.self, method: method),
        connection: connection
      )
    case "helper.exit":
      return requestExit(connection: connection)
    case "session.close":
      let params = try envelope.decodeParams(Wire.SessionParams.self, method: method)
      try await closeRequestedSession(params, connection: connection)
      return params.cleanupVersion == 1
        ? Wire.SessionCloseResult(cleanupConfirmed: true) : Wire.EmptyResult()
    case "session.observe":
      let params = try envelope.decodeParams(Wire.ObserveParams.self, method: method)
      return Wire.ObservationResult(
        observation: try await observe(params: params, connection: connection, budget: budget)
      )
    case "session.act":
      let params = try envelope.decodeParams(Wire.ActParams.self, method: method)
      return try await act(params: params, connection: connection, budget: budget)
    case "data.status":
      return Wire.DataStatusResult(grants: await dataPlane.grantReader.current())
    case "data.request":
      let params = try envelope.decodeParams(Wire.DataRequestParams.self, method: method)
      // A question on the person's screen is work under way: a restart for a
      // grant waits for it rather than taking it down.
      appCallsInFlight += 1
      defer {
        appCallsInFlight -= 1
        if exitRequested { DispatchQueue.main.async { [weak self] in self?.exitIfUnused() } }
        if quitOnceIdleReason != nil {
          DispatchQueue.main.async { [weak self] in self?.restartIfGrantPending() }
        }
      }
      let grants = await dataPlane.grantReader.request(params.grant)
      // Nobody can ask for Full Disk Access; asking means the person may have
      // switched it on. A process that still cannot read has a fresh one look,
      // whatever the child probe said.
      if params.grant == .fullDiskAccess, grants.fullDiskAccess != .granted {
        restartForGrant("Checking Full Disk Access again in a fresh process.")
      }
      return Wire.DataStatusResult(grants: grants)
    case "data.invoke":
      let params = try envelope.decodeParams(Wire.DataInvokeParams.self, method: method)
      appCallsInFlight += 1
      defer {
        appCallsInFlight -= 1
        if exitRequested { DispatchQueue.main.async { [weak self] in self?.exitIfUnused() } }
        if quitOnceIdleReason != nil {
          // After this call's answer has been written.
          DispatchQueue.main.async { [weak self] in self?.restartIfGrantPending() }
        }
      }
      return Wire.DataInvokeResult(value: try await dataPlane.invoke(params, budget: budget))
    case "imessage.account":
      return try await imessage.account()
    case "imessage.poll":
      let params = try envelope.decodeParams(Wire.IMessagePollParams.self, method: method)
      return try await imessage.poll(
        owner: params.owner, accountId: params.accountId, after: params.after,
        limit: params.limit)
    case "imessage.send":
      let params = try envelope.decodeParams(Wire.IMessageSendParams.self, method: method)
      appCallsInFlight += 1
      defer {
        appCallsInFlight -= 1
        if exitRequested { DispatchQueue.main.async { [weak self] in self?.exitIfUnused() } }
        if quitOnceIdleReason != nil {
          DispatchQueue.main.async { [weak self] in self?.restartIfGrantPending() }
        }
      }
      return try await imessage.send(
        owner: params.owner, accountId: params.accountId, key: params.key, to: params.to,
        text: params.text, budget: budget)
    default:
      throw HelperError(.unsupported, "This helper has no \(method).")
    }
  }

  // MARK: - Permissions

  private func requestPermissions(pane: PermissionPane?) -> PermissionsState {
    refreshPermissions(Permissions.request(pane: pane), deferRestart: true)
  }

  @discardableResult
  private func refreshPermissions(
    _ current: PermissionsState? = nil,
    deferRestart: Bool
  ) -> PermissionsState {
    let current = current ?? permissions()
    let before = lastPermissions ?? current
    lastPermissions = current
    let transition = Self.permissionTransition(from: before, to: current)

    if transition.restartForScreenRecording {
      quitOnceIdleReason =
        "Screen Recording was granted; restarting so ScreenCaptureKit can see it."
      Log.permissions.notice(
        "macOS Screen Recording was granted; the helper will restart once no session is open."
      )
      if deferRestart {
        // After the answer to this very request has been written. The desktop
        // keeps its connection open to poll permissions, so waiting for the
        // connection to go away would mean waiting forever.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
          self?.restartIfGrantPending()
        }
      }
    }
    return current
  }

  public struct PermissionTransition: Equatable, Sendable {
    public let restartForScreenRecording: Bool
  }

  public nonisolated static func permissionTransition(
    from previous: PermissionsState,
    to current: PermissionsState
  ) -> PermissionTransition {
    PermissionTransition(
      restartForScreenRecording: previous.screenRecording == .denied
        && current.screenRecording == .granted
    )
  }

  /// Whether the process has to go, now that a grant has changed.
  ///
  /// ScreenCaptureKit reads the Screen Recording grant at process start, so a
  /// helper that was running when the person granted it can never capture; the
  /// desktop relaunches it and the person sees nothing. Work under way is the
  /// only reason to wait — a live session, which it would be rude to leave
  /// mid-batch, and an app call, whose change would be left unknown — and an
  /// open connection is not, because the desktop always has one.
  public enum RestartDecision: Equatable, Sendable {
    case stay
    case restart
  }

  public nonisolated static func restartDecision(
    grantPending: Bool, sessionActive: Bool, lockedLifecycleActive: Bool = false,
    appCallsInFlight: Bool
  ) -> RestartDecision {
    grantPending && !sessionActive && !lockedLifecycleActive && !appCallsInFlight
      ? .restart : .stay
  }

  /// A grant this process can only use after a restart: the restart waits for
  /// whatever is under way, as Screen Recording's does.
  private func restartForGrant(_ reason: String) {
    if quitOnceIdleReason == nil { quitOnceIdleReason = reason }
    Log.permissions.notice("\(reason, privacy: .public)")
    // After the answer to the request that found it has been written.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
      self?.restartIfGrantPending()
    }
  }

  private func restartIfGrantPending() {
    guard let reason = quitOnceIdleReason,
      Self.restartDecision(
        grantPending: true, sessionActive: !registry.sessions.isEmpty,
        lockedLifecycleActive: !pendingSessionOpens.isEmpty || !lockedSessionCleanups.isEmpty,
        appCallsInFlight: appCallsInFlight > 0) == .restart
    else { return }
    Log.lifecycle.notice("Quitting: \(reason, privacy: .public)")
    // Every connection is closed first so the desktop sees the socket go and
    // reconnects, rather than waiting on a process that is on its way out.
    server?.stop()
    server = nil
    NSApplication.shared.terminate(nil)
  }

  // MARK: - Exit

  /// The desktop is quitting. Its connection ends here exactly as a dropped
  /// one does, sessions and all; the process then goes too, unless another
  /// Opensteer app on this Mac still holds a connection to it (one installed
  /// helper serves Stable and Beta).
  func requestExit(connection: IPCConnection) -> Wire.HelperExitResult {
    Log.lifecycle.notice("The desktop is quitting; ending its connection.")
    // Every socket of the app that is quitting ends with it: a watched window
    // has a video socket of its own, and it is not another app. Close both
    // peer-PID matches and any media sockets attached to this connection's
    // streams (covering cases where `peerProcessIdentifier` is unavailable).
    var peerConnections: [IPCConnection] = []
    if let quitting = connection.peerProcessIdentifier {
      peerConnections.append(
        contentsOf: connections.values.filter {
          $0 !== connection && $0.peerProcessIdentifier == quitting
        })
    }
    for mediaID in videoStorage?.attachedMediaConnectionIDs(for: connection) ?? [] {
      if let media = connections[mediaID], media !== connection,
        !peerConnections.contains(where: { $0 === media })
      {
        peerConnections.append(media)
      }
    }
    for other in peerConnections {
      connectionClosed(other, ending: .ended)
      other.close()
    }
    // A quit is not a lost connection: no chip turns amber.
    connectionClosed(connection, ending: .ended)
    guard connections.isEmpty, registry.sessions.isEmpty else {
      Log.lifecycle.notice("Another desktop still uses this helper; staying.")
      return Wire.HelperExitResult(exiting: false)
    }
    // A pending Locked Use open or relock belongs to the desktop that just
    // quit. Remember its exit while that secure lifecycle settles; terminating
    // here would strand an exposed console or let a late lease outlive us.
    exitRequested = true
    // After the answer to this request has been written.
    DispatchQueue.main.async { [weak self] in self?.exitIfUnused() }
    return Wire.HelperExitResult(exiting: true)
  }

  /// Exits once an app call under way has ended and the serial lane has run
  /// out: closing the sessions cancelled that work between actions, and the
  /// action in hand finishes rather than being cut off by the process ending.
  func exitIfUnused() {
    guard exitRequested, !exiting, connections.isEmpty, registry.sessions.isEmpty,
      pendingSessionOpens.isEmpty,
      lockedSessionCleanups.isEmpty,
      appCallsInFlight == 0, outOfBandInFlight == 0, ownerAttachments.isEmpty
    else { return }
    let runtime = self
    executor.enqueue {
      await MainActor.run {
        guard runtime.exitRequested, !runtime.exiting, runtime.connections.isEmpty,
          runtime.registry.sessions.isEmpty, runtime.lockedSessionCleanups.isEmpty,
          runtime.pendingSessionOpens.isEmpty,
          runtime.appCallsInFlight == 0,
          runtime.outOfBandInFlight == 0, runtime.ownerAttachments.isEmpty
        else { return }
        runtime.exiting = true
        Log.lifecycle.notice("Quitting: the desktop quit.")
        runtime.server?.stop()
        runtime.server = nil
        runtime.terminate()
      }
    }
  }

  // MARK: - Sessions

  private static let relockUnconfirmed = HelperError(
    .failed, "The Mac kept its Locked Use cover because secure relock could not be confirmed.")

  private func session(_ sessionId: String, connection: IPCConnection) async throws
    -> HelperSession
  {
    if let stoppedAt = stoppedSessions[sessionId], Date().timeIntervalSince(stoppedAt) < 3_600 {
      throw HelperError(.stoppedByUser, "The person stopped this session on their Mac.")
    }
    guard let session = registry.sessions[sessionId] else {
      throw HelperError(.noSession, "That session is no longer open on this Mac.")
    }
    guard session.connectionID == connection.id else {
      throw HelperError(.noSession, "That session belongs to another connection.")
    }
    if let lockedUse,
      !(await lockedUse.permits(sessionID: sessionId, lease: session.lockedUseLease))
    {
      throw HelperError(.unsupported, LockedUseRuntimeError.leaseEnded.userMessage)
    }
    session.lastUsedAt = Date()
    return session
  }

  /// Bookkeeping only: it names the session. It
  /// claims nothing, resolves nothing and waits on nothing, so it is never
  /// `busy` and never slow.
  private func openSession(
    params: Wire.SessionOpenParams,
    connection: IPCConnection
  ) async throws -> Wire.SessionOpenResult {
    guard !closedConnectionIDs.contains(connection.id) else {
      throw HelperError(.noSession, "That connection closed before the session opened.")
    }
    if let stoppedAt = stoppedSessions[params.sessionId],
      Date().timeIntervalSince(stoppedAt) < 3_600
    {
      throw HelperError(.stoppedByUser, "The person stopped this session on their Mac.")
    }
    if let existing = registry.sessions[params.sessionId] {
      guard existing.connectionID == connection.id else {
        throw HelperError(.noSession, "That session belongs to another connection.")
      }
      guard existing.runId == params.runId else { throw LoginEnvelopeCrypto.refusal }
      if let lockedUse {
        let permitted = await lockedUse.permits(
          sessionID: existing.sessionId, lease: existing.lockedUseLease)
        guard registry.sessions[params.sessionId] === existing else {
          throw HelperError(.noSession, "That session is no longer open on this Mac.")
        }
        guard permitted else {
          throw HelperError(.unsupported, LockedUseRuntimeError.leaseEnded.userMessage)
        }
      }
      existing.lastUsedAt = Date()
      return Wire.SessionOpenResult(
        lockedUse: params.cleanupVersion == 1 && existing.lockedUseLease != nil ? true : nil,
        lockedUseConsole: params.cleanupVersion == 1 ? existing.lockedUseLease?.console : nil,
        sessionId: existing.sessionId)
    }
    guard pendingSessionOpens[params.sessionId] == nil else {
      throw HelperError(.noSession, "That session is already opening.")
    }
    let pending = PendingSessionOpen(connectionID: connection.id, token: UUID())
    pendingSessionOpens[params.sessionId] = pending
    defer {
      if pendingSessionOpens[params.sessionId] === pending {
        pendingSessionOpens[params.sessionId] = nil
      }
      pending.finish(.secured)
      if quitOnceIdleReason != nil || exitRequested {
        DispatchQueue.main.async { [weak self] in
          self?.restartIfGrantPending()
          self?.exitIfUnused()
        }
      }
    }
    // Register before joining a previous relock. A close, connection loss or
    // workspace transition must be able to cancel this replacement while it
    // waits, rather than letting it acquire another lease after cleanup.
    if let cleanup = lockedSessionCleanups[params.sessionId] {
      if await cleanup.wait() == .relockFailed {
        pending.finish(.relockFailed)
        throw Self.relockUnconfirmed
      }
    }
    guard pendingSessionOpens[params.sessionId] === pending, !pending.cancelled,
      !closedConnectionIDs.contains(connection.id), connections[connection.id] === connection
    else {
      throw HelperError(.noSession, "That connection closed before the session opened.")
    }
    if quitOnceIdleReason != nil, registry.sessions.isEmpty {
      throw HelperError(
        .permissionRequired,
        "Opensteer Computer Use is restarting to finish Screen Recording setup.")
    }
    let lease: LockedUseLease?
    if let lockedUse {
      do {
        lease = try await lockedUse.prepareIfLocked(
          runID: params.runId, sessionID: params.sessionId,
          negotiated: params.allowLockedUse && params.cleanupVersion == 1
            && connection.negotiatedLockedUseVersion == LockedUseRuntime.version,
          gate: pending.preparationGate)
      } catch let error as LockedUseRuntimeError {
        refreshLockedUse()
        throw HelperError(.unsupported, error.userMessage)
      } catch let error as LockedUseError {
        refreshLockedUse()
        if error == .relockFailed {
          pending.finish(.relockFailed)
          let expectedConsole = await lockedUse.cleanupConsole(sessionID: params.sessionId)
          guard let expectedConsole else {
            throw HelperError(
              .failed, "Locked Use cleanup lost its original console identity.")
          }
          retainFailedLockedUseCleanup(
            sessionID: params.sessionId, connectionID: connection.id, lease: nil,
            expectedConsole: expectedConsole)
          throw Self.relockUnconfirmed
        }
        let message: String
        switch error {
        case .suppressed(.physicalInput):
          message = "Locked Use paused after local input. Unlock the Mac once to re-enable it."
        case .suppressed, .attemptLimitReached:
          message = "Unlock the Mac once before starting another Locked Use attempt."
        case .busy:
          message = LockedUseRuntimeError.busy.userMessage
        default:
          message = LockedUseRuntimeError.authorizationFailed.userMessage
        }
        throw HelperError(.unsupported, message)
      } catch is CancellationError {
        throw HelperError(.noSession, "That connection closed before the session opened.")
      }
    } else {
      try Self.requireUnlocked(locked: !ownerInputAccess().unlocked)
      lease = nil
    }
    guard pendingSessionOpens[params.sessionId] === pending, !pending.cancelled,
      !closedConnectionIDs.contains(connection.id), connections[connection.id] === connection
    else {
      if let lease {
        let cleanup = beginLockedUseCleanup(
          sessionID: params.sessionId, connectionID: connection.id, lease: lease)
        if await cleanup.wait() == .relockFailed {
          pending.finish(.relockFailed)
          throw Self.relockUnconfirmed
        }
      }
      throw HelperError(.noSession, "That connection closed before the session opened.")
    }
    let opened = HelperSession(
      sessionId: params.sessionId, connectionID: connection.id, runId: params.runId,
      lockedUseLease: lease)
    securedLockedUseSessions[params.sessionId] = nil
    registry.insert(opened)
    idleSince = nil
    updateOverlay()
    Log.session.notice("Opened a session.")
    return Wire.SessionOpenResult(
      lockedUse: params.cleanupVersion == 1 && lease != nil ? true : nil,
      lockedUseConsole: params.cleanupVersion == 1 ? lease?.console : nil,
      sessionId: opened.sessionId)
  }

  func isMonitoring(_ pid: pid_t) -> Bool { monitor.isWatching(pid) }

  /// How the last sessions that went away were shown as ending.
  private(set) var lastOverlayEnding: OverlayModel.Ending?

  /// The person reached `app` again through Opensteer: only that app's
  /// connection notice goes.
  private func restoreConnection(_ app: AppIdentity?) {
    guard let app else { return }
    overlay?.connectionRestored(app: app.bundleId.lowercased())
  }

  /// The agents' sessions only: the person's own viewing and typing through
  /// Opensteer draws nothing on this Mac.
  private func updateOverlay(ending: OverlayModel.Ending = .ended) {
    lastOverlayEnding = ending
    overlay?.update(sessions: registry.sessions.values, owners: registry.owners, ending: ending)
  }

  private func beginLockedUseCleanup(
    sessionID: String, connectionID: Int, lease: LockedUseLease
  ) -> LockedSessionCleanup {
    if let current = lockedSessionCleanups[sessionID] { return current }
    let cleanup = LockedSessionCleanup(
      sessionID: sessionID, connectionID: connectionID, lease: lease,
      expectedConsole: lease.console)
    lockedSessionCleanups[sessionID] = cleanup
    guard let lockedUse else {
      cleanup.relockFailed()
      return cleanup
    }
    Task { [weak self, lockedUse, cleanup] in
      do {
        try await lockedUse.end(sessionID: sessionID, lease: lease)
        guard await lockedUse.cleanupConfirmed(sessionID: sessionID) else {
          cleanup.relockFailed()
          return
        }
        cleanup.secured()
        self?.securedLockedUseSessions[sessionID] = SecuredLockedUseSession(
          console: lease.console, securedAt: Date())
        if self?.lockedSessionCleanups[sessionID] === cleanup {
          self?.lockedSessionCleanups[sessionID] = nil
        }
        self?.restartIfGrantPending()
        if self?.exitRequested == true { self?.exitIfUnused() }
      } catch {
        cleanup.relockFailed()
      }
    }
    return cleanup
  }

  private func retainFailedLockedUseCleanup(
    sessionID: String, connectionID: Int, lease: LockedUseLease?,
    expectedConsole: LockedUseConsoleSession
  ) {
    let cleanup =
      lockedSessionCleanups[sessionID]
      ?? LockedSessionCleanup(
        sessionID: sessionID, connectionID: connectionID, lease: lease,
        expectedConsole: expectedConsole)
    lockedSessionCleanups[sessionID] = cleanup
    cleanup.relockFailed()
  }

  private func closeAllSessions(reason: SessionStoppedReason?) {
    if reason == .user {
      for sessionID in pendingSessionOpens.keys { stoppedSessions[sessionID] = Date() }
    }
    for pending in pendingSessionOpens.values { pending.cancel() }
    for id in Array(registry.sessions.keys) {
      closeSession(id, reason: reason, overlayEnding: nil)
    }
    updateOverlay()
  }

  /// `overlayEnding` is nil while several sessions close at once; the caller
  /// then updates the overlay once, for every session that ended together.
  @discardableResult private func closeSession(
    _ id: String, reason: SessionStoppedReason?, overlayEnding: OverlayModel.Ending? = .ended
  ) -> LockedSessionCleanup? {
    guard let closing = registry.remove(id, reason: reason == .user ? .stoppedByUser : .closed)
    else { return lockedSessionCleanups[id] }
    captureTargets.remove(id)
    for app in closing.apps.values { app.focus.stop() }
    for processIdentifier in closing.processIdentifiers.values {
      monitor.forget(processIdentifier: processIdentifier)
    }
    if let overlayEnding { updateOverlay(ending: overlayEnding) }
    if let reason {
      // Only the person's Stop earns `stopped-by-user` on later calls. A
      // session that ended because its app quit is simply gone: a call that
      // was already on its way gets `no-session`, not a claim the person
      // stopped the task.
      if reason == .user { stoppedSessions[closing.sessionId] = Date() }
      connections[closing.connectionID]?.send(
        event: EventEnvelope(
          event: HelperEvent.sessionStopped,
          params: SessionStoppedParams(
            reason: reason, sessionId: closing.sessionId,
            cleanupPending: closing.lockedUseLease != nil,
            lockedUseConsole: closing.lockedUseLease?.console)
        )
      )
    }
    idleSince = connections.isEmpty ? Date() : nil
    let cleanup = closing.lockedUseLease.map {
      beginLockedUseCleanup(
        sessionID: closing.sessionId, connectionID: closing.connectionID, lease: $0)
    }
    Log.session.notice("Closed the session.")
    if quitOnceIdleReason != nil {
      // Scheduled rather than immediate so the answer to whatever closed the
      // session goes out before the process does.
      DispatchQueue.main.async { [weak self] in self?.restartIfGrantPending() }
    }
    return cleanup
  }

  private func closeRequestedSession(
    _ params: Wire.SessionParams, connection: IPCConnection
  ) async throws {
    let sessionId = params.sessionId
    let expectedRecoveryConsole: LockedUseConsoleSession?
    if params.requireSecureRelock == true {
      guard params.cleanupVersion == 1, let expected = params.lockedUseConsole else {
        throw HelperError(
          .failed, "Secure Locked Use cleanup requires the original console identity.")
      }
      expectedRecoveryConsole = expected
    } else {
      guard params.lockedUseConsole == nil else {
        throw HelperError(
          .failed, "A Locked Use console identity is valid only for secure cleanup.")
      }
      expectedRecoveryConsole = nil
    }
    if let pending = pendingSessionOpens[sessionId] {
      guard pending.connectionID == connection.id else {
        throw HelperError(.noSession, "That session belongs to another connection.")
      }
      if await pending.cancelAndWait() == .relockFailed {
        throw HelperError(
          .failed, "The Mac kept its Locked Use cover because secure relock could not be confirmed."
        )
      }
      try await confirmRecoveryIfRequired(
        sessionID: sessionId, expectedConsole: expectedRecoveryConsole)
      return
    }
    if let cleanup = lockedSessionCleanups[sessionId] {
      if let expectedRecoveryConsole, cleanup.expectedConsole != expectedRecoveryConsole {
        throw Self.relockUnconfirmed
      }
      if await cleanup.wait() == .relockFailed { throw Self.relockUnconfirmed }
      try await confirmRecoveryIfRequired(
        sessionID: sessionId, expectedConsole: expectedRecoveryConsole)
      return
    }
    guard let current = registry.sessions[sessionId] else {
      // Close is idempotent. In particular, the person's Stop intentionally
      // leaves a one-hour refusal for later *use*, but once any pending open
      // and retained relock above have settled there is no native session left
      // for close to reconcile.
      try await confirmRecoveryIfRequired(
        sessionID: sessionId, expectedConsole: expectedRecoveryConsole)
      return
    }
    guard current.connectionID == connection.id else {
      throw HelperError(.noSession, "That session belongs to another connection.")
    }
    if let cleanup = closeSession(sessionId, reason: nil) {
      if let expectedRecoveryConsole, cleanup.expectedConsole != expectedRecoveryConsole {
        throw Self.relockUnconfirmed
      }
      if await cleanup.wait() == .relockFailed { throw Self.relockUnconfirmed }
    }
    try await confirmRecoveryIfRequired(
      sessionID: sessionId, expectedConsole: expectedRecoveryConsole)
  }

  private func confirmRecoveryIfRequired(
    sessionID: String, expectedConsole: LockedUseConsoleSession?
  ) async throws {
    guard let expectedConsole else { return }
    if securedLockedUseSessions[sessionID]?.console == expectedConsole { return }
    guard let lockedUse,
      await lockedUse.secureAfterServiceLoss(
        sessionID: sessionID, expectedConsole: expectedConsole)
    else { throw Self.relockUnconfirmed }
    securedLockedUseSessions[sessionID] = SecuredLockedUseSession(
      console: expectedConsole, securedAt: Date())
  }

  /// The person pressed `Stop` on the chip of the app `key`: every agent
  /// session holding that app ends, with the person's reason, and so do that
  /// session's holds on any other app. Sessions holding only other apps keep
  /// working. The person's own input through Opensteer is still released
  /// everywhere on this Mac, as every `Stop` here always has: someone at the
  /// Mac pressing it is never left with remote input still going.
  func stopFromOverlay(app key: String) {
    Log.session.notice("The person pressed Stop.")
    for attachment in ownerAttachments.values {
      if let id = attachment.source.viewId, let generation = attachment.source.generation {
        try? ownerViews.close(id, generation: generation, connectionID: attachment.connection.id)
      }
    }
    releaseAllOwnerInput(reason: "stopped")
    let holding = registry.sessions.values.filter { registry.owners[key] == $0.sessionId }
    for session in holding {
      closeSession(session.sessionId, reason: .user, overlayEnding: nil)
    }
    updateOverlay()
  }

  nonisolated static func requireUnlocked(
    locked: Bool =
      (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool
      == true
  ) throws {
    if locked {
      throw HelperError(.unsupported, "The Mac is locked; ask the person to unlock it.")
    }
  }

  // MARK: - The app a call targets

  static let readOnly = HelperError(.unsupported, "This app is approved as Can see only.")

  /// The app one observe or act targets, in this session.
  ///
  /// The call carries the identity and access the Host resolved. The deny list
  /// and the access are enforced on every call; the identity is resolved and
  /// verified against the installed bundle the first time the session uses
  /// the app, and again whenever the Host sends a different identity for it.
  /// The live process is verified by every observe and every action.
  func appState(
    _ session: HelperSession,
    _ requested: SessionApp,
    needsControl: Bool,
    check: @Sendable () throws -> Void = {}
  ) async throws -> AppSessionState {
    try check()
    let key = requested.identity.bundleId.lowercased()
    let verdict = AppPolicy.verdict(for: requested.identity.bundleId)
    guard verdict.allowed else { throw HelperError(.appNotAllowed, verdict.reason) }
    if needsControl, requested.access != .readWrite { throw Self.readOnly }
    try registry.requireAvailable(key, for: session)

    if let cached = session.app(key), AppCatalog.sameIdentity(cached.identity, requested.identity) {
      try registry.claim(cached, for: session)
      updateOverlay()
      return cached
    }

    guard session.app(key) != nil || session.apps.count < Self.maxSessionApps else {
      throw HelperError(
        .unsupported, "A session can use at most \(Self.maxSessionApps) apps on one Mac.")
    }
    let record = try await catalog.verifiedRecord(for: requested.identity)
    // The session may have been stopped or closed while the bundle was read.
    try session.cancellation.check()
    try check()
    guard registry.sessions[session.sessionId] === session else {
      throw HelperError(.noSession, "That session is no longer open on this Mac.")
    }
    let state = AppSessionState(
      identity: record.identity, path: record.path,
      mutations: mutations(for: key))
    if let replaced = session.app(key) {
      if let processIdentifier = session.processIdentifiers[key] {
        monitor.forget(processIdentifier: processIdentifier)
      }
      session.remove(replaced)
    }
    try registry.claim(state, for: session)
    session.add(state)
    updateOverlay()
    return state
  }

  // MARK: - Observe and act

  @WorkActor
  private static func queryTabWindow(id: String, app: AppIdentity) throws
    -> Wire.WindowResolveResult
  {
    let live = try WindowIdentities.resolve(id)
    let state = try live.read()
    return Wire.WindowResolveResult(
      windowId: id, app: app,
      title: ActionDescription.clip(
        AXValueReader.copyString(live.element, kAXTitleAttribute) ?? "", to: 1024),
      unavailableReason: state.minimized ? "minimized" : nil)
  }

  @WorkActor
  private static func resolveTabWindow(
    record: AppBundleRecord, budget: WorkBudget, check: @Sendable () throws -> Void
  ) async throws -> Wire.WindowResolveResult {
    let state = AppSessionState(identity: record.identity, path: record.path)
    let monitor = WindowMonitor()
    defer { monitor.stop() }
    _ = try await SessionWindows.windows(
      app: state, monitor: monitor, budget: budget, check: check)
    let window = try SessionWindows.bind(
      app: state, window: nil, monitor: monitor, check: check)
    try check()
    return Wire.WindowResolveResult(
      windowId: window.windowId, app: record.identity,
      title: window.title, unavailableReason: window.minimized ? "minimized" : nil)
  }

  private func ownerView(
    method: String, params: Wire.ViewParams, connection: IPCConnection, budget: WorkBudget
  ) async throws -> any Encodable {
    func state(_ view: OwnerViewRegistry.View, closed: Bool = false) -> Wire.ViewStateResult {
      Wire.ViewStateResult(
        viewId: view.id, generation: view.generation, state: closed ? "closed" : "ready",
        captureTargetId: closed ? nil : view.captureTargetId,
        window: closed ? nil : view.windowSummary)
    }
    func opened(_ view: OwnerViewRegistry.View) -> any Encodable {
      guard let target = view.target else {
        return Wire.ViewUnavailableResult(
          viewId: view.id, generation: view.generation, kind: "unavailable",
          reason: view.unavailableReason)
      }
      if method == "view.open", target.process.isCurrent,
        view.window?.unavailableReason != "window-closed"
      {
        restoreConnection(target.app)
      }
      return state(view)
    }
    if method == "view.close" {
      try ownerViews.close(
        params.viewId, generation: params.generation, connectionID: connection.id)
      releaseOwnerFocusForView(
        connectionID: connection.id, viewId: params.viewId, generation: params.generation,
        reason: "view-closed")
      return Wire.ViewStateResult(
        viewId: params.viewId, generation: params.generation, state: "closed", captureTargetId: nil)
    }
    if method == "view.renew" {
      return opened(
        try ownerViews.renew(
          params.viewId, generation: params.generation, leaseDurationMs: params.leaseDurationMs,
          connectionID: connection.id))
    }
    if method == "view.open" {
      guard let target = params.target, target.kind == "app" else {
        throw HelperError(.unsupported, "This Mac views approved apps only.")
      }
      let verdict = AppPolicy.verdict(for: target.app.bundleId)
      guard verdict.allowed else { throw HelperError(.appNotAllowed, verdict.reason) }
      let view = try ownerViews.open(
        id: params.viewId, generation: params.generation, leaseDurationMs: params.leaseDurationMs,
        app: target.app,
        connectionID: connection.id, windowID: target.windowId)
      if view.prepared { return opened(view) }
      view.prepared = true
      let record = try await catalog.verifiedRecord(for: target.app)
      try Self.requireOwnerAccess(lockedUse?.accessFence)
      guard
        (try? ownerViews.require(view.id, generation: view.generation, connectionID: connection.id))
          === view,
        !budget.requestExpiredNow
      else { throw HelperError(.noSession, "That owner view ended while opening.") }
      let cancellation = view.cancellation
      do {
        let (binding, summary) = try await openOwnerWindow(
          record, target.windowId, cancellation, budget)
        view.window = binding
        view.target = binding.target
        view.windowSummary = summary
      } catch let error as OwnerViewWindow.Failure {
        view.unavailableReason = error.reason
      } catch let error as HelperError {
        if error.code == .appNotAllowed { throw error }
        view.unavailableReason =
          error.code == .permissionRequired
          ? "permission-required"
          : error.code == .appNotRunning || error.code == .appNotFound
            ? "window-closed" : "window-unreadable"
      }
      try Self.requireOwnerAccess(lockedUse?.accessFence)
      guard
        (try? ownerViews.require(view.id, generation: view.generation, connectionID: connection.id))
          === view,
        !closedConnectionIDs.contains(connection.id)
      else { throw HelperError(.noSession, "That owner view ended while opening.") }
      if let binding = view.window { _ = video.register(binding) }
      return opened(view)
    }
    let view = try ownerViews.require(
      params.viewId, generation: params.generation, connectionID: connection.id)
    if method == "view.activate" {
      guard let app = params.app, AppCatalog.sameIdentity(app, view.app), let target = view.target,
        target.process.isCurrent
      else { throw HelperError(.noSession, "That exact app is no longer available.") }
      let record = try await catalog.verifiedRecord(for: app)
      try Self.requireOwnerAccess(lockedUse?.accessFence)
      guard
        (try? ownerViews.require(view.id, generation: view.generation, connectionID: connection.id))
          === view,
        let running = NSRunningApplication(processIdentifier: target.process.processIdentifier),
        AppCatalog.runningApplication(running, matches: view.app, bundlePath: record.path),
        !budget.requestExpiredNow
      else { throw HelperError(.appNotAllowed, "The approved app changed.") }
      let activated: Bool
      if let accessFence = lockedUse?.accessFence {
        guard let result = accessFence.performOwnerOperation({ running.activate(options: []) })
        else {
          throw HelperError(
            .unsupported, "That owner interface is unavailable while a Run is using Locked Use.")
        }
        activated = result
      } else {
        activated = running.activate(options: [])
      }
      guard activated else {
        throw HelperError(.failed, "The app could not be brought forward.")
      }
      return state(view)
    }
    throw HelperError(.unsupported, "That owner-view operation is not supported.")
  }

  private func observe(
    params: Wire.ObserveParams,
    connection: IPCConnection,
    budget: WorkBudget
  ) async throws -> Observation {
    let includeScreenshot = try Wire.screenshotDecision(
      params.includeScreenshot)
    let opened = try await session(params.sessionId, connection: connection)
    let accessFence = lockedUse?.accessFence
    let sessionID = opened.sessionId
    let lease = opened.lockedUseLease
    let cancellation = opened.cancellation
    let requireSessionAccess: @Sendable () throws -> Void = {
      try cancellation.check()
      try Self.requireSessionAccess(accessFence, sessionID: sessionID, lease: lease)
    }
    try requireSessionAccess()
    let state = try await appState(
      opened, params.app, needsControl: false, check: requireSessionAccess)
    overlay?.workStarted(on: state)
    defer { overlay?.workEnded(on: state) }
    let key = state.key
    let overlay = overlay
    let observation = try await AppObserver.observe(
      app: state, window: params.window, monitor: monitor, budget: budget,
      includeScreenshot: includeScreenshot, cancellation: cancellation,
      check: requireSessionAccess,
      verified: { window in await overlay?.bind(app: key, window: window) })
    try await commit(observation, of: state, in: opened, connectionID: connection.id)
    return observation
  }

  private func act(
    params: Wire.ActParams,
    connection: IPCConnection,
    budget: WorkBudget
  ) async throws -> Wire.ActResult {
    let session = try await session(params.sessionId, connection: connection)
    try session.cancellation.check()
    try budget.check()
    let savedBatch: PreparedLoginBatch?
    if params.actions.contains(where: {
      if case .savedText = $0 { return true }
      return false
    }) {
      guard !connection.closedFlag, let receiver = connection.loginReceiver else {
        throw HelperError(.unsupported, "Update Opensteer to type saved login text on this Mac.")
      }
      savedBatch = try receiver.prepare(
        actions: params.actions, context: params.loginContext,
        sessionId: session.sessionId, runId: session.runId)
    } else {
      savedBatch = nil
    }
    let accessFence = lockedUse?.accessFence
    let sessionID = session.sessionId
    let lease = session.lockedUseLease
    let requireSessionAccess: @Sendable () throws -> Void = {
      try Self.requireSessionAccess(accessFence, sessionID: sessionID, lease: lease)
    }
    try requireSessionAccess()
    let state = try await appState(
      session, params.app, needsControl: true, check: requireSessionAccess)
    overlay?.workStarted(on: state)
    defer { overlay?.workEnded(on: state) }
    // The stop signal is taken from the session as it stands now; it outlives
    // the session object, so a close part way through still reaches the batch.
    let cancellation = session.cancellation
    let run = try await ActionRunner.run(
      actions: params.actions,
      app: state,
      window: params.window, snapshot: params.snapshot,
      cancellation: cancellation,
      monitor: monitor,
      overlay: overlay,
      budget: budget,
      accessibility: .live,
      savedBatch: savedBatch,
      requireUnlocked: requireSessionAccess
    )

    return await Self.finishAct(run, cancellation: cancellation) {
      try await self.publishCurrent(of: state, in: session, connectionID: connection.id)
    }
  }

  static func finishAct(
    _ run: ActionRunner.RunResult, cancellation: SessionCancellation,
    publish: () async throws -> Void
  ) async -> Wire.ActResult {
    var publicationFailure: HelperError?
    do { if cancellation.reason == nil { try await publish() } } catch let error as HelperError {
      publicationFailure = error
    } catch {
      publicationFailure = HelperError(
        .failed, "The input completed but its view could not be updated.")
    }
    let reason = cancellation.reason
    let failure =
      reason == .stoppedByUser
      ? reason?.error : (run.error ?? reason?.error ?? publicationFailure)
    return Wire.ActResult(
      performed: run.performed,
      error: failure.map(Wire.ActResult.Failure.init))
  }

  private func publishCurrent(
    of state: AppSessionState, in session: HelperSession, connectionID: Int
  ) async throws {
    try Self.requireSessionAccess(
      lockedUse?.accessFence, sessionID: session.sessionId, lease: session.lockedUseLease)
    guard let target = await state.currentCaptureTarget() else {
      try Self.validateObservationCommit(
        current: registry.sessions[session.sessionId], expected: session, app: state,
        connectionID: connectionID)
      captureTargets.remove(session.sessionId, appKey: state.key)
      return
    }
    try Self.validateObservationCommit(
      current: registry.sessions[session.sessionId], expected: session, app: state,
      connectionID: connectionID)
    let binding = await prepareVideoBinding(for: target)
    try Self.validateObservationCommit(
      current: registry.sessions[session.sessionId], expected: session, app: state,
      connectionID: connectionID)
    try Self.requireSessionAccess(
      lockedUse?.accessFence, sessionID: session.sessionId, lease: session.lockedUseLease)
    session.processIdentifiers[state.key] = target.process.processIdentifier
    publishCaptureTarget(target, binding: binding, sessionId: session.sessionId)
    overlay?.bound(state, windowID: target.windowID)
  }

  private func prepareVideoBinding(
    for target: CaptureTarget
  ) async -> OwnerViewWindow.Binding? {
    guard video.binding(for: target) == nil else { return nil }
    return try? await OwnerViewWindow.bind(target)
  }

  func publishCaptureTarget(
    _ target: CaptureTarget, binding: OwnerViewWindow.Binding?, sessionId: String
  ) {
    if let binding { _ = video.register(binding) }
    captureTargets.publish(target, for: sessionId)
  }

  /// The main actor's half of committing an observation: the session that
  /// asked must still be the one holding the app.
  private func commit(
    _ observation: Observation,
    of state: AppSessionState,
    in session: HelperSession,
    connectionID: Int
  ) async throws {
    let processIdentifier = await state.processIdentifier
    let windowID = await state.latestWindowID
    let target = await state.committedCaptureTarget(for: observation)
    try Self.requireSessionAccess(
      lockedUse?.accessFence, sessionID: session.sessionId, lease: session.lockedUseLease)
    try Self.validateObservationCommit(
      current: registry.sessions[session.sessionId],
      expected: session,
      app: state,
      connectionID: connectionID
    )
    if let processIdentifier { session.processIdentifiers[state.key] = processIdentifier }
    if let target {
      let binding = await prepareVideoBinding(for: target)
      try Self.requireSessionAccess(
        lockedUse?.accessFence, sessionID: session.sessionId, lease: session.lockedUseLease)
      try Self.validateObservationCommit(
        current: registry.sessions[session.sessionId], expected: session, app: state,
        connectionID: connectionID)
      publishCaptureTarget(target, binding: binding, sessionId: session.sessionId)
    } else {
      // An observation with no verifiable process must supersede the prior window.
      captureTargets.remove(session.sessionId, appKey: state.key)
    }
    overlay?.captured(observation, in: state, keyWindow: windowID)
  }

  /// The commit gate after an asynchronous observation. Object identity is
  /// deliberate: a replacement may reuse the same session id, app and PID.
  static func validateObservationCommit(
    current: HelperSession?,
    expected: HelperSession,
    app: AppSessionState,
    connectionID: Int
  ) throws {
    try expected.cancellation.check()
    guard current === expected,
      expected.connectionID == connectionID,
      expected.app(app.identity.bundleId) === app
    else {
      throw HelperError(.noSession, "That session closed while the app was being observed.")
    }
  }

  private nonisolated static func requireSessionAccess(
    _ accessFence: LockedUseAccessFence?, sessionID: String, lease: LockedUseLease?
  ) throws {
    try requireUnlocked()
    guard accessFence?.permitsSession(sessionID: sessionID, lease: lease) ?? true else {
      throw HelperError(.unsupported, LockedUseRuntimeError.leaseEnded.userMessage)
    }
  }

  private nonisolated static func requireOwnerAccess(_ accessFence: LockedUseAccessFence?) throws {
    guard accessFence?.allowsOwnerAccess ?? true else {
      throw HelperError(
        .unsupported, "That owner interface is unavailable while a Run is using Locked Use.")
    }
  }

  private func resolveVideo(
    _ source: MacVideoSource, connection: IPCConnection, expectedWindowId: String?
  ) throws -> MacVideoResolved {
    if source.kind == "task-session", let sessionId = source.sessionId, let appKey = source.appKey,
      appKey == appKey.lowercased(), let session = registry.sessions[sessionId],
      session.connectionID == connection.id, session.cancellation.reason == nil,
      session.app(appKey) != nil
    {
      let targets = captureTargets
      let cancellation = session.cancellation
      let accessFence = lockedUse?.accessFence
      let lease = session.lockedUseLease
      let target = targets.current(for: sessionId, appKey: appKey)
      if let expectedWindowId, target?.publicWindowId != expectedWindowId {
        throw HelperError(.staleObservation, "That window is no longer current in this session.")
      }
      guard let target, let binding = video.binding(for: target) else {
        throw HelperError(.noSession, "That source has no live exact window binding.")
      }
      return MacVideoResolved(
        binding: binding,
        allowed: {
          guard !connection.closedFlag, cancellation.reason == nil,
            let current = targets.current(for: sessionId, appKey: appKey),
            accessFence?.permitsSession(sessionID: sessionId, lease: lease) ?? true
          else { return false }
          // The binding includes the public window ID checked at resolve time.
          return binding.matches(current)
        })
    }
    if source.kind == "owner-view", let viewId = source.viewId, let generation = source.generation {
      let view = try ownerViews.require(viewId, generation: generation, connectionID: connection.id)
      let target = view.target
      // Minimization protects the picture while the exact owner view stays open.
      // Resolve and start separately require an available window for a new capture.
      guard let binding = target.flatMap({ video.binding(for: $0) }) else {
        let reason = view.window?.unavailableReason ?? "missing-binding"
        let processCurrent = target?.process.isCurrent ?? false
        Log.observe.error(
          "Owner video binding unavailable: view=\(viewId, privacy: .public) generation=\(generation, privacy: .public) reason=\(reason, privacy: .public) processCurrent=\(processCurrent, privacy: .public)"
        )
        view.videoLease.close()
        throw HelperError(.noSession, "That owner window has ended. Open its view again.")
      }
      let lease = view.videoLease
      let accessFence = lockedUse?.accessFence
      return MacVideoResolved(
        binding: binding,
        allowed: {
          !connection.closedFlag && lease.allowed
            && (accessFence?.allowsOwnerAccess ?? true)
        })
    }
    throw HelperError(.noSession, "That source has no live exact window binding.")
  }

  // MARK: - Independent person input

  private func mutations(for key: String) -> AppMutationCoordinator {
    if let fence = appMutations[key] { return fence }
    let fence = AppMutationCoordinator()
    appMutations[key] = fence
    return fence
  }

  private func attachmentKey(streamID: String, source: MacVideoSource) -> String {
    "\(streamID):\(source.viewId ?? ""):l\(source.generation ?? 0)"
  }

  private func focusKey(
    connectionID: Int, streamID: String, source: MacVideoSource, pid: pid_t
  ) -> OwnerFocusKey {
    OwnerFocusKey(
      connectionID: connectionID, streamID: streamID,
      viewId: source.viewId ?? "", generation: source.generation ?? 0, pid: pid)
  }

  private func focusKey(for lease: MacOwnerAttachment) -> OwnerFocusKey {
    focusKey(
      connectionID: lease.connection.id, streamID: lease.streamID, source: lease.source,
      pid: lease.binding.target.process.processIdentifier)
  }

  private func stopOwnerFocus(where predicate: (OwnerFocusKey) -> Bool) {
    let matching = ownerFocusSlots.keys.filter(predicate)
    for key in matching {
      guard let entry = ownerFocusSlots.removeValue(forKey: key) else { continue }
      if let lease = ownerAttachments.values.first(where: { $0.focus === entry.slot }) {
        lease.queue.enqueue { await MainActor.run { entry.slot.stop() } }
      } else {
        entry.slot.stop()
      }
    }
    syncVideoTicker()
  }

  private func releaseOwnerFocusForView(
    connectionID: Int, viewId: String, generation: Int, reason: String
  ) {
    for lease in ownerAttachments.values
    where lease.connection.id == connectionID && lease.source.viewId == viewId
      && lease.source.generation == generation
    {
      releaseOwnerInput(lease, reason: reason, stopFocus: true)
    }
    stopOwnerFocus {
      $0.connectionID == connectionID && $0.viewId == viewId && $0.generation == generation
    }
  }

  func installOwnerAttachment(
    streamID: String, source: MacVideoSource, connection: IPCConnection,
    binding: MacVideoBinding, producer: any MacVideoProducing, path: String,
    verification: (@Sendable () async throws -> String)? = nil
  ) -> MacOwnerAttachment? {
    let id = attachmentKey(streamID: streamID, source: source)
    guard ownerAttachments[id] == nil else { return nil }
    let key = focusKey(
      connectionID: connection.id, streamID: streamID, source: source,
      pid: binding.target.process.processIdentifier)
    let focus = ownerFocusSlots[key]?.slot ?? FocusSlot()
    ownerFocusSlots[key] = OwnerFocusEntry(
      source: source, connection: connection, binding: binding, producer: producer, slot: focus)
    let attachment = MacOwnerAttachment(
      id: id, streamID: streamID, source: source,
      connection: connection, binding: binding, producer: producer,
      mutations: mutations(for: binding.target.app.bundleId.lowercased()),
      focus: focus, path: path, verification: verification)
    ownerAttachments[id] = attachment
    syncVideoTicker()
    return attachment
  }

  private func resetOwnerInput(_ envelope: RequestEnvelope, connection: IPCConnection) async throws
    -> Wire.EmptyResult
  {
    let params = try envelope.decodeParams(MacOwnerInput.ResetParams.self, method: envelope.method)
    let id = attachmentKey(streamID: params.streamId, source: params.source)
    if let attachment = ownerAttachments[id], attachment.connection === connection {
      releaseOwnerInput(attachment, reason: "reset", stopFocus: true)
      await waitForOwnerCleanup(attachment)
    }
    stopOwnerFocus {
      $0.connectionID == connection.id && $0.streamID == params.streamId
        && $0.viewId == (params.source.viewId ?? "")
        && $0.generation == (params.source.generation ?? 0)
    }
    return Wire.EmptyResult()
  }

  private func waitForOwnerCleanup(_ attachment: MacOwnerAttachment) async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      attachment.queue.enqueue { continuation.resume() }
    }
  }

  private func waitForOwnerCleanup(_ attachment: MacOwnerAttachment, budget: WorkBudget) async
    -> Bool
  {
    let remaining = budget.remaining()
    guard remaining > 0 else { return false }
    let wait = QueuedWork()
    return await withCheckedContinuation { continuation in
      let timeout = Task {
        do { try await Task.sleep(for: .seconds(remaining)) } catch { return }
        if wait.expire() { continuation.resume(returning: false) }
      }
      attachment.queue.enqueue {
        guard wait.start() else { return }
        timeout.cancel()
        continuation.resume(returning: true)
      }
    }
  }

  func ownerInput(_ envelope: RequestEnvelope, connection: IPCConnection, budget: WorkBudget)
    async throws -> MacOwnerInput.Result
  {
    let params = try envelope.decodeParams(MacOwnerInput.InputParams.self, method: envelope.method)
    guard connection.negotiatedOwnerInputVersion == 2, params.source.kind == "owner-view"
    else {
      return MacOwnerInput.Result(
        sequence: params.sequence, outcome: "refused", reason: "unavailable")
    }
    let id = attachmentKey(streamID: params.streamId, source: params.source)
    func releaseRefusedSource(stopFocus: Bool = true) async {
      guard let attachment = ownerAttachments[id], attachment.connection === connection else {
        return
      }
      releaseOwnerInput(attachment, reason: "batch-refused", stopFocus: stopFocus)
      await waitForOwnerCleanup(attachment)
    }
    guard params.sequence >= 0, params.sequence <= 9_007_199_254_740_991,
      params.geometry > 0, params.geometry <= 9_007_199_254_740_991
    else {
      await releaseRefusedSource()
      throw HelperError(.failed, "Owner input needs a valid generation and sequence.")
    }
    do {
      try budget.check()
      tickOwnerInput()
      if let previous = ownerAttachments[id], !previous.active.current,
        previous.connection === connection || previous.connection.closedFlag
          || closedConnectionIDs.contains(previous.connection.id)
      {
        // Cleanup still owns the key. A replacement waits for that release, within its own budget.
        guard await waitForOwnerCleanup(previous, budget: budget) else {
          return MacOwnerInput.Result(
            sequence: params.sequence, outcome: "refused", reason: "unavailable")
        }
        try budget.check()
      }
      try Self.requireUnlocked(locked: !ownerInputAccess().unlocked)
      guard (1...64).contains(params.events.count) else {
        throw MacOwnerInput.Refusal("unsupported")
      }
      for event in params.events { try event.validate() }
      let (binding, producer) = try video.ownerInputTarget(
        streamID: params.streamId, source: params.source, connection: connection)
      guard params.geometry == producer.inputMap?.generation else {
        throw MacOwnerInput.Refusal("stale")
      }
      if ownerAttachments[id] == nil {
        let catalog = catalog
        let identity = binding.target.app
        _ = installOwnerAttachment(
          streamID: params.streamId, source: params.source, connection: connection,
          binding: binding, producer: producer,
          path: NSRunningApplication(processIdentifier: binding.target.process.processIdentifier)?
            .bundleURL?.path ?? "",
          verification: { try await catalog.verifiedRecord(for: identity).path })
      }
      guard let lease = ownerAttachments[id], lease.connection === connection, lease.active.current
      else { throw MacOwnerInput.Refusal("unavailable") }
      let bytes = try JSONCoding.encoder.encode(envelope.params).count
      let reservation = try lease.admission.admit(sequence: params.sequence, bytes: bytes)
      let deadline = ProcessInfo.processInfo.systemUptime + budget.remaining()
      let result: MacOwnerInput.Result = await withCheckedContinuation { continuation in
        if lease.mailbox.append(
          .init(params: params, reservation: reservation, deadline: deadline, reply: continuation))
        {
          lease.queue.enqueue { await lease.worker.drain(lease) }
        }
      }
      let expired =
        result.outcome == "dispatched" && ProcessInfo.processInfo.systemUptime >= deadline
      if expired {
        releaseOwnerInput(lease, reason: "timed-out")
        await waitForOwnerCleanup(lease)
      }
      if expired || result.outcome == "unknown" {
        throw HelperError(.outcomeUnknown, "Some of the input may already have reached this app.")
      }
      return result
    } catch let error as HelperError where error.code == .outcomeUnknown {
      throw error
    } catch {
      let reason = (error as? MacOwnerInput.Refusal)?.reason ?? "unavailable"
      let keepFocus = reason == "stale" || reason == "sensitive" || reason == "contended"
      await releaseRefusedSource(stopFocus: !keepFocus)
      return MacOwnerInput.Result(
        sequence: params.sequence,
        outcome: reason == "stale" ? "stale" : "refused", reason: reason)
    }
  }

  private func releaseOwnerInput(
    _ lease: MacOwnerAttachment, reason: String, stopFocus: Bool = true
  ) {
    if stopFocus {
      let key = focusKey(for: lease)
      if ownerFocusSlots[key]?.slot === lease.focus { ownerFocusSlots.removeValue(forKey: key) }
    }
    guard
      lease.active.withLock({ value in
        let old = value
        value = false
        return old
      })
    else {
      if stopFocus {
        lease.queue.enqueue { await MainActor.run { lease.focus.stop() } }
      }
      return
    }
    lease.admission.invalidate()
    lease.queue.enqueue { [self] in
      await lease.mutations.beginPerson()
      await lease.worker.cleanup(lease)
      if stopFocus {
        await MainActor.run { lease.focus.stop() }
      }
      lease.mutations.endPerson()
      await finishOwnerRelease(lease, reason: reason)
    }
  }
  private func finishOwnerRelease(_ lease: MacOwnerAttachment, reason: String) {
    if ownerAttachments[lease.id] === lease { ownerAttachments[lease.id] = nil }
    syncVideoTicker()
    // Held keys and focus are given back before a requested exit goes.
    if exitRequested { exitIfUnused() }
    let counts = lease.counters.current.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }
      .joined(separator: ",")
    Log.session.notice(
      "Owner input released: reason=\(reason, privacy: .public) counters=\(counts, privacy: .public)"
    )
  }
  private func releaseAllOwnerInput(reason: String) {
    for lease in ownerAttachments.values {
      releaseOwnerInput(lease, reason: reason, stopFocus: true)
    }
    stopOwnerFocus { _ in true }
  }
  func expireOwnerInputHold(_ lease: MacOwnerAttachment, now: TimeInterval) -> Bool {
    guard let deadline = lease.heldDeadline.current, now >= deadline else { return false }
    releaseOwnerInput(lease, reason: "timed-out", stopFocus: true)
    return true
  }
  private enum OwnerTargetStatus {
    case live
    case retiring
    case lost
  }

  private func ownerTargetStatus(
    streamID: String, source: MacVideoSource, connection: IPCConnection
  ) -> OwnerTargetStatus {
    do {
      _ = try video.ownerInputTarget(streamID: streamID, source: source, connection: connection)
      return .live
    } catch let refusal as MacOwnerInput.Refusal where refusal.reason == "stale" {
      return .retiring
    } catch {
      return .lost
    }
  }

  func tickOwnerInput(trusted: Bool? = nil, unlocked: Bool? = nil) {
    // A focus slot can outlive its attachment during a stream restart.
    guard !ownerAttachments.isEmpty || !ownerFocusSlots.isEmpty else { return }
    let now = ProcessInfo.processInfo.systemUptime
    let access = ownerInputAccess()
    let trusted = trusted ?? access.trusted
    let unlocked = unlocked ?? access.unlocked
    for lease in ownerAttachments.values where lease.active.current {
      let status = ownerTargetStatus(
        streamID: lease.streamID, source: lease.source, connection: lease.connection)
      let release: (reason: String, stopFocus: Bool)?
      if !unlocked {
        release = ("secure-lock", true)
      } else if !trusted || lease.guardFailed.current || status == .lost
        || !lease.producer.inputVisible || !lease.binding.target.process.isCurrent
        || lease.binding.unavailable != nil
      {
        release = ("stream-lost", true)
      } else if status == .retiring || lease.producer.inputMap?.generation != lease.generation {
        release = ("generation-changed", false)
      } else if expireOwnerInputHold(lease, now: now) {
        continue
      } else {
        release = nil
      }
      if let release {
        releaseOwnerInput(lease, reason: release.reason, stopFocus: release.stopFocus)
      } else if lease.admission.pendingBatches == 0, !lease.burstActive.current,
        !lease.mutations.agentActive,
        lease.contextPending.withLock({ value in
          if value { return false }
          value = true
          return true
        })
      {
        Task {
          await lease.worker.publishUnlessPending(lease, idle: true)
          lease.contextPending.withLock { $0 = false }
        }
      }
    }
    for (key, entry) in ownerFocusSlots {
      if ownerAttachments.values.contains(where: { $0.focus === entry.slot }) { continue }
      let status = ownerTargetStatus(
        streamID: key.streamID, source: entry.source, connection: entry.connection)
      if !unlocked || !trusted || status == .lost || !entry.producer.inputVisible
        || !entry.binding.target.process.isCurrent || entry.binding.unavailable != nil
      {
        ownerFocusSlots.removeValue(forKey: key)
        entry.slot.stop()
      }
    }
  }

  // MARK: - Connections and clocks

  func connectionClosed(
    _ connection: IPCConnection, ending: OverlayModel.Ending = .connectionLost
  ) {
    for lease in ownerAttachments.values where lease.connection === connection {
      releaseOwnerInput(lease, reason: "viewer-gone", stopFocus: true)
    }
    stopOwnerFocus { $0.connectionID == connection.id }
    videoStorage?.disconnected(connection)
    syncVideoTicker()
    closedConnectionIDs.insert(connection.id)
    connections[connection.id] = nil
    if activePointPickConnectionID == connection.id {
      PointPicker.cancelActive(error: HelperError(.unsupported, "Point is no longer available."))
    }
    for pending in pendingSessionOpens.values where pending.connectionID == connection.id {
      pending.cancel()
    }
    ownerViews.remove(connectionID: connection.id)
    for session in Array(registry.sessions.values) where session.connectionID == connection.id {
      closeSession(session.sessionId, reason: nil, overlayEnding: nil)
    }
    updateOverlay(ending: ending)
    if connections.isEmpty, registry.sessions.isEmpty { idleSince = Date() }
  }

  private func tick() {
    refreshPermissions(deferRestart: false)
    refreshLockedUse()
    for expired in ownerViews.prune() {
      releaseOwnerFocusForView(
        connectionID: expired.connectionID, viewId: expired.viewId, generation: expired.generation,
        reason: "view-expired")
    }
    expireIdleSession()
    noticeQuitApps()
    pruneStoppedSessions()

    // A pending restart does not wait for the connections to go away.
    restartIfGrantPending()
    exitIfUnused()

    if registry.sessions.isEmpty, connections.isEmpty, pendingSessionOpens.isEmpty,
      lockedSessionCleanups.isEmpty
    {
      let since = idleSince ?? Date()
      idleSince = since
      if Date().timeIntervalSince(since) >= Self.processIdleTimeout {
        Log.lifecycle.notice("Quitting after fifteen idle minutes.")
        NSApplication.shared.terminate(nil)
      }
    } else {
      idleSince = nil
    }
  }

  private func refreshLockedUse() {
    guard let lockedUse, !lockedUseRefreshInFlight else { return }
    lockedUseRefreshInFlight = true
    let leases = registry.sessions.values.compactMap { session in
      session.lockedUseLease.map { (session.sessionId, $0) }
    }
    let failedCleanups = lockedSessionCleanups.values.filter { $0.outcome == .relockFailed }
    Task { [weak self] in
      await lockedUse.refresh()
      let available = await lockedUse.availability()
      var ended: [(sessionID: String, lease: LockedUseLease)] = []
      for (sessionID, lease) in leases {
        if !(await lockedUse.permits(sessionID: sessionID, lease: lease)) {
          ended.append((sessionID, lease))
        }
      }
      var securedCleanups: [LockedSessionCleanup] = []
      for cleanup in failedCleanups {
        if let lease = cleanup.lease {
          try? await lockedUse.end(sessionID: cleanup.sessionID, lease: lease)
        }
        if await lockedUse.cleanupConfirmed(sessionID: cleanup.sessionID) {
          securedCleanups.append(cleanup)
        }
      }
      let finalAvailable =
        ended.isEmpty && securedCleanups.isEmpty ? available : await lockedUse.availability()
      await MainActor.run {
        guard let self else { return }
        self.lockedUseRefreshInFlight = false
        self.publishLockedUseAvailability(finalAvailable)
        for (sessionID, lease) in ended
        where self.registry.sessions[sessionID]?.lockedUseLease == lease {
          self.closeSession(sessionID, reason: nil)
        }
        for cleanup in securedCleanups
        where self.lockedSessionCleanups[cleanup.sessionID] === cleanup {
          cleanup.secured()
          self.securedLockedUseSessions[cleanup.sessionID] = SecuredLockedUseSession(
            console: cleanup.expectedConsole, securedAt: Date())
          self.lockedSessionCleanups[cleanup.sessionID] = nil
        }
        self.restartIfGrantPending()
        if self.exitRequested { self.exitIfUnused() }
      }
    }
  }

  func publishLockedUseAvailability(_ available: Bool) {
    let changed = lockedUseAvailableState.withLock { current -> Bool in
      guard current != available else { return false }
      current = available
      return true
    }
    guard changed else { return }
    let envelope = EventEnvelope(
      event: "locked-use.availability",
      params: Wire.LockedUseAvailabilityEvent(available: available))
    for connection in connections.values
    where connection.negotiatedLockedUseVersion == LockedUseRuntime.version {
      connection.send(event: envelope)
    }
  }

  func expireIdleSession() {
    for session in Array(registry.sessions.values)
    where Date().timeIntervalSince(session.lastUsedAt) >= Self.sessionIdleTimeout {
      closeSession(session.sessionId, reason: nil)
    }
  }

  /// A session whose one app has quit ends with `app-quit`. The check reads
  /// the running-application list, never a signature or the app itself, so
  /// it costs the main actor nothing.
  func noticeQuitApps() {
    for session in Array(registry.sessions.values) {
      let states = session.orderedApps
      guard states.count == 1, let only = states.first,
        session.processIdentifiers[only.key] != nil
      else { continue }
      guard !appRunning(only.identity.bundleId, only.path)
      else { continue }
      closeSession(session.sessionId, reason: .appQuit)
    }
  }

  private func pruneStoppedSessions() {
    let cutoff = Date().addingTimeInterval(-3_600)
    stoppedSessions = stoppedSessions.filter { $0.value > cutoff }
    securedLockedUseSessions = securedLockedUseSessions.filter { $0.value.securedAt > cutoff }
  }
}
