#if os(iOS)
import WebKit

extension WKWebView {
  /// Since iOS 26 WebKit lays a page out clear of the bars over it. Before, a content inset leaves
  /// its viewport as tall as the view, and moves its first line under the bar once it is scrolled:
  /// there the view itself stands between the bars, and is the page.
  @MainActor static var runsUnderBars: Bool = {
    if #available(iOS 26, *) { return true }
    return false
  }()

  /// Where the view of a page stands in the room it has, `bars` standing over its edges.
  @MainActor static func pageFrame(in room: CGRect, clearOf bars: UIEdgeInsets) -> CGRect {
    runsUnderBars ? room : room.inset(by: bars)
  }

  /// The page's own viewport, where it stands in the view: between the bars and beside iPhone Duo's
  /// rail. An agent and another screen know the page by this alone, so a point in their picture of
  /// it is a point of the page.
  @MainActor var pageBounds: CGRect { bounds.inset(by: barInsets) }

  /// The page as its card on this phone shows it, which grows into the page: under the bars above
  /// and below it, without the strips at its sides.
  @MainActor var cardBounds: CGRect {
    bounds.inset(by: UIEdgeInsets(top: 0, left: barInsets.left, bottom: 0, right: barInsets.right))
  }

  private var zoom: CGFloat { max(scrollView.zoomScale, 0.01) }

  private var barInsets: UIEdgeInsets {
    if #available(iOS 26, *), WKWebView.runsUnderBars { return obscuredContentInsets }
    return .zero
  }

  /// The viewport as the page counts it, `innerWidth` by `innerHeight`: less of it while zoomed in,
  /// more on a page laid out wider than the phone. WebKit counts a point from what is on screen.
  @MainActor var pageSize: CGSize { CGSize(width: pageBounds.width / zoom, height: pageBounds.height / zoom) }

  /// A part of the page, as an agent reads it from the page, where it stands in the view. Null when
  /// it is not wholly on screen, but for the point the page rounds its own size by.
  @MainActor func viewRect(ofPageRect rect: CGRect) -> CGRect? {
    let page = CGRect(origin: .zero, size: pageSize)
    guard !rect.isEmpty, page.insetBy(dx: -1, dy: -1).contains(rect) else { return nil }
    let part = rect.intersection(page)
    return CGRect(x: pageBounds.minX + part.minX * zoom, y: pageBounds.minY + part.minY * zoom,
      width: part.width * zoom, height: part.height * zoom)
  }

  /// A place in the picture of the page, from 0 to 1, as a point of the page; and back.
  @MainActor func pagePoint(x: Double, y: Double) -> CGPoint {
    CGPoint(x: x * pageSize.width, y: y * pageSize.height)
  }

  @MainActor func picturePlace(ofPagePoint point: CGPoint) -> [String: Double] {
    picturePlace(ofViewPoint: CGPoint(x: pageBounds.minX + point.x * zoom, y: pageBounds.minY + point.y * zoom))
  }

  @MainActor func picturePlace(ofViewPoint point: CGPoint) -> [String: Double] {
    let page = pageBounds
    guard page.width > 0, page.height > 0 else { return [:] }
    return ["x": max(0, min(1, (point.x - page.minX) / page.width)), "y": max(0, min(1, (point.y - page.minY) / page.height))]
  }

  /// WebKit lays out the viewport around the bars. UIKit needs the same insets to make
  /// that viewport reachable at rest, including when the document fits on one screen. Beside
  /// iPhone Duo's vertical bar WebKit paints the page's own background under it, as Safari does.
  @MainActor func setBrowserInsets(_ insets: UIEdgeInsets, refreshing: Bool) {
    guard #available(iOS 26, *), WKWebView.runsUnderBars else { return }
    let scroll = scrollView
    let previous = scroll.adjustedContentInset
    let offset = scroll.contentOffset
    UIView.performWithoutAnimation {
      // WebKit also positions the scroll indicators inside this viewport.
      if obscuredContentInsets != insets { obscuredContentInsets = insets }
      if scroll.contentInset != insets { scroll.contentInset = insets }
      let pin = { (previous: CGFloat, next: CGFloat, offset: CGFloat) in
        ObscuredInsetPin.offset(
          previous: previous,
          next: next,
          offset: offset,
          tracking: scroll.isTracking || scroll.isDecelerating,
          refreshing: refreshing
        )
      }
      let adjusted = scroll.adjustedContentInset
      if let top = pin(previous.top, adjusted.top, offset.y) { scroll.contentOffset.y = top }
      if let left = pin(previous.left, adjusted.left, offset.x) { scroll.contentOffset.x = left }
    }
    scroll.topEdgeEffect.style = .soft
    scroll.topEdgeEffect.isHidden = insets.top == 0
    scroll.bottomEdgeEffect.style = .soft
    scroll.bottomEdgeEffect.isHidden = insets.bottom == 0
    scroll.leftEdgeEffect.isHidden = true
    scroll.rightEdgeEffect.isHidden = true
  }
}
#endif
