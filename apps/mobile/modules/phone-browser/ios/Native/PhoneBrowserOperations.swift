import UIKit
import WebKit

@available(iOS 17, *)
@MainActor extension PhoneBrowserPool {
  func initialize(_ input: BrowserInitializeInput) async throws -> [String: Any] {
    try gate.perform(input.epoch) {
      guard tabs.isEmpty || (stores.deploymentId == input.deploymentId && stores.runnerId == input.runnerId) else {
        throw BrowserRefusal.notActionable
      }
      try stores.initialize(deploymentId: input.deploymentId, runnerId: input.runnerId)
    }
    await stores.recoverErasures()
    let profiles = try await stores.verifiedInventory(input.deploymentId, epoch: input.epoch, gate: gate)
    initialized = true
    var capabilities: [String: Any] = ["basicInput": 1]
    if #available(iOS 18.4, *) { capabilities["fileStaging"] = true }
    return ["available": true, "epoch": gate.current, "storageInstanceId": stores.storageInstanceId,
      "capabilities": capabilities, "profiles": profiles]
  }

  func webURL(_ address: String) throws -> URL {
    guard address.utf8.count <= 16384, let url = URL(string: address),
      ["http", "https"].contains(url.scheme?.lowercased()), url.host != nil, url.user == nil, url.password == nil else {
      throw BrowserRefusal.invalidArgument
    }
    return url
  }

  func validateSize(_ width: Double, _ height: Double) throws {
    guard width.isFinite, height.isFinite, width >= 1, height >= 1, width <= 4096, height <= 8192 else {
      throw BrowserRefusal.invalidArgument
    }
  }

  @discardableResult func loadBlank(_ view: WKWebView) -> WKNavigation? {
    view.loadHTMLString("<!doctype html><html><head><meta name=viewport content='width=device-width,initial-scale=1'></head><body></body></html>", baseURL: nil)
  }

  func destroy(_ id: String) {
    guard let tab = tabs[id] else { return }
    media.removed(tab)
    releaseView(id)
    try? state.destroy(id)
    var closed = metadata(tab)
    closed["state"] = "closed"
    emit?("tabChanged", ["tabId": id, "metadata": closed])
    tabs.removeValue(forKey: id)
    if !tabs.values.contains(where: { $0.storeSessionId == tab.storeSessionId }) {
      stores.endGuest(tab.storeSessionId)
    }
    if !tabs.values.contains(where: { $0.sessionId == tab.sessionId }) {
      files.finishSession(tab.sessionId)
    }
    capture.refresh()
  }

  func eraseProfile(_ input: BrowserProfileInput) async throws -> [String: Any] {
    let binding = try gate.perform(input.epoch) {
      guard let binding = try input.binding?.value(), let deletion = input.deletionId.flatMap(UUID.init(uuidString:)),
        binding.deploymentId == stores.deploymentId, binding.runnerId == stores.runnerId else { throw BrowserRefusal.bindingMismatch }
      let handles = Set(stores.handles(binding))
      try stores.tombstone(binding, deletionId: deletion)
      files.eraseStores(handles)
      for tab in Array(tabs.values) where handles.contains(tab.storeHandle) { destroy(tab.id) }
      return binding
    }
    let result = try await stores.erase(binding)
    try gate.check(input.epoch)
    return ["state": result]
  }

  func eraseDeployment(_ input: BrowserDeploymentInput) async throws -> [[String: Any]] {
    var tracker = DeploymentErasureTracker()
    let bindings = try gate.perform(input.epoch) {
      guard input.deploymentId == stores.deploymentId else { throw BrowserRefusal.bindingMismatch }
      let bindings = stores.bindings(input.deploymentId)
      for binding in bindings {
        try tracker.run { try stores.tombstone(binding, deletionId: UUID()) }
      }
      for tab in Array(tabs.values) { destroy(tab.id); tracker.markMutated() }
      files.clearAll()
      stores.releaseHeld()
      return bindings
    }
    var result: [[String: Any]] = []
    for binding in bindings {
      let state = try await tracker.runAsync { try await stores.erase(binding) }
      result.append(["binding": stores.bindingDictionary(binding), "state": state])
    }
    try tracker.runAfterMutation { try gate.check(input.epoch) }
    return result
  }

  func invalidateWork(before epoch: Int, preservePersonInteractions: Bool = false) {
    files.invalidate(before: epoch)
    for tab in tabs.values {
      tab.captureGate.advance()
      tab.clipboardPastes = tab.clipboardPastes.filter { $0.value.epoch >= epoch }
      cancelAgent(tab)
      if let dialog = tab.pendingDialog, dialog.epoch < epoch, !(preservePersonInteractions && dialog.policy.survivesFence) {
        cancelDialog(tab)
      }
      if tab.externalEpoch < epoch, !(preservePersonInteractions && tab.externalPromptPersonOwned) {
        tab.externalPrompt?.dismiss(animated: false); tab.externalPrompt = nil; tab.externalPromptPersonOwned = false
      }
      if tab.stagedSelection != nil {
        cancelChooser(tab)
      } else if let chooser = tab.chooser, chooser.epoch < epoch, !(preservePersonInteractions && chooser.policy.survivesFence) {
        cancelChooser(tab)
      }
      if tab.inputEpoch < epoch { cancelComposition(tab) }
      if tab.contextEpoch < epoch { tab.contextId = nil }
      for id in Array(tab.pendingCalls.keys) where (tab.callEpochs[id] ?? -1) < epoch {
        tab.callEpochs.removeValue(forKey: id)
        tab.callOwners.removeValue(forKey: id)
        tab.pendingCalls.removeValue(forKey: id)?(BrowserRefusal.staleEpoch)
      }
      for id in Array(tab.readyWaiters.keys) where (tab.readyEpochs[id] ?? -1) < epoch {
        tab.readyWaiters.removeValue(forKey: id)?(.failure(BrowserRefusal.staleEpoch))
      }
      for id in Array(tab.loadWaiters.keys) where (tab.readyEpochs[id] ?? -1) < epoch {
        tab.loadWaiters.removeValue(forKey: id)?(.failure(BrowserRefusal.staleEpoch))
      }
    }
    capture.refresh()
  }

  func unmount(_ input: BrowserUnmountInput) throws {
    try gate.perform(input.epoch) {
      let tab = try tab(input.tabId)
      guard tab.presentationGeneration == input.presentationGeneration else { throw BrowserRefusal.notActionable }
      try parkView(tab)
      _ = geometry(tab)
    }
  }

  func resize(_ input: BrowserResizeInput) async throws -> [String: Any] {
    try gate.check(input.epoch)
    try validateSize(input.width, input.height)
    try input.anchor?.validate()
    let tab = try tab(input.tabId)
    let anchor: [String: Any]?
    if let provided = input.anchor { anchor = provided.dictionary }
    else { anchor = try await helper(tab, function: "anchor", epoch: input.epoch) as? [String: Any] }
    try gate.perform(input.epoch) { tab.webView?.frame.size = CGSize(width: input.width, height: input.height) }
    if let anchor { _ = try await helper(tab, function: "restoreAnchor", arguments: ["argument": anchor], epoch: input.epoch) }
    try gate.check(input.epoch)
    return geometry(tab)
  }

  func navigate(_ input: BrowserNavigationInput) throws -> [String: Any] {
    flushPendingFence()
    return try gate.perform(input.epoch) {
      @MainActor func execute() throws -> [String: Any] {
        let tab = try self.tab(input.tabId)
        guard self.foreground, let view = tab.webView else { throw BrowserRefusal.notActionable }
        let now = ProcessInfo.processInfo.systemUptime
        if input.channelId != nil {
          tab.interactionOrigin.recordRemoteInteraction(at: now)
        } else if tab.interactionOrigin.activeRemoteActions == 0 {
          tab.interactionOrigin.recordPersonTouch(at: now)
        }
        self.cancelDialog(tab)
        self.cancelChooser(tab)
        let id = input.navigationId ?? UUID().uuidString
        tab.revival.reset()
        if input.kind == "reload", tab.processGone {
          self.revive(tab, asked: true, id: id, ignoreCache: input.ignoreCache)
          return ["submitted": true, "navigationId": id]
        }
        if input.kind == "back", self.pageBehindError(tab) {
          tab.navigationError = nil
          self.changed(tab)
          return ["submitted": false, "navigationId": id]
        }
        let submitted: WKNavigation?
        let destination: URL?
        switch input.kind {
        case "go":
          guard let address = input.url else { throw BrowserRefusal.invalidArgument }
          destination = address == "about:blank" ? nil : try self.webURL(address)
          submitted = destination.map { view.load(URLRequest(url: $0)) } ?? self.loadBlank(view)
        case "back", "forward", "goToHistory":
          let list = view.backForwardList
          let current = list.backList.count
          let index: Int
          if input.kind == "back" { index = current - 1 }
          else if input.kind == "forward" { index = current + 1 }
          else if let target = input.historyIndex { index = target }
          else { throw BrowserRefusal.invalidArgument }
          guard index >= 0, index <= current + list.forwardList.count, index != current,
            let item = list.item(at: index - current) else { throw BrowserRefusal.notActionable }
          destination = item.url
          submitted = view.go(to: item)
        case "reload":
          if let targetAddress = tab.failedURL ?? (tab.documentId.isEmpty ? tab.url?.absoluteString : nil),
             targetAddress != "about:blank" {
            let target = try self.webURL(targetAddress)
            destination = target
            var request = URLRequest(url: target)
            if input.ignoreCache { request.cachePolicy = .reloadIgnoringLocalCacheData }
            submitted = view.load(request)
          } else {
            destination = view.url
            submitted = input.ignoreCache ? view.reloadFromOrigin() : view.reload()
          }
        case "stop":
          tab.navigations.stop()
          resetProgress(tab)
          tab.recoveryNavigationId = nil
          tab.pendingRecoveryAnchor = nil
          view.stopLoading()
          tab.readiness.failed()
          tab.pendingURL = nil
          self.changed(tab)
          return ["submitted": false, "navigationId": id]
        default: throw BrowserRefusal.invalidArgument
        }
        if let submitted {
          self.submitted(tab, submitted, url: destination, id: id)
          self.changed(tab)
        }
        return ["submitted": submitted != nil, "navigationId": id]
      }
      if let channelId = input.channelId {
        guard let admission else { throw BrowserRefusal.forbidden }
        return try admission.performViewer(channelId: channelId, sessionId: input.sessionId, epoch: input.epoch, control: true) {
          try execute()
        }
      }
      return try execute()
    }
  }

  func navigationFailed(_ view: WKWebView, navigation: WKNavigation?, error: Error) {
    guard let tab = tabs.values.first(where: { $0.webView === view }) else { return }
    guard let navigation else { return }
    guard let id = tab.navigations.current(navigation) else { tab.navigations.finish(navigation); return }
    tab.navigations.finish(navigation)
    resetProgress(tab)
    tab.readiness.failed()
    let failure = error as NSError
    let address = failure.userInfo[NSURLErrorFailingURLStringErrorKey] as? String ??
      (failure.userInfo[NSURLErrorFailingURLErrorKey] as? URL)?.absoluteString ??
      tab.pendingURL ?? view.url?.absoluteString ?? tab.url?.absoluteString ?? "about:blank"
    tab.pendingURL = nil
    tab.navigationError = BrowserNavigation.failure(failure, address: address)
    tab.recoveryNavigationId = nil
    tab.pendingRecoveryAnchor = nil
    let waiters = tab.readyWaiters.values
    tab.readyWaiters.removeAll()
    for waiter in waiters { waiter(.failure(BrowserRefusal.notActionable)) }
    let loading = tab.loadWaiters.values
    tab.loadWaiters.removeAll()
    for waiter in loading { waiter(.failure(BrowserRefusal.notActionable)) }
    if tab.navigationError != nil {
      tab.revision += 1
      tab.lastBroadcastFingerprint = broadcastFingerprint(tab)
      emit?("navigationFailed", ["tabId": tab.id, "navigationId": id])
    }
    changed(tab)
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { navigationFailed(webView, navigation: navigation, error: error) }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { navigationFailed(webView, navigation: navigation, error: error) }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    guard let url = action.request.url else { decisionHandler(.cancel); return }
    let scheme = url.scheme?.lowercased() ?? ""
    if action.navigationType == .formResubmitted {
      // This page came from a form. Loading it again, for a reload, a step through history or a page
      // that was let go, would send the form again and can repeat a purchase, so its address is
      // visited afresh instead, as on Android. WebKit says nothing more of the load refused here:
      // the fresh one takes over its ID and cache policy, and ends the loading state it began.
      decisionHandler(.cancel)
      guard action.targetFrame?.isMainFrame == true,
        let tab = tabs.values.first(where: { $0.webView === webView }) else { return }
      startLoad(tab, view: webView, url: tab.pendingURL.flatMap(URL.init(string:)) ?? url,
        id: tab.pendingURL == nil ? UUID().uuidString : tab.navigatingId,
        cachePolicy: action.request.cachePolicy)
      changed(tab)
      return
    }
    if BrowserNavigation.allowsInPageURL(url) {
      decisionHandler(["http", "https"].contains(scheme) && action.shouldPerformDownload ? .download : .allow)
    } else {
      decisionHandler(.cancel)
      guard foreground, action.navigationType == .linkActivated,
        let tab = tabs.values.first(where: { $0.webView === webView }), state.visible == tab.id,
        ["mailto", "tel", "sms"].contains(scheme) else { return }
      cancelDialog(tab)
      let epoch = gate.current
      let document = tab.documentId
      let alert = UIAlertController(title: "Open another app?", message: String(url.absoluteString.prefix(200)), preferredStyle: .alert)
      alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
      alert.addAction(UIAlertAction(title: "Open", style: .default) { [weak self, weak tab] _ in
        guard let self, let tab else { return }
        if self.lifecyclePhase != .background, tab.documentId == document, self.state.visible == tab.id {
          UIApplication.shared.open(url)
        }
        tab.externalPrompt = nil
      })
      let isPerson = tab.interactionOrigin.isPersonOwned(
        mountedInteractive: tab.mountedInteractive && state.visible == tab.id,
        hasActiveRemoteAttachment: !tab.agentOperations.isEmpty,
        now: ProcessInfo.processInfo.systemUptime
      )
      tab.externalPrompt = alert
      tab.externalEpoch = epoch
      tab.externalPromptPersonOwned = isPerson
      presenter()?.present(alert, animated: true)
    }
  }

  func presenter() -> UIViewController? {
    var result = try? window().rootViewController
    while let presented = result?.presentedViewController { result = presented }
    return result
  }

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    guard foreground, action.targetFrame == nil, BrowserNavigation.allowsPopupURL(action.request.url),
      let opener = tabs.values.first(where: { $0.webView === webView }),
      state.tabs[opener.id] == .live else { return nil }
    let person = opener.interactionOrigin.isPersonOwned(
      mountedInteractive: opener.mountedInteractive && state.visible == opener.id,
      hasActiveRemoteAttachment: !opener.agentOperations.isEmpty, now: ProcessInfo.processInfo.systemUptime)
    return openTab(from: opener, url: action.request.url, person: person) { try self.makeView($0, configuration: configuration) }
  }

  /// A tab opened from a page: by the page itself, or from the menu of one of its links.
  private func openTab(from opener: PhoneBrowserTab, url: URL?, person: Bool,
    view make: (PhoneBrowserTab) throws -> WKWebView) -> WKWebView? {
    let id = "bsf_" + UUID().uuidString.lowercased()
    let tab = PhoneBrowserTab(id: id, sessionId: opener.sessionId, url: url, storeHandle: opener.storeHandle, storeSessionId: opener.storeSessionId)
    nextGeneration += 1
    tab.generation = nextGeneration
    tab.allocationEpoch = gate.current
    do {
      // Build first so a configuration failure cannot evict any existing view.
      let view = try make(tab)
      tabs[id] = tab
      for released in try state.createPopup(id) { releaseView(released) }
      emit?("popup", ["openerId": opener.id, "tabId": id, "isPersonOwned": person])
      return view
    } catch {
      destroy(id)
      return nil
    }
  }

  /// A held link opens here. The system's own Open would hand it to the default browser.
  func webView(_ webView: WKWebView, contextMenuConfigurationForElement element: WKContextMenuElementInfo,
    completionHandler: @escaping (UIContextMenuConfiguration?) -> Void) {
    completionHandler(UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self, weak webView] suggested in
      guard let self, let webView, let link = element.linkURL, let url = try? self.webURL(link.absoluteString),
        let tab = self.tabs.values.first(where: { $0.webView === webView }) else { return UIMenu(children: suggested) }
      let open = UIAction(title: "Open", image: UIImage(systemName: "arrow.up.right")) { _ in
        let input = BrowserNavigationInput()
        input.epoch = self.gate.current; input.tabId = tab.id; input.kind = "go"; input.url = url.absoluteString
        _ = try? self.navigate(input)
      }
      let newTab = UIAction(title: "Open in New Tab", image: UIImage(systemName: "plus.square.on.square")) { _ in
        guard self.state.tabs[tab.id] == .live, let view = self.openTab(from: tab, url: url, person: true, view: { try self.makeView($0) }),
          let opened = self.tabs.values.first(where: { $0.webView === view }) else { return }
        self.startLoad(opened, view: view, url: url, id: UUID().uuidString)
        self.changed(opened)
      }
      let rest = suggested.filter { ($0 as? UIAction)?.identifier.rawValue != "WKElementActionTypeOpen" }
      return UIMenu(children: [open, newTab] + rest)
    })
  }

  func webViewDidClose(_ webView: WKWebView) {
    guard let tab = tabs.values.first(where: { $0.webView === webView }) else { return }
    let event = reference(tab)
    destroy(tab.id)
    emit?("closed", event)
  }
}
