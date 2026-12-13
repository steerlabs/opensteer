import ExpoModulesCore
import WebKit

final class BrowserPersonGesture: UIGestureRecognizer {
  private let began: (CGPoint) -> Void
  init(began: @escaping (CGPoint) -> Void) {
    self.began = began
    super.init(target: nil, action: nil)
    cancelsTouchesInView = false
    delaysTouchesBegan = false
    delaysTouchesEnded = false
  }
  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    if let touch = touches.first { began(touch.location(in: view)) }
    state = .failed
  }
}

final class BrowserWebView: WKWebView {
  var geometryChanged: (() -> Void)?
  override func layoutSubviews() { super.layoutSubviews(); geometryChanged?() }
}

extension WKWebView {
  /// Effective content insets shared across scroll pinning, normalized page scroll events,
  /// recovery anchors, and reported geometry on both iOS 26+ (`obscuredContentInsets`) and pre-26.
  @MainActor var effectiveContentInsets: UIEdgeInsets {
    let scrollInset = scrollView.adjustedContentInset
    if #available(iOS 26, *) {
      let obscured = obscuredContentInsets
      return UIEdgeInsets(
        top: max(scrollInset.top, obscured.top),
        left: max(scrollInset.left, obscured.left),
        bottom: max(scrollInset.bottom, obscured.bottom),
        right: max(scrollInset.right, obscured.right)
      )
    }
    return scrollInset
  }
}

private final class KeyboardObserverBag: @unchecked Sendable {
  private var tokens: [NSObjectProtocol] = []
  func add(_ token: NSObjectProtocol) { tokens.append(token) }
  deinit {
    for token in tokens { NotificationCenter.default.removeObserver(token) }
  }
}

private struct ScrollSample: Equatable {
  let y: Int
  let end: Int
  let person: Bool
}

final class PhoneBrowserHostView: ExpoView {
  let onReady = EventDispatcher()
  let onPageScroll = EventDispatcher()
  private var announced = false
  private var laidOut = CGSize.zero
  private var keyboardVisible = false
  private var keyboardFrameInScreen = CGRect.zero
  private let keyboardObserverBag = KeyboardObserverBag()
  /// The page's own controls float over these edges: the page lays out clear of them and keeps its size.
  var barInsets: UIEdgeInsets? { didSet { if barInsets != oldValue { applyInsets() } } }
  /// Pull to refresh, and edge swipes through the page's history.
  var pageGestures = false { didSet { if pageGestures != oldValue { applyGestures() } } }
  var pageScroll = false { didSet { if pageScroll != oldValue { applyScrollWatch() } } }
  private weak var page: WKWebView?
  private var loadingObservation: NSKeyValueObservation?
  private var scrollObservation: NSKeyValueObservation?
  private var lastScroll: ScrollSample?
  private var refreshing = false
  private var insetsPending = false
  private lazy var refresh: UIRefreshControl = {
    let control = UIRefreshControl()
    control.addTarget(self, action: #selector(pulled), for: .valueChanged)
    return control
  }()
  var hostId = "" {
    didSet {
      if #available(iOS 17, *) {
        if !oldValue.isEmpty, PhoneBrowserPool.shared.hosts.object(forKey: oldValue as NSString) === self {
          PhoneBrowserPool.shared.hosts.removeObject(forKey: oldValue as NSString)
        }
        if !hostId.isEmpty {
          PhoneBrowserPool.shared.hosts.setObject(self, forKey: hostId as NSString)
        }
      }
    }
  }
  /// Set by the pool exactly while one of its pages is presented here. WebKit may move the page
  /// into its own container for a back swipe; that is not the page leaving.
  var tabId: String? { didSet { attach() } }

  func isPresenting(_ view: WKWebView) -> Bool {
    page === view && view.superview === self
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    keyboardObserverBag.add(
      NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { [weak self] notification in
        MainActor.assumeIsolated {
          guard let self else { return }
          let endFrame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect ?? .zero
          self.keyboardFrameInScreen = endFrame
          self.keyboardVisible = endFrame.height > 0
        }
      }
    )
    keyboardObserverBag.add(
      NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillHideNotification, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated {
          guard let self else { return }
          self.keyboardVisible = false
          self.keyboardFrameInScreen = .zero
          self.setNeedsLayout()
        }
      }
    )
  }

  private func isKeyboardOverlapping(previousHeight: CGFloat) -> Bool {
    guard keyboardVisible, !keyboardFrameInScreen.isEmpty, let window else { return false }
    let keyboardInWindow = window.convert(keyboardFrameInScreen, from: nil)
    guard keyboardInWindow.height > 0, keyboardInWindow.minY < window.bounds.maxY else { return false }
    let hostInWindow = convert(bounds, to: window)
    let spanHeight = max(hostInWindow.height, previousHeight)
    let hostSpan = CGRect(x: hostInWindow.minX, y: hostInWindow.minY, width: hostInWindow.width, height: spanHeight)
    let overlap = hostSpan.intersection(keyboardInWindow)
    return !overlap.isNull && overlap.height > 0
  }

  override func willMove(toWindow newWindow: UIWindow?) {
    if newWindow == nil { announced = false }
    if newWindow == nil, window != nil, let tabId, #available(iOS 17, *),
      PhoneBrowserPool.shared.tabs[tabId]?.webView?.superview === self {
      let pool = PhoneBrowserPool.shared
      if let tab = pool.tabs[tabId], let view = tab.webView {
        do {
          try pool.parkView(tab)
        } catch {
          tab.mountedInteractive = false
          tab.mountedHostId = nil
          pool.cancelDialog(tab)
          pool.cancelChooser(tab)
          view.removeFromSuperview()
          for released in (try? pool.state.suspend(tabId)) ?? [] { pool.releaseView(released) }
          pool.changed(tab)
        }
      }
    }
    super.willMove(toWindow: newWindow)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    // Ordinary layout changes (including Split View, Slide Over, or paired Thread pane height reductions)
    // resize the page; only skip a same-width height reduction while the keyboard overlaps the host.
    let before = laidOut
    let keyboardOverlapping = isKeyboardOverlapping(previousHeight: before.height)
    laidOut = bounds.size
    if let web = page, web.superview === self,
      HostLayoutResizePolicy.shouldResizeWebView(
        previousWidth: before.width,
        previousHeight: before.height,
        nextWidth: bounds.width,
        nextHeight: bounds.height,
        keyboardOverlapping: keyboardOverlapping
      ) {
      web.frame = bounds
    }
    if insetsPending, let web = page, web.superview === self {
      applyInsets()
    }
    if !announced, window != nil, bounds.width > 0, bounds.height > 0 {
      announced = true
      onReady(["hostId": hostId])
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    setNeedsLayout()
  }

  private func attach() {
    var next: WKWebView?
    if #available(iOS 17, *), let tabId { next = PhoneBrowserPool.shared.tabs[tabId]?.webView }
    if let web = page, web !== next { release(web) }
    if let next, #available(iOS 17, *) {
      for case let other as PhoneBrowserHostView in PhoneBrowserPool.shared.hosts.objectEnumerator()?.allObjects ?? []
      where other !== self && other.page === next { other.detachOwnership() }
    }
    page = next
    attachPage()
  }

  /// Drops this host's observations when another host takes ownership of the same WKWebView
  /// without disturbing the newly attached owner's insets or refresh control.
  private func detachOwnership() {
    loadingObservation = nil
    scrollObservation = nil
    lastScroll = nil
    refreshing = false
    insetsPending = false
    page = nil
  }

  private func attachPage() {
    guard page != nil else { return }
    applyGestures()
    applyScrollWatch()
    applyInsets()
  }

  private func applyInsets() {
    guard let web = page else {
      insetsPending = false
      return
    }
    guard web.superview === self else {
      insetsPending = true
      return
    }
    insetsPending = false
    let next = barInsets ?? .zero
    let scroll = web.scrollView
    let previousTop = Double(web.effectiveContentInsets.top)
    let currentOffset = Double(scroll.contentOffset.y)
    let activeScroll = scroll.isTracking || scroll.isDecelerating
    let isRefreshing = refreshing || refresh.isRefreshing
    UIView.performWithoutAnimation {
      if #available(iOS 26, *) {
        if web.obscuredContentInsets != next { web.obscuredContentInsets = next }
      } else {
        if scroll.contentInset != next { scroll.contentInset = next }
        if scroll.verticalScrollIndicatorInsets != next { scroll.verticalScrollIndicatorInsets = next }
      }
      let nextTop = Double(web.effectiveContentInsets.top)
      if let pinnedOffset = ObscuredInsetPin.offset(
        previousTop: previousTop,
        nextTop: nextTop,
        offset: currentOffset,
        tracking: activeScroll,
        refreshing: isRefreshing
      ) {
        scroll.contentOffset.y = CGFloat(pinnedOffset)
      }
    }
    if #available(iOS 26, *) {
      // Soft pocket only where a bar floats; extent follows the obscured inset.
      scroll.topEdgeEffect.style = .soft
      scroll.topEdgeEffect.isHidden = next.top == 0
      scroll.bottomEdgeEffect.style = .soft
      scroll.bottomEdgeEffect.isHidden = next.bottom == 0
      scroll.leftEdgeEffect.isHidden = true
      scroll.rightEdgeEffect.isHidden = true
    }
    if #available(iOS 17, *), let tabId, let tab = PhoneBrowserPool.shared.tabs[tabId], tab.webView === web {
      _ = PhoneBrowserPool.shared.geometry(tab)
    }
  }

  private func applyGestures() {
    guard let web = page else { return }
    web.allowsBackForwardNavigationGestures = pageGestures
    if pageGestures {
      if web.scrollView.refreshControl !== refresh {
        web.scrollView.refreshControl = refresh
      }
      if loadingObservation == nil {
        loadingObservation = web.observe(\.isLoading) { [weak self] web, _ in
          MainActor.assumeIsolated { self?.loaded(web) }
        }
      }
    } else {
      loadingObservation = nil
      if web.scrollView.refreshControl === refresh {
        refresh.endRefreshing()
        web.scrollView.refreshControl = nil
      }
      refreshing = false
    }
  }

  private func applyScrollWatch() {
    guard let web = page else { return }
    if pageScroll {
      if scrollObservation == nil {
        scrollObservation = web.scrollView.observe(\.contentOffset) { [weak self] scroll, _ in
          MainActor.assumeIsolated { self?.scrolled(scroll) }
        }
      }
    } else {
      scrollObservation = nil
      lastScroll = nil
    }
  }

  private func release(_ web: WKWebView) {
    loadingObservation = nil
    scrollObservation = nil
    lastScroll = nil
    insetsPending = false
    if #available(iOS 26, *) {
      web.obscuredContentInsets = .zero
      web.scrollView.topEdgeEffect.isHidden = true
      web.scrollView.bottomEdgeEffect.isHidden = true
    } else {
      web.scrollView.contentInset = .zero
      web.scrollView.verticalScrollIndicatorInsets = .zero
    }
    web.allowsBackForwardNavigationGestures = false
    if web.scrollView.refreshControl === refresh {
      refresh.endRefreshing()
      web.scrollView.refreshControl = nil
    }
    refreshing = false
  }

  private func scrolled(_ scroll: UIScrollView) {
    let inset = page?.effectiveContentInsets ?? scroll.adjustedContentInset
    let y = Double(scroll.contentOffset.y + inset.top)
    let end = Double(max(0, scroll.contentSize.height + inset.top + inset.bottom - scroll.bounds.height))
    let person = scroll.isTracking || scroll.isDecelerating
    let sample = ScrollSample(y: Int(y.rounded()), end: Int(end.rounded()), person: person)
    if sample == lastScroll { return }
    lastScroll = sample
    onPageScroll(["y": y, "end": end, "person": person])
  }

  /// A pull reloads through the pool's own navigation, as Reload does, so fences and watchers see a navigation.
  @objc private func pulled() {
    guard #available(iOS 17, *), let tabId, let web = page,
      let tab = PhoneBrowserPool.shared.tabs[tabId], tab.webView === web else {
      refresh.endRefreshing()
      return
    }
    let input = BrowserNavigationInput()
    input.epoch = PhoneBrowserPool.shared.gate.current
    input.tabId = tabId
    input.kind = "reload"
    do {
      let result = try PhoneBrowserPool.shared.navigate(input)
      refreshing = result["submitted"] as? Bool == true
      if !refreshing { refresh.endRefreshing() }
    } catch { refresh.endRefreshing() }
  }

  private func loaded(_ web: WKWebView) {
    if refreshing, !web.isLoading {
      refreshing = false
      refresh.endRefreshing()
    }
  }
}

final class PhoneBrowserPictureView: ExpoView {
  private let picture = UIImageView()
  var tabId = "" {
    didSet {
      if #available(iOS 17, *) {
        picture.image = PhoneBrowserPool.shared.tabs[tabId]?.latestPicture
        PhoneBrowserPool.shared.capture.refresh()
      }
    }
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    picture.contentMode = .scaleAspectFill
    picture.clipsToBounds = true
    addSubview(picture)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    picture.frame = bounds
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if #available(iOS 17, *) {
      PhoneBrowserPool.shared.capture.pictures.add(self)
      PhoneBrowserPool.shared.capture.refresh()
    }
  }

  func draw(_ image: UIImage) {
    UIView.performWithoutAnimation { picture.image = image }
  }
}
