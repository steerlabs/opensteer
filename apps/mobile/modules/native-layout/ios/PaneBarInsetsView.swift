import ExpoModulesCore
import UIKit

/// Reports UIKit's top and bottom system bar regions in a single pane's own coordinate space.
/// Mounted only when the root window is in a top bar band, so side-by-side panes receive their
/// own horizontal clearance (e.g. 0 on the leading pane, status-cluster width on the trailing one).
final class PaneBarInsetsView: ExpoView {
  let onBarInsetsChange = EventDispatcher()
  /// The pane's arrangement key: a pane can move without resizing (beside a pair), which moves its bar region.
  var geometry = "" {
    didSet {
      if geometry != oldValue {
        publish()
      }
    }
  }
  private var last: NSDictionary?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    if #available(iOS 17.0, *) {
      registerForTraitChanges([UITraitHorizontalSizeClass.self, UITraitVerticalSizeClass.self]) {
        (view: PaneBarInsetsView, _: UITraitCollection) in
        view.publish()
      }
    }
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) {
        (view: PaneBarInsetsView, _: UITraitCollection) in
        view.publish()
      }
    }
    #endif
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    last = nil
    publish()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    publish()
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    publish()
  }

  private func publish() {
    guard window != nil, bounds.width > 0, bounds.height > 0, let top = BarRegions.top(of: self) else {
      return
    }
    let payload: [String: Any] = [
      "top": [
        "top": top.top,
        "left": top.left,
        "bottom": top.bottom,
        "right": top.right,
      ],
      "bottom": BarRegions.bottom(of: self) ?? NSNull(),
    ]
    let next = payload as NSDictionary
    guard last?.isEqual(next) != true else { return }
    last = next
    onBarInsetsChange(payload)
  }
}
