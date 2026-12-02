import ExpoModulesCore
import UIKit

/// Binds a descendant UIScrollView to its owning UIViewController's top scroll-edge
/// tracking (`setContentScrollView(_:for:)`) and iOS 26/27 `UIScrollEdgeEffect`,
/// and widens the scroll view under iPhone Duo's vertical bar when seated flush
/// against its safe-area padding so UIKit's scroll-edge blur reaches edge to edge.
final class ScrollEdgeView: ExpoView {
  var topEffect: String = "soft" {
    didSet {
      guard oldValue != topEffect else { return }
      applyEdgeEffects()
    }
  }

  var edgeEnabled: Bool = true {
    didSet {
      guard oldValue != edgeEnabled else { return }
      if !edgeEnabled {
        detach()
      } else {
        setNeedsLayout()
      }
    }
  }

  private var scrollView: UIScrollView?
  private weak var boundViewController: UIViewController?
  private var container: UIView?
  private var content: UIView?
  private var bleed = UIEdgeInsets.zero
  private var appliedBleed = false
  private var containerClipped: Bool?
  private weak var observedWindow: UIWindow?
  private var windowTraitRegistration: AnyObject?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) {
        (view: ScrollEdgeView, _: UITraitCollection) in
        view.setNeedsLayout()
      }
    }
    #endif
  }

  deinit {
    MainActor.assumeIsolated { detach() }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    observeWindowTraits()
    if window == nil {
      detach()
    } else {
      setNeedsLayout()
    }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    setNeedsLayout()
  }

  override func didAddSubview(_ subview: UIView) {
    super.didAddSubview(subview)
    setNeedsLayout()
  }

  override func willRemoveSubview(_ subview: UIView) {
    if let scrollView, scrollView.isDescendant(of: subview) {
      detach()
    }
    super.willRemoveSubview(subview)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard edgeEnabled, window != nil, let found = findScrollView(), let parent = found.superview else {
      return
    }
    if found !== scrollView {
      detach()
      scrollView = found
      container = parent
      content = found.subviews.first { type(of: $0) == UIView.self }
    }
    bindViewControllerIfNeeded()
    applyEdgeEffects()
    bleed = verticalBarBleed()
    if content == nil { bleed.left = 0 }
    applyBleed()
  }

  private func observeWindowTraits() {
    guard observedWindow !== window else { return }
    if #available(iOS 17.0, *),
      let observedWindow,
      let registration = windowTraitRegistration as? any UITraitChangeRegistration
    {
      observedWindow.unregisterForTraitChanges(registration)
    }
    observedWindow = window
    windowTraitRegistration = nil
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *), let window {
      windowTraitRegistration = window.registerForTraitChanges(
        UITraitCollection.systemTraitsAffectingVerticalBarEdge
      ) { [weak self] (_: UIWindow, _: UITraitCollection) in
        self?.setNeedsLayout()
      }
    }
    #endif
  }

  private func bindViewControllerIfNeeded() {
    guard let scrollView else { return }
    let controller = nearestViewController()
    guard let controller else { return }
    if boundViewController !== controller {
      if let previous = boundViewController, previous.contentScrollView(for: .top) === scrollView {
        previous.setContentScrollView(nil, for: .top)
      }
      boundViewController = controller
    }
    if controller.contentScrollView(for: .top) !== scrollView {
      controller.setContentScrollView(scrollView, for: .top)
    }
    clearTransparentBarAppearance(controller)
  }

  /// `react-native-screens` v4 assigns `UIColor.clear` (non-nil) to `appearance.backgroundColor`
  /// when `headerStyle.backgroundColor === "transparent"`. On iOS 26/27 that non-nil clear color
  /// triggers a hard glass pocket + dividing line even at rest. Clearing it to `nil` lets UIKit's
  /// automatic scroll-edge blur float seamlessly over the screen's ground with zero bar seam.
  private func clearTransparentBarAppearance(_ controller: UIViewController) {
    let item = controller.navigationItem
    for appearance in [item.standardAppearance, item.compactAppearance, item.scrollEdgeAppearance] {
      guard let appearance, appearance.backgroundEffect == nil else { continue }
      if let bg = appearance.backgroundColor {
        var alpha: CGFloat = 1
        bg.getRed(nil, green: nil, blue: nil, alpha: &alpha)
        if alpha == 0 {
          appearance.backgroundColor = nil
          appearance.shadowColor = nil
        }
      }
    }
  }

  private func applyEdgeEffects() {
    guard edgeEnabled, let scrollView else { return }
    #if compiler(>=6.2)
    if #available(iOS 26.0, *) {
      switch topEffect {
      case "hidden":
        scrollView.topEdgeEffect.isHidden = true
      case "automatic":
        scrollView.topEdgeEffect.isHidden = false
        scrollView.topEdgeEffect.style = .automatic
      case "hard":
        scrollView.topEdgeEffect.isHidden = false
        scrollView.topEdgeEffect.style = .hard
      default:
        scrollView.topEdgeEffect.isHidden = false
        scrollView.topEdgeEffect.style = .soft
      }
      // Keep bottom/side edges clean so custom Liquid Glass docks never double-haze.
      scrollView.bottomEdgeEffect.isHidden = true
      scrollView.leftEdgeEffect.isHidden = true
      scrollView.rightEdgeEffect.isHidden = true
    }
    #endif
  }

  private func verticalBarBleed() -> UIEdgeInsets {
    guard let side = verticalBarSide() else { return .zero }
    var ancestor = superview
    while let view = ancestor {
      let inset = side == .left ? view.safeAreaInsets.left : view.safeAreaInsets.right
      if inset > 0 {
        let frame = convert(bounds, to: view)
        let flush = side == .left
          ? abs(frame.minX - (view.bounds.minX + inset)) < 0.5
          : abs(view.bounds.maxX - inset - frame.maxX) < 0.5
        guard flush else { return .zero }
        return side == .left
          ? UIEdgeInsets(top: 0, left: inset, bottom: 0, right: 0)
          : UIEdgeInsets(top: 0, left: 0, bottom: 0, right: inset)
      }
      ancestor = view.superview
    }
    return .zero
  }

  private enum Side { case left, right }

  private func verticalBarSide() -> Side? {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      let traits = window?.rootViewController?.traitCollection ?? traitCollection
      let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
      switch traits.verticalBarEdge {
      case .leading: return rtl ? .right : .left
      case .trailing: return rtl ? .left : .right
      default: return nil
      }
    }
    #endif
    return nil
  }

  private func applyBleed() {
    guard let scrollView, let container else { return }
    let bleeding = bleed != .zero
    guard bleeding || appliedBleed else { return }
    let frame = container.bounds.inset(
      by: UIEdgeInsets(top: 0, left: -bleed.left, bottom: 0, right: -bleed.right)
    )
    if scrollView.frame != frame {
      scrollView.frame = frame
    }
    if let content, content.bounds.origin.x != -bleed.left {
      content.bounds.origin.x = -bleed.left
    }
    if !bleeding {
      if let clipped = containerClipped {
        containerClipped = nil
        container.layer.masksToBounds = clipped
      }
    } else if container.layer.masksToBounds {
      containerClipped = containerClipped ?? true
      container.layer.masksToBounds = false
    }
    appliedBleed = bleeding
  }

  private func detach() {
    if let previous = boundViewController, let scrollView, previous.contentScrollView(for: .top) === scrollView {
      previous.setContentScrollView(nil, for: .top)
    }
    boundViewController = nil
    if scrollView != nil {
      bleed = .zero
      applyBleed()
      scrollView = nil
      container = nil
      content = nil
    }
  }

  private func nearestViewController() -> UIViewController? {
    var responder: UIResponder? = next
    while let current = responder {
      if let controller = current as? UIViewController {
        return controller
      }
      responder = current.next
    }
    return nil
  }

  private func findScrollView() -> UIScrollView? {
    var level: [UIView] = subviews
    for _ in 0..<6 {
      var next: [UIView] = []
      for view in level {
        if let scrollView = view as? UIScrollView {
          return scrollView
        }
        next.append(contentsOf: view.subviews)
      }
      level = next
    }
    return nil
  }
}
