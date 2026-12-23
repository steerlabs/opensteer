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

  /// A block fixed to the page's own corner, found by a place in the picture an agent or another
  /// screen has of the page, which leaves out the strip beside it.
  func testAPlaceInThePagesPictureIsThatPointOfThePage() async throws {
    let web = makePage()
    web.setBrowserInsets(UIEdgeInsets(top: 82, left: 84, bottom: 20, right: 0), refreshing: false)
    let window = UIWindow(frame: web.bounds)
    window.addSubview(web)
    window.isHidden = false
    let loaded = expectation(description: "the page is drawn")
    let delegate = Loaded { loaded.fulfill() }
    web.navigationDelegate = delegate
    web.loadHTMLString(
      "<meta name=viewport content='width=device-width'><body style='margin:0;background:#fff'>"
        + "<i style='position:fixed;left:0;top:0;width:100px;height:100px;background:#f00'></i>", baseURL: nil)
    await fulfillment(of: [loaded], timeout: 10)

    XCTAssertEqual(web.pageBounds, CGRect(x: 84, y: 0, width: 669 - 84, height: 951))
    // The block's middle, seen in the picture, is its middle in the page, and back.
    let place = web.picturePlace(ofPagePoint: CGPoint(x: 50, y: 50))
    XCTAssertEqual(try XCTUnwrap(place["x"]) * 585, 50, accuracy: 0.5)
    XCTAssertEqual(try XCTUnwrap(place["y"]) * 951, 132, accuracy: 0.5)
    let point = web.pagePoint(x: try XCTUnwrap(place["x"]), y: try XCTUnwrap(place["y"]))
    XCTAssertEqual(point.x, 50, accuracy: 0.01)
    XCTAssertEqual(point.y, 50, accuracy: 0.01)
    let hit = try await web.evaluateJavaScript("document.elementFromPoint(\(point.x), \(point.y)).tagName")
    XCTAssertEqual(hit as? String, "I")
    // A finger on the same spot of the view is the same place.
    XCTAssertEqual(web.picturePlace(ofViewPoint: CGPoint(x: 84 + 50, y: 132)), place)
  }
}

private final class Loaded: NSObject, WKNavigationDelegate {
  private let done: () -> Void
  init(_ done: @escaping () -> Void) { self.done = done }
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    webView.evaluateJavaScript("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))") { _, _ in self.done() }
  }
}
#endif
