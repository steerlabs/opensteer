import UIKit

/// Where UIKit stands a system bar in `view`'s own coordinate space, as it stands its own (iOS 27.1+).
enum BarRegions {
  /// One 44pt toolbar row.
  static let topExtent: CGFloat = 44
  /// The composer capsule at the foot, level with UIKit's tab bar.
  static let bottomExtent: CGFloat = 48
  /// An upright capsule in the vertical bar's column, as wide as UIKit's own there.
  static let sideExtent: CGFloat = 48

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

  /// From the vertical bar's screen edge to the near side of a capsule standing in it; nil where
  /// there is no vertical bar. UIKit answers for either side whether or not a bar stands there,
  /// and does not centre the bar in the safe area, so neither can be derived from the other.
  static func verticalBar(of view: UIView) -> CGFloat? {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      switch verticalBarSide(of: view) {
      case .left: return view.edgeInsets(for: .bar(onEdge: UIRectEdge.left, extent: sideExtent)).left
      case .right: return view.edgeInsets(for: .bar(onEdge: UIRectEdge.right, extent: sideExtent)).right
      case nil: return nil
      }
    }
    #endif
    return nil
  }

  enum Side: String { case left, right }

  /// The physical side of the vertical bar, which UIKit reports as leading or trailing.
  static func verticalBarSide(of view: UIView) -> Side? {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      let rtl = view.effectiveUserInterfaceLayoutDirection == .rightToLeft
      switch view.traitCollection.verticalBarEdge {
      case .leading: return rtl ? .right : .left
      case .trailing: return rtl ? .left : .right
      default: return nil
      }
    }
    #endif
    return nil
  }
}
