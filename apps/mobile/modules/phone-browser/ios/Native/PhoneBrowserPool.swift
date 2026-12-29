import IphoneApps
import UIKit
import WebKit

@available(iOS 17, *)
@MainActor final class PhoneBrowserTab {
  let id: String
  var sessionId: String
  let storeHandle: String
  let storeSessionId: String
  var generation = 0
  var allocationEpoch = -1
  var revision = 0
  var pageWaitChecks: [UUID: () -> Void] = [:]
  var clipboardPastes: [String: BrowserClipboardPaste] = [:]
  var captureRevision = 0
  let captureGate = EpochGate()
  var activitySequence = 0
  var agentOperations = Set<String>()
  var agentOwners: [String: String] = [:]
  var agentFrames: [String: WKFrameInfo] = [:]
  var webView: WKWebView?
  var url: URL?
  var documentId = ""
  var readiness = DocumentReadiness()
  var readyWaiters: [UUID: (Result<Void, Error>) -> Void] = [:]
  var loadWaiters: [UUID: (Result<Void, Error>) -> Void] = [:]
  var pendingCalls: [UUID: (Error) -> Void] = [:]
  var keyboardWaiters: [UUID: () -> Void] = [:]
  var callEpochs: [UUID: Int] = [:]
  var callOwners: [UUID: String] = [:]
  var readyEpochs: [UUID: Int] = [:]
  var geometryRevision = 0
  var presentationGeneration = 0
  var anchor: [String: Any]?
  var retainedScrollOffset: CGPoint?
  var frames: [String: WKFrameInfo] = [:]
  var pendingDialog: BrowserDialog?
  var externalPrompt: UIAlertController?
  var externalEpoch = -1
  var externalPromptPersonOwned = false
  var observers: [NSKeyValueObservation] = []
  var latestPicture: UIImage?
  var frameDocuments: [String: String] = [:]
  var geometryFingerprint: NSDictionary?
  var visualViewport: [String: Double] = [:]
  var contextId: String?
  var contextEpoch = -1
  var inputEpoch = -1
  var secureInput = false
  var navigatingId = UUID().uuidString
  var navigations = NavigationLedger<WKNavigation>()
  var pendingURL: String?
  var navigationError: [String: String]?
  var failedURL: String? { navigationError?["failedUrl"] }
  var lastTitle = ""
  /// What the page paints behind itself, and so under the interface's glass. WebKit keeps the last
  /// page's until the next one draws; it outlives the view.
  var pageColor: String?
  var progressCoalescer = ProgressCoalescer()
  var progressScheduled = false
  var progressGeneration = 0
  var history: [String: Any]?
  var historyKey: HistorySnapshotKey?
  var historyVersion = 0
  var lastEmittedHistoryVersion = -1
  var lastBroadcastFingerprint: TabBroadcastFingerprint?
  var inputBusy = false
  var markedByRemote = false
  var chooser: BrowserChooser?
  var stagedChooser = false
  var stagedSelection: BrowserStagedSelection?
  var chosenFiles: [[String: Any]]?
  var chosenSelectionId: UUID?
  var chosenWaiters: [UUID: ([[String: Any]]) -> Void] = [:]
  var mountedInteractive = false
  var mountedHostId: String?
  var interactionOrigin = TabInteractionOrigin()
  /// Where the page was scrolled, and the navigation that brings it back there.
  var pendingRecoveryAnchor: [String: Any]?
  var recoveryNavigationId: String?
  /// The system ended this page's process. Its view and history are intact; it loads again in use.
  var processGone = false
  var revival = PageRevival()
  /// Back, Forward and the page itself, kept while the tab has no view.
  var savedState: Any?

  init(id: String, sessionId: String, url: URL?, storeHandle: String = "", storeSessionId: String? = nil) {
    self.id = id
    self.sessionId = sessionId
    self.url = url
    self.storeHandle = storeHandle
    self.storeSessionId = storeSessionId ?? sessionId
  }
}

@available(iOS 17, *)
@MainActor final class BrowserDialog {
  let id = UUID().uuidString
  let policy: PageDialogPolicy
  let kind: String
  let message: String
  let defaultText: String?
  var documentId: String { policy.documentId }
  var epoch: Int { policy.epoch }
  private var completion: ((Bool, String?) -> Void)?

  init(policy: PageDialogPolicy, kind: String, message: String, defaultText: String? = nil,
    completion: @escaping (Bool, String?) -> Void) {
    self.policy = policy
    self.kind = kind
    self.message = message
    self.defaultText = defaultText
    self.completion = completion
  }

  func answer(accept: Bool, text: String?) throws {
    guard let completion else { throw BrowserRefusal.staleDialog }
    self.completion = nil
    completion(accept, text)
  }
}

@available(iOS 17, *)
@MainActor final class PhoneBrowserPool: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  static let shared = PhoneBrowserPool()
  nonisolated static let epochGate = EpochGate()
  nonisolated static let fenceTracker = PendingFenceTracker()
  nonisolated var gate: EpochGate { Self.epochGate }
  let world = WKContentWorld.world(name: "com.opensteer.phone-browser")
  var tabs: [String: PhoneBrowserTab] = [:]
  var state = TabPoolState()
  var emitOwner: UUID?
  var emitOwnerEpoch = 0
  var emit: ((String, [String: Any]) -> Void)?
  var foreground = true
  var lifecyclePhase: PhoneLifecyclePhase = .active
  let stores = BrowserStores()
  lazy var files = BrowserFiles(pool: self)
  lazy var capture = BrowserCapture(pool: self)
  lazy var media = PhoneBrowserMedia(pool: self)
  var keyboardFrame = CGRect.zero
  var keyboardMoving = false
  var initialized = false
  let runtimeId = UUID().uuidString.lowercased()
  var nextGeneration = 0
  weak var admission: (any PhoneBrowserAdmission)?
  let hosts = NSMapTable<NSString, PhoneBrowserHostView>.strongToWeakObjects()
  private var coveredWindow: UIWindow?
  private var privacyCover: UIView?
  private var lifecycle: [NSObjectProtocol] = []
  private var lifecycleUnsubscribe: (() -> Void)?

  override init() {
    super.init()
    let initial = IphoneLifecycleMonitor.shared.current
    lifecyclePhase = initial.phase
    foreground = initial.phase == .active
    lifecycleUnsubscribe = IphoneLifecycleMonitor.shared.subscribe { [weak self] state in
      let apply: @MainActor () -> Void = { self?.handleLifecycle(state) }
      if Thread.isMainThread { MainActor.assumeIsolated(apply) }
      else { DispatchQueue.main.async { MainActor.assumeIsolated(apply) } }
    }
    for name in [UIApplication.didReceiveMemoryWarningNotification,
      UIResponder.keyboardWillChangeFrameNotification, UIResponder.keyboardWillHideNotification,
      UIResponder.keyboardDidChangeFrameNotification, UIResponder.keyboardDidHideNotification] {
      lifecycle.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] notification in
        MainActor.assumeIsolated {
          guard let self else { return }
          if notification.name == UIApplication.didReceiveMemoryWarningNotification {
            for id in self.state.memoryPressure() { self.releaseView(id) }
            self.capture.trimPictures()
            self.emit?("memoryPressure", ["level": "critical"])
          } else {
            self.keyboardMoving = notification.name == UIResponder.keyboardWillChangeFrameNotification || notification.name == UIResponder.keyboardWillHideNotification
            self.keyboardFrame = notification.name == UIResponder.keyboardWillHideNotification || notification.name == UIResponder.keyboardDidHideNotification ? .zero :
              (notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect ?? .zero)
            for tab in self.tabs.values where tab.webView != nil { _ = self.geometry(tab) }
            if !self.keyboardMoving {
              for tab in self.tabs.values {
                let waiters = tab.keyboardWaiters.values
                tab.keyboardWaiters.removeAll()
                for ready in waiters { ready() }
              }
            }
          }
        }
      })
    }
  }

  func flushPendingFence() {
    guard let pending = Self.fenceTracker.takePending() else { return }
    applyFenceNow(epoch: pending.epoch, reason: pending.reason, fullSuspend: pending.fullSuspend)
  }

  func applyFenceNow(epoch: Int, reason: String, fullSuspend: Bool) {
    media.fence()
    let preservePerson = !fullSuspend
    invalidateWork(before: epoch + 1, preservePersonInteractions: preservePerson)
    let exemptTabId: String? = fullSuspend ? nil : tabs.values.first(where: {
      $0.mountedInteractive && state.visible == $0.id && $0.webView?.superview is PhoneBrowserHostView
    })?.id
    let plan = state.applyFence(exemptVisibleTab: exemptTabId)
    for id in plan.suspended {
      guard let tab = tabs[id] else { continue }
      preserveScroll(tab)
      tab.mountedInteractive = false
      tab.mountedHostId = nil
      cancelDialog(tab)
      cancelChooser(tab)
      if let host = tab.webView?.superview as? PhoneBrowserHostView { host.tabId = nil }
      tab.webView?.removeFromSuperview()
    }
    for discarded in plan.evicted {
      releaseView(discarded)
    }
  }

  func handleLifecycle(_ next: PhoneLifecycleState) {
    flushPendingFence()
    lifecyclePhase = next.phase
    // The address bar and the tab grid can show Guest data outside the WKWebView.
    if next.phase == .active {
      privacyCover?.removeFromSuperview()
      privacyCover = nil
    } else if privacyCover == nil, stores.held.values.contains(where: { $0.sessionId != nil }),
      let window = (try? window()) ?? UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
        .flatMap(\.windows).first(where: { !$0.isHidden && $0.windowLevel == .normal }) {
      let cover = UIView(frame: window.bounds)
      cover.backgroundColor = .secondarySystemBackground
      cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      window.addSubview(cover)
      privacyCover = cover
    }
    switch next.phase {
    case .active:
      foreground = true
      for tab in tabs.values where state.tabs[tab.id] == .live { revive(tab) }
      capture.refresh()
    case .interrupted:
      leaveForeground()
      capture.stop()
      applyFenceNow(epoch: gate.current, reason: "interrupted", fullSuspend: false)
    case .background:
      leaveForeground()
      capture.stop()
      applyFenceNow(epoch: gate.current, reason: "background", fullSuspend: false)
    }
    emit?("lifecycle", ["phase": next.phase.rawValue, "seq": next.seq])
  }

  func tab(_ id: String, live: Bool = true) throws -> PhoneBrowserTab {
    guard let tab = tabs[id] else { throw BrowserRefusal.targetClosed }
    if live && state.tabs[id] != .live { throw BrowserRefusal.targetSuspended }
    return tab
  }

  func metadata(_ tab: PhoneBrowserTab) -> [String: Any] {
    ["tabId": tab.id, "sessionId": tab.sessionId, "documentId": tab.documentId.isEmpty ? NSNull() : tab.documentId as Any,
      "url": tab.failedURL ?? tab.webView?.url?.absoluteString ?? tab.url?.absoluteString ?? "about:blank",
      "title": tab.webView?.title ?? tab.lastTitle, "canGoBack": canGoBack(tab),
      "canGoForward": tab.webView?.canGoForward ?? false, "loading": tab.navigationError == nil && (tab.pendingURL != nil || tab.webView?.isLoading == true),
      "state": state.tabs[tab.id]?.rawValue ?? "discarded", "geometryRevision": tab.geometryRevision,
      "failedURL": tab.failedURL as Any? ?? NSNull(), "frames": tab.frameDocuments.map { ["frameId": $0.key, "documentId": $0.value] }]
  }

  func changed(_ tab: PhoneBrowserTab, force: Bool = false) {
    let fingerprint = broadcastFingerprint(tab)
    if !force && fingerprint == tab.lastBroadcastFingerprint {
      for check in Array(tab.pageWaitChecks.values) { check() }
      return
    }
    tab.lastBroadcastFingerprint = fingerprint
    tab.revision += 1
    emit?("tabChanged", ["tabId": tab.id])
    for check in Array(tab.pageWaitChecks.values) { check() }
  }

  func resetProgress(_ tab: PhoneBrowserTab) {
    tab.progressCoalescer.reset()
    tab.progressScheduled = false
    tab.progressGeneration += 1
  }

  func window() throws -> UIWindow {
    guard let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
      .flatMap(\.windows).first(where: \.isKeyWindow) else { throw BrowserRefusal.notActionable }
    return window
  }

  func holder() throws -> UIView {
    let active = try window()
    if let coveredWindow {
      if coveredWindow.frame.size != active.bounds.size {
        coveredWindow.frame = CGRect(origin: .zero, size: active.bounds.size)
      }
      if coveredWindow.overrideUserInterfaceStyle != active.overrideUserInterfaceStyle {
        coveredWindow.overrideUserInterfaceStyle = active.overrideUserInterfaceStyle
      }
      return coveredWindow
    }
    // Keep covered and qualification WKWebViews in an off-scene hidden window so
    // focusing fields or inserting trusted text never summons the system keyboard
    // over the active app window. Leave `isUserInteractionEnabled` enabled and omit
    // a rootViewController: WebKit requires both for first-responder text insertion,
    // while the detached hidden window stays invisible and non-interactive.
    let background = UIWindow(frame: CGRect(origin: .zero, size: active.bounds.size))
    background.overrideUserInterfaceStyle = active.overrideUserInterfaceStyle
    background.isHidden = true
    coveredWindow = background
    return background
  }

  private static let helperSource: String? = {
    guard let resource = Bundle(for: PhoneBrowserModule.self).url(forResource: "PhoneBrowser", withExtension: "bundle"),
      let bundle = Bundle(url: resource), let url = bundle.url(forResource: "phone-browser-helper", withExtension: "js") else { return nil }
    return try? String(contentsOf: url, encoding: .utf8)
  }()

  private lazy var agentUserScript = WKUserScript(
    source: PhoneBrowserAgentScript.source,
    injectionTime: .atDocumentStart,
    forMainFrameOnly: false,
    in: world
  )
  private lazy var helperUserScript: WKUserScript? = Self.helperSource.map {
    WKUserScript(source: $0, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: world)
  }

  func makeView(_ tab: PhoneBrowserTab, configuration supplied: WKWebViewConfiguration? = nil) throws -> WKWebView {
    guard let helperScript = helperUserScript else { throw BrowserRefusal.unsupportedOperation }
    let configuration = supplied ?? WKWebViewConfiguration()
    configuration.websiteDataStore = try stores.store(tab.storeHandle, session: tab.storeSessionId)
    configuration.userContentController = WKUserContentController()
    configuration.userContentController.add(self, contentWorld: world, name: "phoneBrowser")
    configuration.userContentController.addUserScript(agentUserScript)
    configuration.userContentController.addUserScript(helperScript)
    let view = BrowserWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 600), configuration: configuration)
    view.isInspectable = false
    let personInput = BrowserPersonGesture { [weak self, weak tab] point in
      if let self, let tab {
        tab.interactionOrigin.recordPersonTouch(at: ProcessInfo.processInfo.systemUptime)
        if tab.stagedSelection != nil {
          self.cancelChooser(tab)
          let pending = tab.pendingCalls.values
          tab.pendingCalls.removeAll(); tab.callEpochs.removeAll(); tab.callOwners.removeAll()
          for cancel in pending { cancel(BrowserRefusal.notActionable) }
        }
        self.activity(tab, kind: "person", pointer: tab.webView?.picturePlace(ofViewPoint: point))
      }
    }
    view.addGestureRecognizer(personInput)
    view.geometryChanged = { [weak self, weak tab] in if let self, let tab { _ = self.geometry(tab) } }
    view.navigationDelegate = self
    view.uiDelegate = self
    view.scrollView.contentInsetAdjustmentBehavior = .never
    tab.webView = view
    tab.observers = [
      view.observe(\.title) { [weak self, weak tab] view, _ in
        MainActor.assumeIsolated {
          guard let self, let tab else { return }
          if let title = view.title, !title.isEmpty { tab.lastTitle = title }
          if tab.history != nil { self.updateHistory(tab) }
          self.changed(tab)
        }
      },
      view.observe(\.estimatedProgress) { [weak self, weak tab] view, _ in
        MainActor.assumeIsolated {
          guard let self, let tab, tab.webView === view, tab.navigationError == nil,
            tab.pendingURL != nil || view.isLoading else { return }
          let now = ProcessInfo.processInfo.systemUptime
          switch tab.progressCoalescer.evaluate(raw: view.estimatedProgress, now: now) {
          case .drop:
            return
          case .emit:
            tab.progressScheduled = false
            tab.progressGeneration += 1
            self.changed(tab)
          case .delayed(let delay):
            guard !tab.progressScheduled else { return }
            tab.progressScheduled = true
            let generation = tab.progressGeneration
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self, weak tab, weak view] in
              guard let self, let tab, tab.progressGeneration == generation else { return }
              tab.progressScheduled = false
              guard let view, tab.webView === view, tab.navigationError == nil,
                tab.pendingURL != nil || view.isLoading else { return }
              if tab.progressCoalescer.flush(raw: view.estimatedProgress, now: ProcessInfo.processInfo.systemUptime) != nil {
                self.changed(tab)
              }
            }
          }
        }
      },
      view.observe(\.isLoading) { [weak self, weak tab] _, _ in
        MainActor.assumeIsolated { if let self, let tab { self.changed(tab) } }
      },
      view.observe(\.url) { [weak self, weak tab] view, _ in
        MainActor.assumeIsolated {
          guard let self, let tab else { return }
          if tab.pendingURL != nil, let url = view.url { tab.pendingURL = url.absoluteString }
          self.updateHistory(tab)
          self.changed(tab)
        }
      },
      view.observe(\.underPageBackgroundColor, options: [.initial, .new]) { [weak self, weak tab] view, _ in
        MainActor.assumeIsolated {
          guard let self, let tab else { return }
          var (red, green, blue, alpha) = (CGFloat(0), CGFloat(0), CGFloat(0), CGFloat(0))
          guard view.underPageBackgroundColor.resolvedColor(with: view.traitCollection)
            .getRed(&red, green: &green, blue: &blue, alpha: &alpha),
            let color = PageColor.hex(red: red, green: green, blue: blue, alpha: alpha) else { return }
          tab.pageColor = color
          self.changed(tab)
        }
      },
      view.observe(\.canGoBack) { [weak self, weak tab] _, _ in
        MainActor.assumeIsolated { if let self, let tab { self.changed(tab) } }
      },
      view.observe(\.canGoForward) { [weak self, weak tab] _, _ in
        MainActor.assumeIsolated { if let self, let tab { self.changed(tab) } }
      },
      view.scrollView.observe(\.zoomScale) { [weak self, weak tab] _, _ in
        MainActor.assumeIsolated { if let self, let tab { _ = self.geometry(tab) } }
      },
      view.scrollView.observe(\.contentInset) { [weak self, weak tab] _, _ in
        MainActor.assumeIsolated { if let self, let tab { _ = self.geometry(tab) } }
      },
    ]
    return view
  }

  func create(_ input: BrowserCreateInput, authorization: (() throws -> Void)? = nil) async throws -> [String: Any] {
    try gate.perform(input.epoch) {
      try authorization?()
      // The person may open a tab while Control Center or a system sheet is over the app.
      guard foreground || input.sessionId.hasPrefix("local-") else { throw BrowserRefusal.notActionable }
      guard !input.sessionId.isEmpty, !input.tabId.isEmpty else { throw BrowserRefusal.invalidArgument }
      try validateSize(input.viewport.width, input.viewport.height)
      if let url = input.url { _ = try webURL(url) }
      try state.create(input.tabId)
      let tab = PhoneBrowserTab(id: input.tabId, sessionId: input.sessionId,
        url: input.url.flatMap(URL.init(string:)), storeHandle: input.storeHandle ?? "")
      tab.allocationEpoch = input.epoch
      nextGeneration += 1
      tab.generation = nextGeneration
      tabs[tab.id] = tab
      do {
        let view = try makeView(tab)
        view.frame.size = CGSize(width: input.viewport.width, height: input.viewport.height)
        if input.state == "retained" {
          for id in try state.suspend(tab.id) { releaseView(id) }
        } else {
          try state.activate(tab.id, covered: true)
          try holder().insertSubview(view, at: 0)
        }
        // WebKit dispatches the request asynchronously. Only page operations wait for a helper.
        startLoad(tab, view: view, url: tab.url, id: input.navigationId ?? UUID().uuidString)
        changed(tab)
        return metadata(tab)
      } catch {
        destroy(tab.id)
        throw error
      }
    }
  }

  /// A navigation WebKit has taken, or one it starts by itself when `navigation` is nil.
  func submitted(_ tab: PhoneBrowserTab, _ navigation: WKNavigation?, url: URL?, id: String) {
    resetProgress(tab)
    tab.processGone = false
    tab.pendingURL = url?.absoluteString ?? "about:blank"
    tab.navigationError = nil
    tab.readiness.provisional()
    guard let navigation else { return }
    tab.navigations.submit(navigation, id: id)
    tab.navigatingId = id
  }

  func startLoad(_ tab: PhoneBrowserTab, view: WKWebView, url: URL?, id: String,
    cachePolicy: URLRequest.CachePolicy = .useProtocolCachePolicy) {
    let navigation = url.map { view.load(URLRequest(url: $0, cachePolicy: cachePolicy)) } ?? loadBlank(view)
    submitted(tab, navigation, url: url, id: id)
    if navigation == nil {
      tab.readiness.failed()
      tab.navigationError = ["kind": "unknown", "code": "LOAD_REFUSED", "failedUrl": tab.pendingURL ?? "about:blank"]
      tab.pendingURL = nil
    }
  }

  func waitReady(_ tab: PhoneBrowserTab, frame: String = "main", timeoutMs: Int = 10000, epoch: Int? = nil) async throws {
    if (try? tab.readiness.require(frame: frame)) != nil { return }
    if frame != "main" { throw BrowserRefusal.helperNotReady }
    guard tab.webView != nil else { throw BrowserRefusal.targetSuspended }
    guard tab.readyWaiters.count < 64 else { throw BrowserRefusal.notActionable }
    let id = UUID()
    tab.readyEpochs[id] = epoch ?? gate.current
    defer { tab.readyEpochs.removeValue(forKey: id) }
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      tab.readyWaiters[id] = { continuation.resume(with: $0) }
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(timeoutMs)) { [weak tab] in
        tab?.readyWaiters.removeValue(forKey: id)?(.failure(BrowserRefusal.timeout))
      }
    }
  }

  func waitLoadFinished(_ tab: PhoneBrowserTab, timeoutMs: Int = 10000, epoch: Int) async throws {
    try gate.check(epoch)
    guard tab.webView?.isLoading == true else { return }
    let id = UUID()
    tab.readyEpochs[id] = epoch
    defer { tab.readyEpochs.removeValue(forKey: id) }
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      tab.loadWaiters[id] = { continuation.resume(with: $0) }
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(timeoutMs)) { [weak tab] in
        tab?.loadWaiters.removeValue(forKey: id)?(.failure(BrowserRefusal.timeout))
      }
    }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard let tab = tabs.values.first(where: { $0.webView === webView }) else { return }
    guard let navigation else { return }
    guard tab.navigations.current(navigation) != nil else { tab.navigations.finish(navigation); return }
    tab.navigations.finish(navigation)
    resetProgress(tab)
    tab.pendingURL = nil
    if let title = webView.title, !title.isEmpty { tab.lastTitle = title }
    updateHistory(tab)
    tab.recoveryNavigationId = nil
    let waiters = tab.loadWaiters.values
    tab.loadWaiters.removeAll()
    for waiter in waiters { waiter(.success(())) }
    if let recoveryAnchor = tab.pendingRecoveryAnchor {
      tab.pendingRecoveryAnchor = nil
      restoreRecoveryAnchor(tab, anchor: recoveryAnchor)
    }
    changed(tab)
  }

  private func restoreRecoveryAnchor(_ tab: PhoneBrowserTab, anchor: [String: Any]) {
    let documentId = tab.documentId
    Task { @MainActor [weak self, weak tab] in
      guard let self, let tab, tab.documentId == documentId, let webView = tab.webView else { return }
      if (try? await self.helper(tab, function: "restoreAnchor", arguments: ["argument": anchor])) != nil {
        return
      }
      guard tab.documentId == documentId, tab.webView === webView else { return }
      let scroll = webView.scrollView
      let inset = scroll.adjustedContentInset
      let scale = max(scroll.zoomScale, 0.01)
      let targetX = ((anchor["x"] as? Double) ?? 0) * scale - inset.left
      let targetY = ((anchor["y"] as? Double) ?? 0) * scale - inset.top
      let x = ScrollAnchor.clamped(target: targetX, content: scroll.contentSize.width,
        viewport: scroll.bounds.width, leadingInset: inset.left, trailingInset: inset.right)
      let y = ScrollAnchor.clamped(target: targetY, content: scroll.contentSize.height,
        viewport: scroll.bounds.height, leadingInset: inset.top, trailingInset: inset.bottom)
      scroll.setContentOffset(CGPoint(x: x, y: y), animated: false)
    }
  }

  func signalReady(_ tab: PhoneBrowserTab) {
    guard (try? tab.readiness.require(frame: "main")) != nil else { return }
    for frameId in tab.frames.keys where (try? tab.readiness.require(frame: frameId)) != nil {
      if frameId == "main" { tab.frameDocuments[frameId] = tab.documentId }
      else if tab.frameDocuments[frameId] == nil { tab.frameDocuments[frameId] = UUID().uuidString }
    }
    tab.frameDocuments["main"] = tab.documentId
    let waiters = tab.readyWaiters.values
    tab.readyWaiters.removeAll()
    for waiter in waiters { waiter(.success(())) }
  }

  func helper(_ tab: PhoneBrowserTab, function: String, arguments: [String: Any] = [:], frame: WKFrameInfo? = nil,
    epoch issued: Int? = nil, timeoutMs: Int = 10000, authorization: (() throws -> Void)? = nil,
    completionAuthorization: (() throws -> Void)? = nil,
    attachmentId: String? = nil) async throws -> Any {
    guard tab.pendingDialog == nil else { throw BrowserRefusal.dialogOpen }
    guard tab.pendingCalls.count < 32 else { throw BrowserRefusal.notActionable }
    guard let view = tab.webView else { throw BrowserRefusal.targetSuspended }
    let allowed = ["ping", "anchor", "restoreAnchor", "focus", "tap", "selection", "editing", "agent"]
    guard allowed.contains(function) else { throw BrowserRefusal.unsupportedOperation }
    let epoch = issued ?? gate.current
    let deadline = DispatchTime.now() + .milliseconds(timeoutMs)
    let documentId = tab.documentId
    let frameId = frame.flatMap { selected in tab.frames.first(where: { $0.value === selected })?.key } ?? "main"
    try await waitReady(tab, frame: frameId, timeoutMs: timeoutMs, epoch: epoch)
    let operation = (arguments["argument"] as? [String: Any])?["name"] as? String
    if keyboardMoving, function == "agent", ["act", "focus", "tap", "fileChoose"].contains(operation ?? "") {
      let request = UUID()
      defer {
        tab.keyboardWaiters.removeValue(forKey: request)
        tab.pendingCalls.removeValue(forKey: request)
        tab.callOwners.removeValue(forKey: request)
        tab.callEpochs.removeValue(forKey: request)
      }
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        tab.callEpochs[request] = epoch
        tab.callOwners[request] = attachmentId
        tab.pendingCalls[request] = { continuation.resume(throwing: $0) }
        tab.keyboardWaiters[request] = {
          guard tab.pendingCalls.removeValue(forKey: request) != nil else { return }
          continuation.resume()
        }
        DispatchQueue.main.asyncAfter(deadline: deadline) { [weak tab] in
          tab?.pendingCalls.removeValue(forKey: request)?(BrowserRefusal.timeout)
        }
      }
    }
    try gate.check(epoch)
    guard DispatchTime.now() < deadline else { throw BrowserRefusal.timeout }
    guard foreground, state.tabs[tab.id] == .live, tab.webView === view else { throw BrowserRefusal.targetSuspended }
    let token = try tab.readiness.require(frame: frameId, document: documentId)
    do {
      let result: Any = try await withCheckedThrowingContinuation { continuation in
        let request = UUID()
        tab.callEpochs[request] = epoch
        tab.callOwners[request] = attachmentId
        tab.pendingCalls[request] = { error in continuation.resume(throwing: error) }
        DispatchQueue.main.asyncAfter(deadline: deadline) { [weak tab] in
          tab?.callEpochs.removeValue(forKey: request)
          tab?.callOwners.removeValue(forKey: request)
          tab?.pendingCalls.removeValue(forKey: request)?(BrowserRefusal.timeout)
        }
        do {
          try gate.perform(epoch) {
            try authorization?()
            view.callAsyncJavaScript("if(typeof phoneBrowserHelper!=='object'||phoneBrowserHelper.token!==token)return {__phoneBrowserRefusal:'helper-not-ready'};return phoneBrowserHelper.\(function)(argument)",
              arguments: ["token": token, "argument": arguments["argument"] ?? NSNull()], in: frame, in: world) { result in
              tab.callEpochs.removeValue(forKey: request)
              tab.callOwners.removeValue(forKey: request)
              guard tab.pendingCalls.removeValue(forKey: request) != nil else { return }
              continuation.resume(with: result)
            }
          }
        } catch {
          tab.callEpochs.removeValue(forKey: request)
          tab.callOwners.removeValue(forKey: request)
          tab.pendingCalls.removeValue(forKey: request)?(error)
        }
      }
      try gate.check(epoch)
      if let completionAuthorization { try completionAuthorization() }
      else { try authorization?() }
      guard tab.documentId == documentId else { throw BrowserRefusal.staleDocument }
      guard state.tabs[tab.id] == .live, tab.webView === view else { throw BrowserRefusal.targetSuspended }
      if (result as? [String: Any])?["__phoneBrowserRefusal"] != nil { throw BrowserRefusal.helperNotReady }
      return result
    } catch let refusal as BrowserRefusal {
      throw refusal
    } catch {
      throw BrowserRefusal.notActionable
    }
  }

  func mount(_ input: BrowserMountInput) async throws -> [String: Any] {
    flushPendingFence()
    try gate.check(input.epoch)
    let tab = try tab(input.tabId, live: false)
    guard let host = hosts.object(forKey: input.hostId as NSString), host.window != nil else {
      throw BrowserRefusal.hostNotReady
    }
    guard input.presentationGeneration >= tab.presentationGeneration else { throw BrowserRefusal.notActionable }
    tab.presentationGeneration = input.presentationGeneration
    // One page is shown at a time. The person is showing this one, so the last one gives way.
    if input.interactive, let shown = state.visible.flatMap({ tabs[$0] }), shown !== tab { try retain(shown, for: tab.id) }
    if state.tabs[tab.id] != .live {
      let reference = BrowserTabInput()
      reference.epoch = input.epoch; reference.tabId = input.tabId
      reference.sessionId = input.sessionId; reference.generation = input.generation
      _ = try await resume(reference, covered: !input.interactive)
    }
    guard host.window != nil else { throw BrowserRefusal.hostNotReady }
    guard input.presentationGeneration >= tab.presentationGeneration,
      let view = tab.webView else { throw BrowserRefusal.notActionable }
    if view.bounds.size != host.pageFrame.size { preserveScroll(tab) }
    try gate.perform(input.epoch) {
      guard input.presentationGeneration >= tab.presentationGeneration else { throw BrowserRefusal.notActionable }
      if let current = state.visible, current != tab.id { throw BrowserRefusal.targetSuspended }
      try state.activate(tab.id, covered: !input.interactive)
      tab.presentationGeneration = input.presentationGeneration
      tab.mountedInteractive = input.interactive
      let needsReattach = MountAttachmentPolicy.needsReattach(
        cachedTabId: host.tabId,
        requestedTabId: tab.id,
        cachedHostId: tab.mountedHostId,
        requestedHostId: input.hostId,
        actualParentMatchesHost: host.isPresenting(view)
      )
      if needsReattach {
        if let old = view.superview as? PhoneBrowserHostView, old !== host { old.tabId = nil }
        if view.superview !== host { host.addSubview(view) }
        host.tabId = tab.id
      }
      tab.mountedHostId = input.hostId
      view.frame = host.pageFrame
      view.isUserInteractionEnabled = input.interactive
      host.layoutIfNeeded()
      revive(tab)
    }
    try gate.check(input.epoch)
    return geometry(tab)
  }

  func parkView(_ tab: PhoneBrowserTab) throws {
    guard let view = tab.webView else { throw BrowserRefusal.targetSuspended }
    tab.mountedInteractive = false
    tab.mountedHostId = nil
    if let old = view.superview as? PhoneBrowserHostView { old.tabId = nil }
    view.endEditing(true)
    try holder().insertSubview(view, at: 0)
    view.isUserInteractionEnabled = false
  }

  func suspend(_ input: BrowserTabInput) async throws -> [String: Any] {
    flushPendingFence()
    try gate.check(input.epoch)
    let tab = try tab(input.tabId)
    return try gate.perform(input.epoch) {
      try retain(tab)
      return ["url": tab.url?.absoluteString ?? "about:blank", "anchor": tab.anchor ?? [:]]
    }
  }

  /// Puts a live page away, still loaded.
  private func retain(_ tab: PhoneBrowserTab, for next: String? = nil) throws {
    cancelDialog(tab)
    cancelChooser(tab)
    if !tab.processGone {
      preserveScroll(tab)
      tab.url = tab.webView?.url ?? tab.url
    }
    tab.mountedInteractive = false
    tab.mountedHostId = nil
    if let host = tab.webView?.superview as? PhoneBrowserHostView { host.tabId = nil }
    tab.webView?.removeFromSuperview()
    let released = try state.suspend(tab.id, for: next)
    for id in released { releaseView(id) }
    changed(tab)
  }

  func resume(_ input: BrowserTabInput, covered: Bool = true) async throws -> [String: Any] {
    flushPendingFence()
    try input.anchor?.validate()
    var reloaded = false
    let tab: PhoneBrowserTab = try gate.perform(input.epoch) {
      guard foreground else { throw BrowserRefusal.notActionable }
      let tab = try self.tab(input.tabId, live: false)
      try state.activate(tab.id, covered: covered)
      reloaded = tab.webView == nil
      let view = try tab.webView ?? makeView(tab)
      try holder().insertSubview(view, at: 0)
      if reloaded {
        tab.pendingRecoveryAnchor = input.anchor?.dictionary ?? tab.anchor
        restore(tab, view: view)
      } else { revive(tab) }
      changed(tab)
      return tab
    }
    try gate.check(input.epoch)
    if !reloaded, let offset = tab.retainedScrollOffset {
      try gate.perform(input.epoch) { tab.webView?.scrollView.setContentOffset(offset, animated: false) }
    }
    return metadata(tab)
  }

  /// An address that failed before it showed anything never joined the history, and the page it was
  /// asked from is still loaded behind the error.
  func pageBehindError(_ tab: PhoneBrowserTab) -> Bool {
    guard tab.navigationError != nil, !tab.processGone, !tab.documentId.isEmpty,
      let url = tab.webView?.backForwardList.currentItem?.url, url.absoluteString != tab.failedURL else { return false }
    return ["http", "https"].contains(url.scheme?.lowercased())
  }

  func canGoBack(_ tab: PhoneBrowserTab) -> Bool {
    pageBehindError(tab) || tab.webView?.canGoBack == true
  }

  /// The address a page comes back to: where it was going, or where it was.
  private func returnURL(_ tab: PhoneBrowserTab) -> URL? {
    let url = tab.failedURL.flatMap(URL.init(string:)) ?? tab.url
    return url.flatMap { ["http", "https"].contains($0.scheme?.lowercased()) ? $0 : nil }
  }

  /// Fills a new view with the page its tab had, and that page's Back and Forward.
  private func restore(_ tab: PhoneBrowserTab, view: WKWebView) {
    let url = returnURL(tab)
    let saved = tab.savedState
    tab.savedState = nil
    if let saved {
      view.interactionState = saved
      if tab.failedURL == nil, view.backForwardList.currentItem != nil {
        submitted(tab, nil, url: url, id: UUID().uuidString)
        return
      }
    }
    startLoad(tab, view: view, url: url, id: UUID().uuidString)
  }

  /// Loads a page again whose process ended. A reload keeps its place in Back and Forward. One that
  /// shows an error waits to be `asked`.
  func revive(_ tab: PhoneBrowserTab, asked: Bool = false, id: String = UUID().uuidString, ignoreCache: Bool = false) {
    guard tab.processGone, foreground, asked || tab.navigationError == nil, let view = tab.webView else { return }
    let url = returnURL(tab)
    tab.pendingRecoveryAnchor = tab.anchor
    tab.recoveryNavigationId = id
    if let url, view.backForwardList.currentItem?.url == url,
      let navigation = ignoreCache ? view.reloadFromOrigin() : view.reload() {
      submitted(tab, navigation, url: url, id: id)
    } else { startLoad(tab, view: view, url: url, id: id) }
    changed(tab)
  }

  /// Ends everything that was talking to the page's document.
  private func retireDocument(_ tab: PhoneBrowserTab) {
    tab.captureGate.advance()
    cancelAgent(tab)
    cancelDialog(tab)
    cancelChooser(tab)
    cancelComposition(tab)
    tab.contextId = nil
    let pending = tab.pendingCalls.values
    tab.pendingCalls.removeAll()
    tab.callEpochs.removeAll()
    tab.callOwners.removeAll()
    for cancel in pending { cancel(BrowserRefusal.staleDocument) }
    tab.navigations.stop()
    resetProgress(tab)
    tab.pendingURL = nil
    tab.frames.removeAll()
    tab.frameDocuments.removeAll()
    tab.readiness.invalidate()
    tab.documentId = ""
  }

  func releaseView(_ id: String) {
    guard let tab = tabs[id] else { return }
    tab.mountedInteractive = false
    tab.mountedHostId = nil
    tab.externalPromptPersonOwned = false
    tab.interactionOrigin.reset()
    tab.recoveryNavigationId = nil
    tab.pendingRecoveryAnchor = nil
    if let title = tab.webView?.title, !title.isEmpty { tab.lastTitle = title }
    tab.url = tab.pendingURL.flatMap(URL.init(string:)) ?? (tab.processGone ? nil : tab.webView?.url) ?? tab.url
    // WebKit takes up again by itself what the view was doing, unless its process ended on the way.
    if let view = tab.webView, let item = view.backForwardList.currentItem, !tab.processGone || item.url == tab.url {
      tab.savedState = view.interactionState
    }
    tab.processGone = false
    tab.revival.reset()
    retireDocument(tab)
    tab.readyEpochs.removeAll()
    tab.keyboardWaiters.removeAll()
    tab.clipboardPastes.removeAll()
    tab.latestPicture = nil
    tab.observers.removeAll()
    tab.history = nil
    tab.historyKey = nil
    tab.historyVersion += 1
    tab.lastEmittedHistoryVersion = -1
    tab.lastBroadcastFingerprint = nil
    if let host = tab.webView?.superview as? PhoneBrowserHostView, host.tabId == tab.id {
      host.tabId = nil
    }
    if let browserView = tab.webView as? BrowserWebView {
      browserView.geometryChanged = nil
    }
    tab.webView?.stopLoading()
    tab.webView?.configuration.userContentController.removeScriptMessageHandler(forName: "phoneBrowser", contentWorld: world)
    tab.webView?.configuration.userContentController.removeAllUserScripts()
    tab.webView?.navigationDelegate = nil
    tab.webView?.uiDelegate = nil
    tab.webView?.removeFromSuperview()
    tab.webView = nil
    tab.navigations = NavigationLedger()
    let waiters = tab.readyWaiters.values
    tab.readyWaiters.removeAll()
    for waiter in waiters { waiter(.failure(BrowserRefusal.targetSuspended)) }
    let loading = tab.loadWaiters.values
    tab.loadWaiters.removeAll()
    for waiter in loading { waiter(.failure(BrowserRefusal.targetSuspended)) }
    emit?("documentChanged", ["tabId": tab.id, "documentId": NSNull(), "frames": []])
    changed(tab)
  }

  func geometry(_ tab: PhoneBrowserTab) -> [String: Any] {
    let size = tab.webView?.pageSize ?? .zero
    let offset = tab.webView?.scrollView.contentOffset ?? .zero
    let inset = tab.webView?.scrollView.adjustedContentInset ?? .zero
    let keyboard: CGRect
    if let view = tab.webView, view.window != nil, view.window !== coveredWindow {
      keyboard = view.convert(keyboardFrame, from: nil).intersection(view.bounds)
    } else {
      keyboard = .zero
    }
    var result: [String: Any] = ["tabId": tab.id,
      "viewport": ["width": tab.visualViewport["width"] ?? size.width, "height": tab.visualViewport["height"] ?? size.height],
      "nativeViewport": ["width": Double(size.width), "height": Double(size.height)],
      "scale": tab.visualViewport["scale"] ?? tab.webView?.scrollView.zoomScale ?? 1,
      "offset": ["x": tab.visualViewport["x"] ?? 0, "y": tab.visualViewport["y"] ?? 0],
      "scroll": ["x": offset.x, "y": offset.y], "pixelRatio": tab.webView?.window?.screen.scale ?? 1,
      "inset": ["top": inset.top, "left": inset.left, "bottom": inset.bottom, "right": inset.right],
      "keyboard": ["x": keyboard.isNull ? 0 : keyboard.minX, "y": keyboard.isNull ? 0 : keyboard.minY,
        "width": keyboard.isNull ? 0 : keyboard.width, "height": keyboard.isNull ? 0 : keyboard.height]]
    let fingerprint = GeometryFingerprint.of(result)
    let changed = tab.geometryFingerprint != fingerprint
    if changed { tab.captureGate.advance(); tab.geometryRevision += 1; tab.revision += 1; tab.geometryFingerprint = fingerprint }
    result["revision"] = tab.geometryRevision
    if changed { emit?("geometry", result); media.changed(tab) }
    return result
  }

  /// A page may lose its process while the app is away, and its place with it.
  private func leaveForeground() {
    if foreground { for tab in tabs.values where state.tabs[tab.id] == .live { preserveScroll(tab) } }
    foreground = false
  }

  func setForeground(_ active: Bool) {
    if active { foreground = true } else { leaveForeground() }
    if !active {
      capture.stop()
      for tab in tabs.values {
        cancelAgent(tab); cancelDialog(tab); cancelChooser(tab); cancelComposition(tab); tab.contextId = nil
        let pending = tab.pendingCalls.values
        tab.pendingCalls.removeAll(); tab.callEpochs.removeAll(); tab.callOwners.removeAll()
        for cancel in pending { cancel(BrowserRefusal.notActionable) }
        let waiters = tab.readyWaiters.values
        tab.readyWaiters.removeAll(); tab.readyEpochs.removeAll()
        for waiter in waiters { waiter(.failure(BrowserRefusal.notActionable)) }
        let loading = tab.loadWaiters.values
        tab.loadWaiters.removeAll()
        for waiter in loading { waiter(.failure(BrowserRefusal.notActionable)) }
      }
    } else { capture.refresh() }
  }

  func preserveScroll(_ tab: PhoneBrowserTab) {
    guard let scroll = tab.webView?.scrollView else { return }
    tab.retainedScrollOffset = scroll.contentOffset
    let inset = scroll.adjustedContentInset
    let scale = max(scroll.zoomScale, 0.01)
    tab.anchor = ["x": (scroll.contentOffset.x + inset.left) / scale,
      "y": (scroll.contentOffset.y + inset.top) / scale]
  }

  func cancelDialog(_ tab: PhoneBrowserTab) {
    tab.externalPrompt?.dismiss(animated: false)
    tab.externalPrompt = nil
    tab.externalPromptPersonOwned = false
    guard let dialog = tab.pendingDialog else { return }
    tab.pendingDialog = nil
    try? dialog.answer(accept: false, text: nil)
    emit?("dialog", ["tabId": tab.id, "documentId": dialog.documentId, "dialog": NSNull(), "dialogId": dialog.id])
  }

  /// The page in front of the person, with no agent at work in it.
  func personAlone(on tab: PhoneBrowserTab) -> Bool {
    foreground && tab.mountedInteractive && state.visible == tab.id
      && tab.agentOperations.isEmpty && tab.interactionOrigin.activeRemoteActions == 0
  }

  private func devicePermission(_ webView: WKWebView) -> WKPermissionDecision {
    let tab = tabs.values.first(where: { $0.webView === webView })
    return tab.map { personAlone(on: $0) } == true ? .prompt : .deny
  }

  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
    decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    decisionHandler(devicePermission(webView))
  }

  func webView(_ webView: WKWebView,
    requestDeviceOrientationAndMotionPermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo,
    decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    decisionHandler(devicePermission(webView))
  }

  func dialog(_ view: WKWebView, kind: String, message: String, defaultText: String? = nil,
    completion: @escaping (Bool, String?) -> Void) {
    guard let tab = tabs.values.first(where: { $0.webView === view }) else {
      completion(false, nil)
      return
    }
    let isPerson = tab.interactionOrigin.isPersonOwned(
      mountedInteractive: tab.mountedInteractive && state.visible == tab.id,
      hasActiveRemoteAttachment: !tab.agentOperations.isEmpty,
      now: ProcessInfo.processInfo.systemUptime
    )
    guard lifecyclePhase != .background, foreground || isPerson else {
      completion(false, nil)
      return
    }
    cancelDialog(tab)
    let policy = PageDialogPolicy(epoch: gate.current, generation: tab.generation, documentId: tab.documentId, person: isPerson)
    let dialog = BrowserDialog(policy: policy, kind: kind, message: message,
      defaultText: defaultText, completion: completion)
    tab.pendingDialog = dialog
    emit?("dialog", ["tabId": tab.id, "documentId": tab.documentId,
      "dialog": ["id": dialog.id, "kind": kind, "message": String(message.prefix(16384)), "defaultText": defaultText as Any? ?? NSNull()]])
    let pending = tab.pendingCalls.values
    tab.pendingCalls.removeAll(); tab.callEpochs.removeAll(); tab.callOwners.removeAll()
    for cancel in pending { cancel(BrowserRefusal.dialogOpen) }
  }

  func respondDialog(_ input: BrowserDialogInput) throws {
    flushPendingFence()
    let answered: (tabId: String, documentId: String, dialogId: String) = try gate.perform(input.epoch) {
      @MainActor func execute() throws -> (tabId: String, documentId: String, dialogId: String) {
        let tab = try self.tab(input.tabId)
        guard tab.documentId == input.documentId, let dialog = tab.pendingDialog,
          dialog.id == input.dialogId,
          dialog.policy.isCurrent(epoch: input.epoch, generation: tab.generation, documentId: input.documentId) else {
          throw BrowserRefusal.staleDialog
        }
        tab.pendingDialog = nil
        if input.channelId != nil {
          tab.interactionOrigin.recordRemoteInteraction(at: ProcessInfo.processInfo.systemUptime)
        }
        try dialog.answer(accept: input.accept, text: input.promptText)
        return (tab.id, tab.documentId, dialog.id)
      }
      if let channelId = input.channelId {
        guard let admission else { throw BrowserRefusal.forbidden }
        return try admission.performViewer(channelId: channelId, sessionId: input.sessionId, epoch: input.epoch, control: true) {
          try execute()
        }
      }
      return try execute()
    }
    emit?("dialog", ["tabId": answered.tabId, "documentId": answered.documentId, "dialog": NSNull(), "dialogId": answered.dialogId])
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    dialog(webView, kind: "alert", message: message) { _, _ in completionHandler() }
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    dialog(webView, kind: "confirm", message: message) { accept, _ in completionHandler(accept) }
  }

  func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
    defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
    dialog(webView, kind: "prompt", message: prompt, defaultText: defaultText) { accept, text in
      completionHandler(accept ? text ?? defaultText ?? "" : nil)
    }
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    guard let tab = tabs.values.first(where: { $0.webView === webView }) else { return }
    guard let navigation, let navigationId = tab.navigations.current(navigation) else { return }
    do { try stores.markInitialized(tab.storeHandle) }
    catch { try? state.discard(tab.id); releaseView(tab.id); return }
    cancelDialog(tab)
    tab.captureGate.advance()
    tab.documentId = UUID().uuidString
    tab.secureInput = false
    tab.frameDocuments.removeAll()
    tab.readiness.commit(document: tab.documentId)
    // Provisional navigation may fail or be stopped. Only retire the previous frames on commit.
    tab.frames = tab.frames.filter { (try? tab.readiness.require(frame: $0.key)) != nil }
    tab.url = webView.url
    tab.pendingURL = nil
    tab.navigationError = nil
    resetProgress(tab)
    if let title = webView.title, !title.isEmpty { tab.lastTitle = title }
    updateHistory(tab)
    tab.revision += 1
    tab.visualViewport.removeAll()
    tab.lastBroadcastFingerprint = broadcastFingerprint(tab)
    emit?("navigationCommitted", ["tabId": tab.id, "navigationId": navigationId,
      "documentId": tab.documentId, "url": webView.url?.absoluteString ?? "about:blank", "state": "committed"])
    changed(tab)
    signalReady(tab)
    emit?("documentChanged", ["tabId": tab.id, "documentId": tab.documentId,
      "frames": tab.frameDocuments.map { ["frameId": $0.key, "documentId": $0.value] }])
  }

  func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    if let tab = tabs.values.first(where: { $0.webView === webView }) {
      guard let navigation, let id = tab.navigations.started(navigation, id: UUID().uuidString) else { return }
      // Only the navigation that brings the page back returns it to where it was scrolled.
      if tab.pendingRecoveryAnchor != nil {
        if tab.recoveryNavigationId == nil { tab.recoveryNavigationId = id }
        else if tab.recoveryNavigationId != id {
          tab.recoveryNavigationId = nil
          tab.pendingRecoveryAnchor = nil
        }
      }
      tab.navigatingId = id
      tab.navigationError = nil
      resetProgress(tab)
      tab.pendingURL = webView.url?.absoluteString ?? tab.pendingURL ?? tab.url?.absoluteString
      cancelAgent(tab)
      cancelDialog(tab)
      cancelChooser(tab)
      cancelComposition(tab)
      let pending = tab.pendingCalls.values
      tab.pendingCalls.removeAll()
      tab.callEpochs.removeAll()
      tab.callOwners.removeAll()
      for cancel in pending { cancel(BrowserRefusal.staleDocument) }
      tab.contextId = nil
      tab.readiness.provisional()
      changed(tab)
    }
  }

  /// The system takes a page's process back whenever it needs the memory, most often while nobody is
  /// looking. The view and its history outlive it, so the page simply loads again: at once in use,
  /// otherwise when it is next shown.
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    guard let tab = tabs.values.first(where: { $0.webView === webView }) else { return }
    let inUse = foreground && state.tabs[tab.id] == .live
    if inUse { preserveScroll(tab) }
    tab.url = tab.pendingURL.flatMap(URL.init(string:)) ?? webView.backForwardList.currentItem?.url ?? tab.url
    retireDocument(tab)
    tab.processGone = true
    emit?("documentChanged", ["tabId": tab.id, "documentId": NSNull(), "frames": []])
    if inUse, tab.revival.reloads(at: ProcessInfo.processInfo.systemUptime) {
      revive(tab)
      return
    }
    if inUse { tab.navigationError = BrowserNavigation.crash(returnURL(tab)?.absoluteString ?? "about:blank") }
    changed(tab)
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let tab = tabs.values.first(where: { $0.webView === message.webView }) else { return }
    guard let body = message.body as? [String: Any], let kind = body["kind"] as? String else { return }
    if kind == "viewport", message.frameInfo.isMainFrame {
      guard (try? tab.readiness.require(frame: "main")) == body["token"] as? String,
        let viewport = body["viewport"] as? [String: Double], viewport.values.allSatisfy(\.isFinite) else { return }
      tab.visualViewport = viewport
      _ = geometry(tab)
      return
    }
    if kind == "editing", message.frameInfo.isMainFrame {
      guard (try? tab.readiness.require(frame: "main")) == body["token"] as? String else { return }
      tab.contextId = UUID().uuidString
      tab.contextEpoch = gate.current
      tab.secureInput = body["secure"] as? Bool ?? true
      emit?("editing", ["tabId": tab.id, "context": ["contextId": tab.contextId!, "documentId": tab.documentId,
        "editable": body["editable"] as? Bool ?? false, "secure": tab.secureInput, "field": body["field"] ?? NSNull()]])
      return
    }
    if kind == "frameGone", !message.frameInfo.isMainFrame, let token = body["token"] as? String {
      let staleIds = tab.frames.keys.filter { frameId in
        frameId != "main" && (try? tab.readiness.require(frame: frameId)) == token
      }
      for frameId in staleIds {
        tab.frames.removeValue(forKey: frameId)
        tab.frameDocuments.removeValue(forKey: frameId)
        tab.readiness.remove(frame: frameId)
      }
      return
    }
    guard kind == "ready", let token = body["token"] as? String, token.count <= 256, tab.frames.count < 256 else { return }
    let frameId = message.frameInfo.isMainFrame ? "main" : UUID().uuidString
    tab.frames[frameId] = message.frameInfo
    tab.readiness.helper(frame: frameId, token: token)
    signalReady(tab)
    if !tab.documentId.isEmpty { emit?("documentChanged", ["tabId": tab.id, "documentId": tab.documentId,
      "frames": tab.frameDocuments.map { ["frameId": $0.key, "documentId": $0.value] }]) }
  }

}
