import UIKit

/// Where UIKit stands a system bar in `view`'s own coordinate space, as it stands its own (iOS 27.1+).
enum BarRegions {
  /// One 44pt toolbar row.
  static let topExtent: CGFloat = 44
  /// The composer capsule at the foot, level with UIKit's tab bar.
  static let bottomExtent: CGFloat = 48

  static func top(of view: UIView) -> UIEdgeInsets? {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      return view.edgeInsets(for: .bar(onEdge: UIRectEdge.top, extent: topExtent))
    }
    #endif
    return nil
  }

  static func bottom(of view: UIView) -> CGFloat? {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      return view.edgeInsets(for: .bar(onEdge: UIRectEdge.bottom, extent: bottomExtent)).bottom
    }
    #endif
    return nil
  }
}
