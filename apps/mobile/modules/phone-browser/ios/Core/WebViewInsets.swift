#if os(iOS)
import WebKit

extension WKWebView {
  /// WebKit lays out the viewport around the bars. UIKit needs the same insets to make
  /// that viewport reachable at rest, including when the document fits on one screen.
  @MainActor func setBrowserInsets(_ insets: UIEdgeInsets, refreshing: Bool) {
    let scroll = scrollView
    let previousTop = scroll.adjustedContentInset.top
    let offset = scroll.contentOffset.y
    UIView.performWithoutAnimation {
      if #available(iOS 26, *) {
        // WebKit also positions the scroll indicators inside this viewport.
        if obscuredContentInsets != insets { obscuredContentInsets = insets }
      } else if scroll.verticalScrollIndicatorInsets != insets {
        scroll.verticalScrollIndicatorInsets = insets
      }
      if scroll.contentInset != insets { scroll.contentInset = insets }
      if let pinned = ObscuredInsetPin.offset(
        previousTop: previousTop,
        nextTop: scroll.adjustedContentInset.top,
        offset: offset,
        tracking: scroll.isTracking || scroll.isDecelerating,
        refreshing: refreshing
      ) {
        scroll.contentOffset.y = pinned
      }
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
