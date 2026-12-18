import ExpoModulesCore
import UIKit

/// Reports UIKit geometry in the observing view's coordinate space, including
/// iOS 27.1+ vertical bar placement, vertical and bottom bar insets (for iPhone Duo alignment),
/// hinge presence, horizontal size class, safe-area insets, and active reserved regions.
final class LayoutMetricsView: ExpoView {
  let onMetricsChange = EventDispatcher()
  private var lastMetrics: NSDictionary?
  private var hasHinge: Bool? = false

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    if #available(iOS 17.0, *) {
      registerForTraitChanges([UITraitHorizontalSizeClass.self, UITraitVerticalSizeClass.self]) {
        (view: LayoutMetricsView, _: UITraitCollection) in
        view.publishMetrics()
      }
    }
    // The hinge, vertical-bar, and bar-inset APIs ship in the iOS 27.1 SDK (UIKit 9127.0.85).
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      hasHinge = nil
      addInteraction(UIHingeInteraction { [weak self] _, update in
        guard let self, self.window != nil else { return }
        let detected = self.hasHinge == true || update.hinge != nil
        guard self.hasHinge != detected else { return }
        self.hasHinge = detected
        self.publishMetrics()
      })
      registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) {
        (view: LayoutMetricsView, _: UITraitCollection) in
        view.publishMetrics()
      }
    }
    #endif
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    lastMetrics = nil
    assumeNoHingeIfSilent()
    publishMetrics()
  }

  private func assumeNoHingeIfSilent() {
    guard window != nil, hasHinge == nil else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
      guard let self, self.window != nil, self.hasHinge == nil else { return }
      self.hasHinge = false
      self.publishMetrics()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    publishMetrics()
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    publishMetrics()
  }

  private func publishMetrics() {
    guard window != nil, bounds.width > 0, bounds.height > 0 else { return }
    let side = BarRegions.verticalBarSide(of: self)
    if side != nil, hasHinge != true {
      hasHinge = true
    }
    guard let hasHinge else { return }
    let verticalBarEdge = side?.rawValue ?? "none"
    var regions: [[String: Any]] = []
    let bottomBarInset = BarRegions.bottom(of: self)
    let topBarInsets = BarRegions.top(of: self)
    let verticalBarInset = BarRegions.verticalBar(of: self)
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      for kind in [UIView.ReservedRegion.Kind.division, .occlusion] {
        for region in reservedRegions(kind: kind) where region.isActive {
          let frame = region.frame.intersection(bounds)
          guard !frame.isNull, !frame.isEmpty else { continue }
          regions.append([
            "kind": kind == .division ? "division" : "occlusion",
            "x": frame.minX,
            "y": frame.minY,
            "width": frame.width,
            "height": frame.height,
          ])
        }
      }
    }
    #endif
    var metrics: [String: Any] = [
      "width": bounds.width,
      "height": bounds.height,
      "hasHinge": hasHinge,
      "horizontalSizeClass": traitCollection.horizontalSizeClass == .regular ? "regular" : "compact",
      "verticalBarEdge": verticalBarEdge,
      "safeArea": [
        "top": safeAreaInsets.top,
        "bottom": safeAreaInsets.bottom,
        "left": safeAreaInsets.left,
        "right": safeAreaInsets.right,
      ],
      "reservedRegions": regions,
    ]
    if let bottomBarInset {
      metrics["bottomBarInset"] = bottomBarInset
    }
    if let verticalBarInset {
      metrics["verticalBarInset"] = verticalBarInset
    }
    if let topBarInsets {
      metrics["topBarInsets"] = [
        "top": topBarInsets.top,
        "left": topBarInsets.left,
        "bottom": topBarInsets.bottom,
        "right": topBarInsets.right,
      ]
    }
    let next = metrics as NSDictionary
    guard lastMetrics?.isEqual(next) != true else { return }
    lastMetrics = next
    onMetricsChange(metrics)
  }
}
