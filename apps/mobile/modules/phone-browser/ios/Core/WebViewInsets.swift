#if os(iOS)
import WebKit

extension WKWebView {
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
