#if os(iOS)
import WebKit

extension WKWebView {
  /// The page as anyone but the person holding the phone knows it: its picture, its size and every
  /// point in it. The strips beside it (iPhone Duo's rail, a landscape cutout) are only this
  /// phone's, so an agent and another screen never see or count them.
  @MainActor var pageBounds: CGRect {
    let inset = scrollView.adjustedContentInset
    return bounds.inset(by: UIEdgeInsets(top: 0, left: inset.left, bottom: 0, right: inset.right))
  }

  /// A place in the page's picture, from 0 to 1, as a point of the page, whose first line stands
  /// under what covers the picture's top; and back.
  @MainActor func pagePoint(x: Double, y: Double) -> CGPoint {
    CGPoint(x: x * pageBounds.width, y: y * pageBounds.height - scrollView.adjustedContentInset.top)
  }

  @MainActor func picturePlace(ofPagePoint point: CGPoint) -> [String: Double] {
    picturePlace(ofViewPoint: CGPoint(x: point.x + pageBounds.minX, y: point.y + scrollView.adjustedContentInset.top))
  }

  @MainActor func picturePlace(ofViewPoint point: CGPoint) -> [String: Double] {
    let page = pageBounds
    guard page.width > 0, page.height > 0 else { return [:] }
    return ["x": max(0, min(1, (point.x - page.minX) / page.width)), "y": max(0, min(1, point.y / page.height))]
  }

  /// WebKit lays out the viewport around the bars. UIKit needs the same insets to make
  /// that viewport reachable at rest, including when the document fits on one screen. Beside
  /// iPhone Duo's vertical bar WebKit paints the page's own background under it, as Safari does.
  @MainActor func setBrowserInsets(_ insets: UIEdgeInsets, refreshing: Bool) {
    let scroll = scrollView
    let previous = scroll.adjustedContentInset
    let offset = scroll.contentOffset
    UIView.performWithoutAnimation {
      if #available(iOS 26, *) {
        // WebKit also positions the scroll indicators inside this viewport.
        if obscuredContentInsets != insets { obscuredContentInsets = insets }
      } else if scroll.verticalScrollIndicatorInsets != insets {
        scroll.verticalScrollIndicatorInsets = insets
      }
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
    if #available(iOS 26, *) {
      scroll.topEdgeEffect.style = .soft
      scroll.topEdgeEffect.isHidden = insets.top == 0
      scroll.bottomEdgeEffect.style = .soft
      scroll.bottomEdgeEffect.isHidden = insets.bottom == 0
      scroll.leftEdgeEffect.isHidden = true
      scroll.rightEdgeEffect.isHidden = true
    }
  }
}
#endif
