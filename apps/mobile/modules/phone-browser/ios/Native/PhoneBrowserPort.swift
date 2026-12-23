import ExpoModulesCore
import IphoneApps
import UIKit
import WebKit

public struct PhoneBrowserEventRoute {
  public let channelId: String
  public let actorToken: String
  public init(channelId: String, actorToken: String) { self.channelId = channelId; self.actorToken = actorToken }
}

@MainActor public protocol PhoneBrowserAdmission: AnyObject {
  func allocation(permit: String, binding: [String: Any]?, sessionId: String?, epoch: Int, guestSurfaceId: String?) throws
  func action(channelId: String, attachmentId: String, actorToken: String, sessionId: String, requestId: String, request: [String: Any], epoch: Int) throws
  func viewer(channelId: String, sessionId: String, epoch: Int, control: Bool) throws
  func performViewer<Result>(channelId: String, sessionId: String, epoch: Int, control: Bool, _ body: () throws -> Result) throws -> Result
  func routes(sessionId: String, tabId: String, actorToken: String?) -> [PhoneBrowserEventRoute]
}

@available(iOS 17, *)
@MainActor extension PhoneBrowserNative {
  public static func setAdmission(_ admission: (any PhoneBrowserAdmission)?, epoch: Int) throws {
    let pool = PhoneBrowserPool.shared
    try pool.gate.perform(epoch) { pool.admission = admission }
  }
}

protocol BrowserReference {
  var epoch: Int { get }
  var sessionId: String { get }
  var tabId: String { get }
  var generation: Int { get }
}
extension BrowserTabInput: BrowserReference {}
extension BrowserMountInput: BrowserReference {}
extension BrowserUnmountInput: BrowserReference {}
extension BrowserResizeInput: BrowserReference {}
extension BrowserNavigationInput: BrowserReference {}
extension BrowserDialogInput: BrowserReference {}
extension BrowserUploadInput: BrowserReference {}
extension BrowserCaptureInput: BrowserReference {}
extension BrowserMediaStartInput: BrowserReference {}

struct BrowserWireInput: Record, BrowserReference {
  @Field var epoch: Int = -1
  @Field var sessionId: String = ""
  @Field var tabId: String = ""
  @Field var generation: Int = -1
  @Field var documentId: String = ""
  @Field var geometryRevision: Int = -1
  @Field var channelId: String = ""
  @Field var attachmentId: String = ""
  @Field var actorToken: String = ""
  @Field var requestId: String = ""
  @Field var deadline: Double = 0
  @Field var request: [String: Any] = [:]
  @Field var message: [String: Any] = [:]
}

@available(iOS 17, *)
@MainActor extension PhoneBrowserPool {
  func checked(_ input: any BrowserReference, document: String? = nil, geometry: Int? = nil,
    live: Bool = true) throws -> PhoneBrowserTab {
    flushPendingFence()
    try gate.check(input.epoch)
    let tab = try tab(input.tabId, live: live)
    guard tab.sessionId == input.sessionId, tab.generation == input.generation else { throw BrowserRefusal.targetClosed }
    if let document, document != tab.documentId || document.isEmpty { throw BrowserRefusal.staleDocument }
    if let geometry, geometry != tab.geometryRevision { throw BrowserRefusal.staleGeometry }
    return tab
  }

  func updateHistory(_ tab: PhoneBrowserTab) {
    guard let list = tab.webView?.backForwardList, list.currentItem != nil else {
      if tab.history != nil || tab.historyKey != nil {
        tab.history = nil
        tab.historyKey = nil
        tab.historyVersion += 1
      }
      return
    }
    let current = list.backList.count
    let window = BrowserNavigation.historyWindow(index: current, count: current + 1 + list.forwardList.count)
    var keys: [HistoryEntryKey] = []
    keys.reserveCapacity(window.count)
    for index in window {
      guard let item = list.item(at: index - current) else { continue }
      keys.append(HistoryEntryKey(
        index: index,
        url: String(item.url.absoluteString.prefix(16384)),
        title: String((item.title ?? "").prefix(1024))
      ))
    }
    let nextKey = HistorySnapshotKey(index: current, entries: keys)
    if nextKey == tab.historyKey { return }
    tab.historyKey = nextKey
    tab.historyVersion += 1
    let entries: [[String: Any]] = keys.map {
      ["index": $0.index, "url": $0.url, "title": $0.title]
    }
    tab.history = ["index": current, "entries": entries]
  }

  func broadcastFingerprint(_ tab: PhoneBrowserTab) -> TabBroadcastFingerprint {
    let loading = tab.navigationError == nil && (tab.pendingURL != nil || tab.webView?.isLoading == true)
    let progress = loading ? min(1, max(0, tab.webView?.estimatedProgress ?? 0)) : nil
    let residency = tab.navigationError?["kind"] == "crashed" ? "crashed" : state.tabs[tab.id]?.rawValue ?? "discarded"
    let url = tab.failedURL ?? tab.webView?.url?.absoluteString ?? tab.url?.absoluteString ?? "about:blank"
    let title = tab.webView?.title ?? tab.lastTitle
    return TabBroadcastFingerprint(
      generation: tab.generation,
      documentId: tab.documentId,
      geometryRevision: tab.geometryRevision,
      captureRevision: tab.captureRevision,
      title: title,
      url: url,
      loading: loading,
      navigationError: tab.navigationError,
      pendingURL: tab.pendingURL,
      progress: progress,
      historyVersion: tab.historyVersion,
      residency: residency,
      canGoBack: canGoBack(tab),
      canGoForward: tab.webView?.canGoForward ?? false,
      width: Double(tab.webView?.pageBounds.width ?? 0),
      height: Double(tab.webView?.pageBounds.height ?? 0),
      pageColor: tab.pageColor
    )
  }

  func portMetadata(_ tab: PhoneBrowserTab, includeHistory: Bool = true) -> [String: Any] {
    let loading = tab.navigationError == nil && (tab.pendingURL != nil || tab.webView?.isLoading == true)
    let progress = loading ? min(1, max(0, tab.webView?.estimatedProgress ?? 0)) : nil
    let residency = tab.navigationError?["kind"] == "crashed" ? "crashed" : state.tabs[tab.id]?.rawValue ?? "discarded"
    let url = tab.failedURL ?? tab.webView?.url?.absoluteString ?? tab.url?.absoluteString ?? "about:blank"
    let title = tab.webView?.title ?? tab.lastTitle
    var result: [String: Any] = ["generation": tab.generation, "revision": tab.revision, "documentId": tab.documentId,
      "geometryRevision": tab.geometryRevision, "captureRevision": tab.captureRevision,
      "title": title, "url": url, "loading": loading,
      "navigationFailed": tab.navigationError != nil, "navigationError": tab.navigationError as Any? ?? NSNull(),
      "pendingUrl": tab.pendingURL as Any? ?? NSNull(), "progress": progress as Any? ?? NSNull(),
      "residency": residency,
      "failedUrl": tab.failedURL as Any? ?? NSNull(), "canGoBack": canGoBack(tab),
      "canGoForward": tab.webView?.canGoForward ?? false,
      "width": tab.webView?.pageBounds.width ?? 0, "height": tab.webView?.pageBounds.height ?? 0,
      "pageColor": tab.pageColor as Any? ?? NSNull()]
    if includeHistory || tab.historyVersion != tab.lastEmittedHistoryVersion {
      result["history"] = tab.history as Any? ?? NSNull()
      tab.lastEmittedHistoryVersion = tab.historyVersion
    }
    return result
  }

  func reference(_ tab: PhoneBrowserTab) -> [String: Any] {
    ["epoch": gate.current, "sessionId": tab.sessionId, "tabId": tab.id, "generation": tab.generation]
  }

  func portEvents(_ name: String, _ body: [String: Any]) -> [[String: Any]] {
    if name == "lifecycle" {
      return [["type": "lifecycle", "phase": body["phase"] ?? "background", "seq": body["seq"] ?? 1]]
    }
    if name == "closed" { return [body.merging(["type": "closed"]) { _, next in next }] }
    if name == "agentEvent", let attachment = body["attachmentId"] as? String, let payload = body["event"] as? [String: Any] {
      return [["type": name, "epoch": gate.current, "attachmentId": attachment, "event": payload]]
    }
    if name == "memoryPressure" { return [["type": name, "epoch": gate.current, "level": body["level"] ?? "critical"]] }
    guard let id = body["tabId"] as? String, let tab = tabs[id] else { return [] }
    var event = reference(tab)
    event["type"] = name
    switch name {
    case "tabChanged", "documentChanged", "geometry", "navigationCommitted", "navigationFailed", "popup":
      let alwaysHistory = name == "navigationCommitted" || name == "navigationFailed" || name == "popup"
      event["metadata"] = portMetadata(tab, includeHistory: alwaysHistory)
      if name == "navigationCommitted" || name == "navigationFailed" {
        if tab.navigationError != nil { event["type"] = "navigationFailed" }
        event["navigationId"] = body["navigationId"]
      }
      if name == "popup" {
        event["openerId"] = body["openerId"]
        event["openerTabId"] = body["openerId"]
        event["isPersonOwned"] = body["isPersonOwned"]
        event["consumerToken"] = body["consumerToken"]
      }
    case "dialog":
      event["documentId"] = body["documentId"]
      event["geometryRevision"] = tab.geometryRevision
      if let dialog = body["dialog"] as? [String: Any] {
        event["dialog"] = ["id": dialog["id"]!, "surfaceId": tab.id, "type": dialog["kind"]!,
          "message": String((dialog["message"] as? String ?? "").prefix(10000))]
        event["defaultText"] = (dialog["defaultText"] as? String).map { String($0.prefix(10000)) }
      } else { event["dialog"] = NSNull(); event["dialogId"] = body["dialogId"] }
    case "upload":
      for key in ["chooserId", "accept", "multiple"] { event[key] = body[key] }
      event["documentId"] = body["documentId"]; event["geometryRevision"] = tab.geometryRevision
    case "download":
      for key in ["downloadId", "name", "received", "total"] { event[key] = body[key] }
      let state = body["state"] as? String
      event["state"] = state == "downloading" ? "receiving" : state == "complete" ? "complete" : "failed"
    case "serverMessage":
      event["documentId"] = tab.documentId; event["geometryRevision"] = tab.geometryRevision
      event["channelId"] = body["channelId"]; event["message"] = body["message"]
    case "activity", "editing":
      guard let admission, !tab.documentId.isEmpty else { return [] }
      event["documentId"] = tab.documentId; event["geometryRevision"] = tab.geometryRevision
      return admission.routes(sessionId: tab.sessionId, tabId: tab.id, actorToken: body["actorToken"] as? String).compactMap { route in
        if name == "activity", UUID(uuidString: route.actorToken) == nil { return nil }
        var routed = event
        routed["channelId"] = route.channelId
        if name == "activity" {
          tab.activitySequence += 1
          routed["report"] = ["type": "browser.activity", "actorToken": route.actorToken, "surfaceId": tab.id,
            "seq": tab.activitySequence, "geometryRevision": tab.geometryRevision, "pointer": body["pointer"] ?? NSNull()]
        } else {
          let context = body["context"] as? [String: Any] ?? [:]
          routed["context"] = ["contextId": context["contextId"] ?? UUID().uuidString,
            "field": context["field"] ?? NSNull(), "caret": NSNull()]
        }
        return routed
      }
    default: return []
    }
    return [event]
  }

  /// Everything the person's own pages need. What agents can do here is proven afterwards.
  func start(_ input: BrowserInitializeInput) async throws -> [String: Any] {
    try PhoneBrowserServices.shared.install()
    try? gate.adopt(IphoneBrowserTransport.shared.connection.currentEpoch)
    flushPendingFence()
    guard UIApplication.shared.applicationState == .active || IphoneLifecycleMonitor.shared.current.phase == .active else {
      throw BrowserRefusal.notActionable
    }
    foreground = true
    lifecyclePhase = .active
    capture.refresh()
    _ = try await initialize(input)
    return ["platform": "ios", "runtimeId": runtimeId, "storageInstanceId": stores.storageInstanceId, "epoch": gate.current]
  }

  func qualification(_ input: BrowserInitializeInput) async throws -> [String: Any] {
    try gate.check(input.epoch)
    let result = await qualify(epoch: input.epoch)
    try gate.check(input.epoch)
    PhoneBrowserServices.shared.qualified(result)
    return result
  }

  /// Trusted app entry point. Remote tickets can only name bsn_ sessions and use portCreate.
  func createLocalTab(_ input: BrowserCreateInput) async throws -> [String: Any] {
    flushPendingFence()
    try gate.check(input.epoch)
    guard initialized, input.deploymentId == stores.deploymentId, input.runnerId == stores.runnerId,
      input.sessionId.hasPrefix("local-"), input.storeHandle == nil, input.restoreFrom == nil,
      input.state == "retained" else { throw BrowserRefusal.forbidden }
    let profile = BrowserProfileInput()
    profile.epoch = input.epoch
    profile.binding = input.binding
    // Local opens may reuse a verified store, never provision a new one.
    profile.initialized = input.binding != nil
    if input.binding == nil { profile.guestSessionId = input.sessionId }
    let result = try await stores.ensure(profile, gate: gate)
    input.storeHandle = result["storeHandle"] as? String
    if input.url == "about:blank" { input.url = nil }
    do {
      _ = try await create(input)
      return portMetadata(try tab(input.tabId, live: false))
    } catch {
      if !tabs.values.contains(where: { $0.storeSessionId == input.sessionId }) { stores.endGuest(input.sessionId) }
      throw error
    }
  }

  func portCreate(_ input: BrowserCreateInput) async throws -> [String: Any] {
    flushPendingFence()
    try gate.check(input.epoch)
    guard let admission else { throw BrowserRefusal.forbidden }
    guard ["live", "retained"].contains(input.state) else { throw BrowserRefusal.invalidArgument }
    let existingBinding = input.storeHandle.flatMap { stores.held[$0]?.binding }.map(stores.bindingDictionary)
    try admission.allocation(permit: input.allocationPermit, binding: existingBinding, sessionId: input.sessionId,
      epoch: input.epoch, guestSurfaceId: input.restoreFrom != nil && input.storeHandle == nil ? input.tabId : nil)
    if let restore = input.restoreFrom {
      let retained = try gate.perform(input.epoch) {
        let retained = try tab(input.tabId, live: false)
        guard foreground, let residency = state.tabs[retained.id] else { throw BrowserRefusal.forbidden }
        guard let store = stores.held[retained.storeHandle] else { throw BrowserRefusal.forbidden }
        let isGuest = store.binding == nil
        // Only a verified viewer can borrow a tab in a locally owned store.
        // Leave that store with the original phone session and its other tabs.
        if isGuest {
          guard retained.storeSessionId.hasPrefix("local-"), store.sessionId == retained.storeSessionId,
            input.storeHandle == nil else { throw BrowserRefusal.forbidden }
        }
        try TabAdoptionPolicy.validate(
          epoch: input.epoch,
          allocationEpoch: retained.allocationEpoch,
          residency: residency,
          adoptLive: input.adoptLive,
          currentSessionId: retained.sessionId,
          currentGeneration: retained.generation,
          restoreSessionId: restore.sessionId,
          restoreGeneration: restore.generation,
          tabStoreHandle: retained.storeHandle,
          requestedStoreHandle: input.storeHandle,
          isGuestTab: isGuest, localGuestViewer: isGuest
        )
        // A verified first attachment to a device-owned tab can share the mounted view.
        if residency == .live && !retained.sessionId.hasPrefix("local-") {
          preserveScroll(retained)
          retained.captureGate.advance()
          retained.mountedInteractive = false
          retained.mountedHostId = nil
          cancelAgent(retained)
          cancelDialog(retained)
          cancelChooser(retained)
          cancelComposition(retained)
          if let host = retained.webView?.superview as? PhoneBrowserHostView { host.tabId = nil }
          retained.webView?.removeFromSuperview()
          let evicted = try state.suspend(retained.id)
          for id in evicted { releaseView(id) }
        }
        retained.sessionId = input.sessionId
        retained.allocationEpoch = input.epoch
        nextGeneration += 1
        retained.generation = nextGeneration
        retained.lastEmittedHistoryVersion = -1
        retained.lastBroadcastFingerprint = nil
        return retained
      }
      return portMetadata(retained)
    }
    if input.storeHandle == nil {
      let guest = BrowserProfileInput()
      guest.epoch = input.epoch; guest.guestSessionId = input.sessionId
      let result = try await stores.ensure(guest, gate: gate)
      input.storeHandle = result["storeHandle"] as? String
    }
    if input.url == "about:blank" { input.url = nil }
    try gate.check(input.epoch)
    let binding = input.storeHandle.flatMap { stores.held[$0]?.binding }.map(stores.bindingDictionary)
    try admission.allocation(permit: input.allocationPermit, binding: binding, sessionId: input.sessionId, epoch: input.epoch, guestSurfaceId: nil)
    _ = try await create(input, authorization: {
      try admission.allocation(permit: input.allocationPermit, binding: binding, sessionId: input.sessionId, epoch: input.epoch, guestSurfaceId: nil)
    })
    try gate.check(input.epoch)
    return portMetadata(try tab(input.tabId, live: false))
  }

  func portMount(_ input: BrowserMountInput) async throws -> [String: Any] {
    let tab = try checked(input, live: false)
    _ = try await mount(input)
    _ = try checked(input)
    return portMetadata(tab)
  }

  func portResize(_ input: BrowserResizeInput) async throws -> [String: Any] {
    let tab = try checked(input, document: input.documentId, geometry: input.geometryRevision)
    _ = try await resize(input)
    _ = try checked(input, document: input.documentId)
    return portMetadata(tab)
  }

  func portSuspend(_ input: BrowserTabInput) async throws {
    let tab = try checked(input, live: false)
    guard ["retained", "discarded"].contains(input.state) else { throw BrowserRefusal.invalidArgument }
    if input.state == "discarded" {
      try gate.perform(input.epoch) { try state.discard(tab.id); releaseView(tab.id) }
    } else if state.tabs[tab.id] == .live { _ = try await suspend(input) }
    else if state.tabs[tab.id] != .retained { throw BrowserRefusal.targetSuspended }
  }

  func portResume(_ input: BrowserTabInput) async throws -> [String: Any] {
    let tab = try checked(input, live: false)
    _ = try await resume(input)
    _ = try checked(input)
    return portMetadata(tab)
  }
}
