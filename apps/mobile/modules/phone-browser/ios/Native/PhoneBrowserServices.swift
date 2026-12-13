import IphoneApps
import UIKit
import WebKit

@available(iOS 17, *)
final class PhoneBrowserServices: IphoneBrowserServices, @unchecked Sendable {
  static let shared = PhoneBrowserServices()
  private let lock = NSLock()
  private var record: [String: Any] = [:]
  @MainActor private var installed = false
  var qualification: [String: Any] { lock.lock(); defer { lock.unlock() }; return record }

  @MainActor func install() throws {
    guard !installed else { return }
    let pool = PhoneBrowserPool.shared
    try pool.gate.adopt(IphoneBrowserTransport.shared.connection.currentEpoch)
    try PhoneBrowserNative.setAdmission(self, epoch: pool.gate.current)
    try PhoneBrowserNative.setCaptureSink(self, epoch: pool.gate.current)
    IphoneBrowserTransport.shared.register(self)
    try pool.gate.adopt(IphoneBrowserTransport.shared.connection.currentEpoch)
    installed = true
  }

  func qualified(_ value: [String: Any]) {
    lock.lock(); record = value; lock.unlock()
  }

  @discardableResult func fence(epoch: Int, reason: String) -> Bool {
    try? PhoneBrowserPool.epochGate.adopt(epoch)
    let fullSuspend = BrowserFenceDisposition.requiresFullSuspend(reason: reason)
    PhoneBrowserPool.fenceTracker.record(epoch: epoch, reason: reason, fullSuspend: fullSuspend)
    if Thread.isMainThread {
      MainActor.assumeIsolated { PhoneBrowserPool.shared.flushPendingFence() }
    } else {
      DispatchQueue.main.async {
        MainActor.assumeIsolated { PhoneBrowserPool.shared.flushPendingFence() }
      }
    }
    return fullSuspend
  }

  func detachAgent(epoch: Int, attachmentId: String) {
    let run: @MainActor () -> Void = {
      let pool = PhoneBrowserPool.shared
      pool.flushPendingFence()
      guard pool.gate.current == epoch else { return }
      for tab in pool.tabs.values {
        let operations = Set(tab.agentOwners.compactMap { $0.value == attachmentId ? $0.key : nil })
        pool.cancelAgent(tab, operations: operations)
        for (call, owner) in tab.callOwners where owner == attachmentId {
          tab.callOwners.removeValue(forKey: call)
          tab.callEpochs.removeValue(forKey: call)
          tab.pendingCalls.removeValue(forKey: call)?(BrowserRefusal.outcomeUnknown)
        }
      }
    }
    if Thread.isMainThread {
      MainActor.assumeIsolated(run)
    } else {
      DispatchQueue.main.async { MainActor.assumeIsolated(run) }
    }
  }

  func eraseDeployment(_ deploymentId: String, completion: @escaping (Bool) -> Void) {
    Task { @MainActor in
      do {
        let pool = PhoneBrowserPool.shared
        try pool.stores.prepareErasure(deploymentId)
        let input = BrowserDeploymentInput()
        input.epoch = pool.gate.current; input.deploymentId = deploymentId
        let entries = try await pool.eraseDeployment(input)
        completion(entries.allSatisfy { $0["state"] as? String == "deleted" })
      } catch { completion(false) }
    }
  }
}

@available(iOS 17, *)
@MainActor extension PhoneBrowserServices: PhoneBrowserAdmission {
  func allocation(permit: String, binding: [String: Any]?, sessionId: String?, epoch: Int, guestSurfaceId: String?) throws {
    let authority = try IphoneBrowserTransport.shared.allocationPermit(permit, epoch: epoch)
    if let sessionId, authority.claims["sessionId"] as? String != sessionId { throw BrowserRefusal.forbidden }
    if let guestSurfaceId {
      guard !permit.hasPrefix("action:"),
        authority.claims["creationOrigin"] as? String == "person",
        authority.claims["actor"] as? String == "person",
        authority.claims["access"] as? String == "read-write",
        authority.claims["tabRestoreVersion"] as? Int == 1,
        authority.claims["initialSurfaceId"] as? String == guestSurfaceId else { throw BrowserRefusal.forbidden }
    }
    if let binding {
      guard let identity = authority.claims["identity"] as? [String: Any], identity["kind"] as? String == "profile-local",
        let expected = identity["binding"] as? NSDictionary, expected == binding as NSDictionary else { throw BrowserRefusal.forbidden }
    } else if sessionId != nil {
      guard let identity = authority.claims["identity"] as? [String: Any], identity["kind"] as? String == "fresh" else { throw BrowserRefusal.forbidden }
    }
  }

  func action(channelId: String, attachmentId: String, actorToken: String, sessionId: String, requestId: String, request: [String: Any], epoch: Int) throws {
    try IphoneBrowserTransport.shared.connection.checkAction(epoch: epoch, channelId: channelId,
      sessionId: sessionId, attachmentId: attachmentId, actorToken: actorToken, requestId: requestId, request: request)
  }

  func viewer(channelId: String, sessionId: String, epoch: Int, control: Bool) throws {
    try IphoneBrowserTransport.shared.connection.checkViewer(epoch: epoch, channelId: channelId, sessionId: sessionId, control: control)
  }

  func performViewer<Result>(channelId: String, sessionId: String, epoch: Int, control: Bool, _ body: () throws -> Result) throws -> Result {
    try IphoneBrowserTransport.shared.connection.performAuthorizedViewer(
      epoch: epoch, channelId: channelId, sessionId: sessionId, control: control, body
    )
  }

  func routes(sessionId: String, tabId: String, actorToken: String?) -> [PhoneBrowserEventRoute] {
    IphoneBrowserTransport.shared.connection.eventRoutes(epoch: PhoneBrowserPool.epochGate.current,
      sessionId: sessionId, actorToken: actorToken).map { PhoneBrowserEventRoute(channelId: $0.channelId, actorToken: $0.actorToken) }
  }

}

@available(iOS 17, *)
@MainActor extension PhoneBrowserServices: PhoneBrowserCaptureSink {
  func receiveAction(_ frame: PhoneBrowserAgentCapture) async -> Bool {
    let pool = PhoneBrowserPool.shared
    guard pool.gate.current == frame.epoch, pool.foreground, let tab = pool.tabs[frame.tabId],
      tab.documentId == frame.documentId, tab.geometryRevision == frame.geometryRevision,
      let viewport = frame.geometry["nativeViewport"] as? [String: Double] else { return false }
    let channel = frame.channelId, attachment = frame.attachmentId, request = frame.requestId
    do {
      let writer = try IphoneBrowserTransport.shared.resultWriter(epoch: frame.epoch, channelId: channel)
      let size: [String: Any] = ["width": Int(viewport["width"] ?? 0), "height": Int(viewport["height"] ?? 0)]
      var result: [String: Any] = ["type": "page.capture", "format": frame.mimeType == "image/png" ? "png" : "jpeg",
        "viewport": size, "width": frame.width, "height": frame.height]
      if let clip = frame.clip { result["clip"] = clip }
      let epochGate = pool.gate
      let captureGate = tab.captureGate
      let captureVersion = captureGate.current
      return await withCheckedContinuation { continuation in
        writer.writePixelResult(message: ["type": "agent.result", "attachmentId": attachment, "requestId": request,
          "result": result], dataPath: ["result", "data"], pixels: frame.bytes, withValidity: { write in
            (try? epochGate.perform(frame.epoch) {
              try captureGate.perform(captureVersion) { write(); return true }
            }) ?? false
          }) { continuation.resume(returning: $0) }
      }
    } catch { return false }
  }
}
