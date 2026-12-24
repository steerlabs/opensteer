import ExpoModulesCore
import IphoneApps

private func mapPhoneBrowserFailureCode(_ error: PhoneBrowserFailure) -> String {
  switch error {
  case .forbidden: return BrowserRefusal.forbidden.rawValue
  case .unavailable: return BrowserRefusal.notActionable.rawValue
  case .alreadyUsed: return BrowserRefusal.forbidden.rawValue
  case .full: return BrowserRefusal.tooLarge.rawValue
  case .invalidFrame: return BrowserRefusal.invalidArgument.rawValue
  }
}

private func browserAsyncFunction<Input: AnyArgument, Output>(_ name: String,
  _ body: sending @escaping @Sendable (Input) async throws -> sending Output) -> ConcurrentFunctionDefinition<Input, Input, Output> {
  AsyncFunction(name) { [body] (input: Input) async throws -> sending Output in
    do { return try await body(input) }
    catch let error as Exception { throw error }
    catch let error as CodedError {
      throw Exception(name: "PhoneBrowserError", description: error.description, code: error.code)
    } catch let error as PhoneBrowserFailure {
      let code = mapPhoneBrowserFailureCode(error)
      throw Exception(name: "PhoneBrowserError", description: code, code: code)
    } catch {
      let code = BrowserBridgeErrorCode.map(error)
      throw Exception(name: "PhoneBrowserError", description: code, code: code)
    }
  }
}

extension BrowserRefusal: CodedError {
  public var code: String { rawValue }
  public var description: String { rawValue }
}

struct BrowserBarInsets: Record {
  @Field var top: Double = 0
  @Field var left: Double = 0
  @Field var bottom: Double = 0
  @Field var right: Double = 0
}

struct BrowserViewport: Record {
  @Field var width: Double = 390
  @Field var height: Double = 600
}

struct BrowserTabInput: Record {
  @Field var state: String = "retained"
  @Field var epoch: Int = -1
  @Field var tabId: String = ""
  @Field var anchor: BrowserAnchor?
  @Field var sessionId: String = ""
  @Field var generation: Int = -1
}

struct BrowserRestoreRef: Record {
  @Field var sessionId: String = ""
  @Field var generation: Int = -1
}

struct BrowserCreateInput: Record {
  @Field var deploymentId: String = ""
  @Field var runnerId: String = ""
  @Field var binding: BrowserBinding?
  @Field var epoch: Int = -1
  @Field var tabId: String = ""
  @Field var sessionId: String = ""
  @Field var storeHandle: String?
  @Field var allocationPermit: String = ""
  @Field var restoreFrom: BrowserRestoreRef?
  @Field var adoptLive: Bool = false
  @Field var state: String = "live"
  @Field var navigationId: String?
  @Field var viewport: BrowserViewport = BrowserViewport()
  @Field var url: String?
  @Field var generation: Int = -1
}

struct BrowserMountInput: Record {
  @Field var epoch: Int = -1
  @Field var tabId: String = ""
  @Field var hostId: String = ""
  @Field var presentationGeneration: Int = 0
  @Field var interactive: Bool = true
  @Field var sessionId: String = ""
  @Field var generation: Int = -1
}

struct BrowserDialogInput: Record {
  @Field var documentId: String = ""
  @Field var geometryRevision: Int = -1
  @Field var epoch: Int = -1
  @Field var tabId: String = ""
  @Field var dialogId: String = ""
  @Field var accept: Bool = false
  @Field var promptText: String?
  @Field var channelId: String?
  @Field var sessionId: String = ""
  @Field var generation: Int = -1
}

struct BrowserPreviewInput: Record {
  @Field var epoch: Int = -1
  @Field var surfaceId: String = ""
  @Field var maxWidth: Double = 512
  @Field var quality: Double = 60
  @Field var expectedGeneration: Int?
  @Field var expectedDocumentId: String?
  @Field var expectedUrl: String?
}

public final class PhoneBrowserModule: Module {
  private let ownerId = UUID()

  public func definition() -> ModuleDefinition {
    let ownerId = self.ownerId
    Name("PhoneBrowser")
    Events("event")
    OnCreate { [weak self] in
      let setup: @MainActor () -> Void = { [weak self] in
        guard let self else { return }
        if #available(iOS 17, *) {
          IphoneLifecycleMonitor.shared.install()
          let pool = PhoneBrowserPool.shared
          pool.emitOwner = ownerId
          pool.emitOwnerEpoch = max(pool.gate.current, IphoneBrowserTransport.shared.connection.currentEpoch)
          pool.emit = { [weak self] name, body in
            for event in pool.portEvents(name, body) { self?.sendEvent("event", event) }
          }
          for _ in 0..<3 {
            do {
              try PhoneBrowserServices.shared.install()
              break
            } catch BrowserRefusal.staleEpoch {
              continue
            } catch {
              break
            }
          }
        }
      }
      if Thread.isMainThread { MainActor.assumeIsolated(setup) }
      else { DispatchQueue.main.async { MainActor.assumeIsolated(setup) } }
    }
    OnDestroy {
      if #available(iOS 17, *) {
        let cleanup: @MainActor () -> Void = {
          let pool = PhoneBrowserPool.shared
          guard pool.emitOwner == ownerId else {
            // A newer module already took ownership; do not fence the new owner's connection or pool.
            // Reclaim only tabs allocated before ownership handed over.
            for (id, tab) in Array(pool.tabs) where tab.allocationEpoch < pool.emitOwnerEpoch {
              pool.destroy(id)
            }
            return
          }
          let epoch = IphoneBrowserTransport.shared.connection.fence()
          PhoneBrowserServices.shared.fence(epoch: epoch, reason: "module-destroyed")
          pool.flushPendingFence()
          pool.invalidateWork(before: epoch + 1, preservePersonInteractions: false)
          pool.foreground = false
          pool.capture.stop()
          pool.emit = nil
          pool.emitOwner = nil
          for id in Array(pool.tabs.keys) { pool.destroy(id) }
          pool.stores.releaseHeld()
        }
        if Thread.isMainThread { MainActor.assumeIsolated(cleanup) }
        else { DispatchQueue.main.async { MainActor.assumeIsolated(cleanup) } }
      }
    }
    Function("fence") { (_: String) -> Int in
      guard #available(iOS 17, *) else { return 0 }
      let epoch = IphoneBrowserTransport.shared.connection.fence()
      PhoneBrowserServices.shared.fence(epoch: epoch, reason: "manager-fenced")
      return epoch
    }
    Function("currentEpoch") { () -> Int in
      guard #available(iOS 17, *) else { return 0 }
      let epoch = IphoneBrowserTransport.shared.connection.currentEpoch
      try? PhoneBrowserPool.epochGate.adopt(epoch)
      return max(epoch, PhoneBrowserPool.epochGate.current)
    }
    Function("currentLifecycle") { () -> [String: Any]? in
      guard #available(iOS 17, *) else { return nil }
      return IphoneLifecycleMonitor.shared.current.dictionary
    }
    browserAsyncFunction("initialize") { (input: BrowserInitializeInput) async throws -> [String: Any] in
      guard #available(iOS 17, *) else {
        return ["platform": "ios", "runtimeId": "unavailable", "storageInstanceId": "unavailable", "epoch": 0]
      }
      return try await PhoneBrowserPool.shared.start(input)
    }
    browserAsyncFunction("qualify") { (input: BrowserInitializeInput) async throws -> [String: Any] in
      guard #available(iOS 17, *) else {
        return ["platform": "ios", "runtimeId": "unavailable", "storageInstanceId": "unavailable", "epoch": 0, "browser": false,
          "sharedControl": false, "agentActions": false, "cdpBoundary": false, "fileStaging": false]
      }
      return try await PhoneBrowserPool.shared.qualification(input)
    }
    browserAsyncFunction("setForeground") { (input: BrowserForegroundInput) async throws in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      try await MainActor.run {
        let pool = PhoneBrowserPool.shared
        pool.flushPendingFence()
        try pool.gate.perform(input.epoch) {
          // Compatibility no-op during Wave 1: native lifecycle owns foreground state.
          // Never allow a stale JS setForeground(false) to lock an active UIApplication.
          if input.active, UIApplication.shared.applicationState == .active {
            pool.foreground = true
            pool.capture.refresh()
          }
        }
      }
    }
    browserAsyncFunction("ensureProfile") { (input: BrowserProfileInput) async throws -> String in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      return try await Self.ensureProfile(input)
    }
    browserAsyncFunction("listProfiles") { (input: BrowserDeploymentInput) async throws -> [[String: Any]] in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      return try await PhoneBrowserPool.shared.stores.verifiedInventory(
        input.deploymentId,
        epoch: input.epoch,
        gate: PhoneBrowserPool.shared.gate
      )
    }
    browserAsyncFunction("eraseProfile") { (input: BrowserProfileInput) async throws -> String in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      return try await PhoneBrowserPool.shared.eraseProfile(input)["state"] as? String ?? "pending-restart"
    }
    browserAsyncFunction("eraseDeployment") { (input: BrowserDeploymentInput) async throws -> [[String: Any]] in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      _ = try await PhoneBrowserPool.shared.eraseDeployment(input)
      return try await PhoneBrowserPool.shared.stores.verifiedInventory(
        input.deploymentId,
        epoch: input.epoch,
        gate: PhoneBrowserPool.shared.gate
      )
    }
    browserAsyncFunction("createLocalTab") { (input: BrowserCreateInput) async throws -> [String: Any] in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      return try await PhoneBrowserPool.shared.createLocalTab(input)
    }
    browserAsyncFunction("createTab") { (input: BrowserCreateInput) async throws -> [String: Any] in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      return try await PhoneBrowserPool.shared.portCreate(input)
    }
    browserAsyncFunction("destroyTab") { (input: BrowserTabInput) async throws in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      try await MainActor.run {
        let pool = PhoneBrowserPool.shared
        try pool.gate.perform(input.epoch) { _ = try pool.checked(input, live: false); pool.destroy(input.tabId) }
      }
    }
    browserAsyncFunction("suspendTab") { (input: BrowserTabInput) async throws in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      try await PhoneBrowserPool.shared.portSuspend(input)
    }
    browserAsyncFunction("resumeTab") { (input: BrowserTabInput) async throws -> [String: Any] in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      return try await PhoneBrowserPool.shared.portResume(input)
    }
    browserAsyncFunction("mountTab") { (input: BrowserMountInput) async throws -> [String: Any] in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      return try await PhoneBrowserPool.shared.portMount(input)
    }
    browserAsyncFunction("unmountTab") { (input: BrowserUnmountInput) async throws in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      try await MainActor.run {
        let pool = PhoneBrowserPool.shared
        _ = try pool.checked(input)
        try pool.unmount(input)
      }
    }
    browserAsyncFunction("resizeTab") { (input: BrowserResizeInput) async throws -> [String: Any] in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      return try await PhoneBrowserPool.shared.portResize(input)
    }
    browserAsyncFunction("navigate") { (input: BrowserNavigationInput) async throws in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      try await MainActor.run {
        let pool = PhoneBrowserPool.shared
        let tab = try pool.checked(input)
        if input.channelId != nil && input.documentId != tab.documentId { throw BrowserRefusal.staleDocument }
        _ = try pool.navigate(input)
      }
    }
    browserAsyncFunction("respondDialog") { (input: BrowserDialogInput) async throws in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      try await MainActor.run {
        let pool = PhoneBrowserPool.shared
        _ = try pool.checked(input, document: input.documentId, geometry: input.geometryRevision)
        try pool.respondDialog(input)
      }
    }
    browserAsyncFunction("respondUpload") { (input: BrowserUploadInput) async throws -> [[String: Any]] in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      return try await MainActor.run {
        let pool = PhoneBrowserPool.shared
        _ = try pool.checked(input, document: input.documentId, geometry: input.geometryRevision)
        return try pool.respondUpload(input)
      }
    }
    browserAsyncFunction("performAction") { (input: BrowserWireInput) async throws -> [String: Any] in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      return try await PhoneBrowserPool.shared.wireAction(input)
    }
    browserAsyncFunction("applyViewerInput") { (input: BrowserWireInput) async throws in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      try await PhoneBrowserPool.shared.wireViewer(input)
    }
    browserAsyncFunction("startMedia") { (input: BrowserMediaStartInput) async throws in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      try await MainActor.run {
        let pool = PhoneBrowserPool.shared
        try pool.gate.perform(input.epoch) { try pool.media.start(input) }
      }
    }
    browserAsyncFunction("stopMedia") { (input: BrowserMediaStopInput) async throws in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      try await MainActor.run { try PhoneBrowserPool.shared.media.stop(input) }
    }
    browserAsyncFunction("captureOnce") { (input: BrowserCaptureInput) async throws -> String in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      return try await Self.captureOnce(input)
    }
    browserAsyncFunction("capturePreview") { (input: BrowserPreviewInput) async throws -> [String: Any]? in
      guard #available(iOS 17, *) else { return nil }
      switch try await Self.capturePreview(input) {
      case .captured(let base64, let width, let height):
        return [
          "base64": base64,
          "width": width,
          "height": height,
        ]
      case .protected:
        return ["protected": true]
      case .unavailable:
        return nil
      }
    }
    browserAsyncFunction("stageChunk") { (input: BrowserStageInput) async throws -> [String: Any] in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      return try await MainActor.run { try PhoneBrowserPool.shared.files.portStage(input) }
    }
    browserAsyncFunction("finishSessionFiles") { (input: BrowserSessionInput) async throws in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      try await MainActor.run {
        let pool = PhoneBrowserPool.shared
        try pool.gate.perform(input.epoch) {
          for tab in pool.tabs.values where tab.sessionId == input.sessionId { pool.cancelChooser(tab) }
          pool.files.finishSession(input.sessionId)
          if !pool.tabs.values.contains(where: { $0.storeSessionId == input.sessionId }) { pool.stores.endGuest(input.sessionId) }
        }
      }
    }
    browserAsyncFunction("cancelDownload") { (input: BrowserDownloadInput) async throws in
      guard #available(iOS 17, *) else { throw BrowserRefusal.unsupportedOperation }
      try await MainActor.run {
        let pool = PhoneBrowserPool.shared
        try pool.gate.perform(input.epoch) { try pool.files.cancel(input.downloadId, session: input.sessionId) }
      }
    }
    View(PhoneBrowserHostView.self) {
      ViewName("PhoneBrowserHost")
      Events("onReady", "onPageScroll")
      Prop("hostId") { (view: PhoneBrowserHostView, value: String) in view.hostId = value }
      Prop("barInsets") { (view: PhoneBrowserHostView, value: BrowserBarInsets?) in
        view.barInsets = value.map { UIEdgeInsets(top: $0.top, left: $0.left, bottom: $0.bottom, right: $0.right) }
      }
      Prop("pageGestures") { (view: PhoneBrowserHostView, value: Bool?) in view.pageGestures = value ?? false }
      Prop("pageScroll") { (view: PhoneBrowserHostView, value: Bool?) in view.pageScroll = value ?? false }
    }
    View(PhoneBrowserPictureView.self) {
      ViewName("PhoneBrowserPicture")
      Prop("tabId") { (view: PhoneBrowserPictureView, value: String) in view.tabId = value }
    }
    View(PhoneBrowserDownloadView.self) {
      ViewName("PhoneBrowserDownload")
      Prop("downloadId") { (view: PhoneBrowserDownloadView, value: String) in view.downloadId = value }
    }
  }

  @available(iOS 17, *) @MainActor private static func ensureProfile(_ input: BrowserProfileInput) async throws -> String {
    let pool = PhoneBrowserPool.shared
    try pool.gate.check(input.epoch)
    guard let admission = pool.admission, let binding = try input.binding?.value(), input.guestSessionId == nil else { throw BrowserRefusal.forbidden }
    try admission.allocation(permit: input.allocationPermit, binding: pool.stores.bindingDictionary(binding), sessionId: nil, epoch: input.epoch, guestSurfaceId: nil)
    let result = try await pool.stores.ensure(input, gate: pool.gate)
    guard let handle = result["storeHandle"] as? String else { throw BrowserRefusal.outcomeUnknown }
    return handle
  }

  @available(iOS 17, *) @MainActor private static func captureOnce(_ input: BrowserCaptureInput) async throws -> String {
    let pool = PhoneBrowserPool.shared
    _ = try pool.checked(input, document: input.documentId, geometry: input.geometryRevision)
    guard let admission = pool.admission else { throw BrowserRefusal.forbidden }
    try admission.viewer(channelId: input.channelId, sessionId: input.sessionId, epoch: input.epoch, control: false)
    let result = try await pool.capture.once(input)
    guard let artifact = result["artifactId"] as? String else { throw BrowserRefusal.outcomeUnknown }
    return artifact
  }

  @available(iOS 17, *) @MainActor private static func capturePreview(_ input: BrowserPreviewInput) async throws -> PreviewCaptureOutcome {
    try await PhoneBrowserPool.shared.capture.preview(
      tabId: input.surfaceId,
      maxWidth: input.maxWidth,
      quality: input.quality,
      epoch: input.epoch,
      expectedGeneration: input.expectedGeneration,
      expectedDocumentId: input.expectedDocumentId,
      expectedUrl: input.expectedUrl
    )
  }
}
