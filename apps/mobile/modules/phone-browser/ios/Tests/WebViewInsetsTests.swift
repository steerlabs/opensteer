#if os(iOS)
import WebKit
import XCTest
@testable import PhoneBrowserCore

@MainActor final class WebViewInsetsTests: XCTestCase {
  private let bars = UIEdgeInsets(top: 82, left: 0, bottom: 20, right: 0)

  private func makePage() -> WKWebView {
    let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 669, height: 951))
    web.scrollView.contentInsetAdjustmentBehavior = .never
    web.setBrowserInsets(bars, refreshing: false)
    return web
  }

  func testReturningToTheFirstLineStopsBelowTheBar() {
    let web = makePage()
    let scroll = web.scrollView
    scroll.contentSize = CGSize(width: web.bounds.width, height: 4000)
    scroll.contentOffset.y = 400
    scroll.scrollRectToVisible(CGRect(x: 0, y: 0, width: 1, height: 1), animated: false)
    XCTAssertEqual(scroll.contentOffset.y, -bars.top)
    XCTAssertEqual(scroll.contentOffset.y + scroll.adjustedContentInset.top, 0)
  }

  func testScreenHeightPageFitsBetweenTheBarsAndClearsInsetsOnRelease() {
    let web = makePage()
    let scroll = web.scrollView
    XCTAssertEqual(scroll.adjustedContentInset, bars)
    XCTAssertEqual(scroll.contentOffset.y, -bars.top)
    if #available(iOS 26, *) {
      XCTAssertEqual(web.obscuredContentInsets, bars)
      XCTAssertEqual(scroll.verticalScrollIndicatorInsets, .zero)
    } else {
      XCTAssertEqual(scroll.verticalScrollIndicatorInsets, bars)
    }

    let height = web.bounds.height - bars.top - bars.bottom
    scroll.contentSize = CGSize(width: web.bounds.width, height: height)
    scroll.scrollRectToVisible(CGRect(x: 0, y: height - 1, width: 1, height: 1), animated: false)
    XCTAssertEqual(scroll.contentOffset.y, -bars.top)

    web.setBrowserInsets(.zero, refreshing: false)
    XCTAssertEqual(scroll.adjustedContentInset, .zero)
    XCTAssertEqual(scroll.verticalScrollIndicatorInsets, .zero)
    XCTAssertEqual(scroll.contentOffset.y, 0)
    if #available(iOS 26, *) { XCTAssertEqual(web.obscuredContentInsets, .zero) }
  }

  func testAPageAtItsLeftEdgeStaysThereAsTheRoomBesideItChanges() {
    let web = makePage()
    let scroll = web.scrollView
    let left = UIEdgeInsets(top: 82, left: 84, bottom: 20, right: 0)
    web.setBrowserInsets(left, refreshing: false)
    XCTAssertEqual(scroll.contentOffset, CGPoint(x: -84, y: -82))
    if #available(iOS 26, *) { XCTAssertEqual(web.obscuredContentInsets, left) }
    // The bar on the other side takes room there, and the page goes back to its own edge.
    web.setBrowserInsets(UIEdgeInsets(top: 82, left: 0, bottom: 20, right: 84), refreshing: false)
    XCTAssertEqual(scroll.contentOffset, CGPoint(x: 0, y: -82))
  }
}
#endif
