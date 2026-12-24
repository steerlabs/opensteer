#if os(iOS)
import WebKit
import XCTest
@testable import PhoneBrowserCore

@MainActor final class WebViewInsetsTests: XCTestCase {
  private let bars = UIEdgeInsets(top: 82, left: 0, bottom: 20, right: 0)

  private let room = CGRect(x: 0, y: 0, width: 669, height: 951)

  private func makePage(clearOf bars: UIEdgeInsets? = nil) -> WKWebView {
    let bars = bars ?? self.bars
    let web = WKWebView(frame: WKWebView.pageFrame(in: room, clearOf: bars))
    web.scrollView.contentInsetAdjustmentBehavior = .never
    web.setBrowserInsets(bars, refreshing: false)
    return web
  }

  /// Before iOS 26 the view stands between the bars, and there is no room of theirs to keep clear.
  private func makePageUnderBars() throws -> WKWebView {
    try XCTSkipUnless(WKWebView.runsUnderBars, "The page stands between the bars here.")
    return makePage()
  }

  func testReturningToTheFirstLineStopsBelowTheBar() throws {
    let web = try makePageUnderBars()
    let scroll = web.scrollView
    scroll.contentSize = CGSize(width: web.bounds.width, height: 4000)
    scroll.contentOffset.y = 400
    scroll.scrollRectToVisible(CGRect(x: 0, y: 0, width: 1, height: 1), animated: false)
    XCTAssertEqual(scroll.contentOffset.y, -bars.top)
    XCTAssertEqual(scroll.contentOffset.y + scroll.adjustedContentInset.top, 0)
  }

  func testScreenHeightPageFitsBetweenTheBarsAndClearsInsetsOnRelease() throws {
    let web = try makePageUnderBars()
    let scroll = web.scrollView
    XCTAssertEqual(scroll.adjustedContentInset, bars)
    XCTAssertEqual(scroll.contentOffset.y, -bars.top)
    if #available(iOS 26, *) { XCTAssertEqual(web.obscuredContentInsets, bars) }
    XCTAssertEqual(scroll.verticalScrollIndicatorInsets, .zero)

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

  func testAPageAtItsLeftEdgeStaysThereAsTheRoomBesideItChanges() throws {
    let web = try makePageUnderBars()
    let scroll = web.scrollView
    let left = UIEdgeInsets(top: 82, left: 84, bottom: 20, right: 0)
    web.setBrowserInsets(left, refreshing: false)
    XCTAssertEqual(scroll.contentOffset, CGPoint(x: -84, y: -82))
    if #available(iOS 26, *) { XCTAssertEqual(web.obscuredContentInsets, left) }
    // The bar on the other side takes room there, and the page goes back to its own edge.
    web.setBrowserInsets(UIEdgeInsets(top: 82, left: 0, bottom: 20, right: 84), refreshing: false)
    XCTAssertEqual(scroll.contentOffset, CGPoint(x: 0, y: -82))
  }

  /// What an agent and another screen see is the page's own viewport: a place in that picture is that
  /// point of the page, and a part read from the page is that part of the picture, wherever the page
  /// is scrolled, zoomed in, or laid out wider than the phone.
  func testThePictureOfAPageIsItsOwnViewport() async throws {
    try await expectViewport()
  }

  /// As before iOS 26, where the view stands between the bars instead.
  func testThePictureOfAPageThatStandsBetweenTheBarsIsItsOwnViewport() async throws {
    let runs = WKWebView.runsUnderBars
    WKWebView.runsUnderBars = false
    defer { WKWebView.runsUnderBars = runs }
    try await expectViewport()
  }

  private func expectViewport() async throws {
    let bars = UIEdgeInsets(top: 82, left: 84, bottom: 20, right: 0)
    let between = room.inset(by: bars)
    for layout in ["width=device-width", "width=980"] {
      let web = makePage(clearOf: bars)
      let window = UIWindow(frame: room)
      window.addSubview(web)
      window.isHidden = false
      let loaded = expectation(description: "the page is drawn")
      let delegate = Loaded { loaded.fulfill() }
      web.navigationDelegate = delegate
      web.loadHTMLString(
        "<meta name=viewport content='\(layout)'><body style='margin:0;background:#fff;height:4000px'>"
          + "<i style='position:absolute;left:60px;top:500px;width:90px;height:40px;background:#00f'></i>", baseURL: nil)
      await fulfillment(of: [loaded], timeout: 10)

      XCTAssertEqual(web.convert(web.pageBounds, to: window), between)
      if WKWebView.runsUnderBars {
        XCTAssertEqual(web.cardBounds, CGRect(x: 84, y: 0, width: between.width, height: 951))
      } else {
        XCTAssertEqual(web.cardBounds, web.bounds)
      }
      try await expectPicture(of: web, "\(layout) at rest")
      let scroll = web.scrollView
      scroll.setContentOffset(CGPoint(x: -scroll.adjustedContentInset.left, y: 90), animated: false)
      try await expectPicture(of: web, "\(layout) scrolled")
      scroll.setZoomScale(scroll.zoomScale * 1.5, animated: false)
      scroll.setContentOffset(CGPoint(x: -60, y: 400 * scroll.zoomScale), animated: false)
      try await expectPicture(of: web, "\(layout) zoomed in")
    }
  }

  private func expectPicture(of web: WKWebView, _ state: String) async throws {
    try await Task.sleep(nanoseconds: 500_000_000)
    let read = "(()=>{const r=document.querySelector('i').getBoundingClientRect();return [innerWidth,innerHeight,r.x,r.y,r.width,r.height]})()"
    let answer = try await web.evaluateJavaScript(read)
    let page = try XCTUnwrap(answer as? [Double])
    XCTAssertEqual(web.pageSize.width, page[0], accuracy: 1, state)
    XCTAssertEqual(web.pageSize.height, page[1], accuracy: 1, state)
    // The whole viewport as the page rounds it is never refused.
    XCTAssertNotNil(web.viewRect(ofPageRect: CGRect(x: 0, y: 0, width: page[0], height: page[1])), state)

    let block = CGRect(x: page[2], y: page[3], width: page[4], height: page[5])
    // Where the scroll view draws the block is where its picture is taken.
    let seen = try XCTUnwrap(web.viewRect(ofPageRect: block), state)
    let (zoom, offset) = (web.scrollView.zoomScale, web.scrollView.contentOffset)
    XCTAssertEqual(seen.minX, 60 * zoom - offset.x, accuracy: 1, state)
    XCTAssertEqual(seen.minY, 500 * zoom - offset.y, accuracy: 1, state)
    XCTAssertEqual(seen.width, 90 * zoom, accuracy: 1, state)
    XCTAssertEqual(seen.height, 40 * zoom, accuracy: 1, state)

    let place = web.picturePlace(ofPagePoint: CGPoint(x: block.midX, y: block.midY))
    let point = web.pagePoint(x: try XCTUnwrap(place["x"]), y: try XCTUnwrap(place["y"]))
    let hit = try await web.evaluateJavaScript("document.elementFromPoint(\(point.x), \(point.y)).tagName")
    XCTAssertEqual(hit as? String, "I", state)
    // A finger on the same spot of the view is the same place.
    let touched = web.picturePlace(ofViewPoint: CGPoint(x: seen.midX, y: seen.midY))
    XCTAssertEqual(try XCTUnwrap(touched["x"]), try XCTUnwrap(place["x"]), accuracy: 0.001, state)
    XCTAssertEqual(try XCTUnwrap(touched["y"]), try XCTUnwrap(place["y"]), accuracy: 0.001, state)
  }

  func testAPartOfThePageThatIsNotOnScreenHasNoPicture() {
    let web = makePage()
    for rect in [CGRect(x: 0, y: 800, width: 100, height: 100), CGRect(x: -20, y: 0, width: 50, height: 50), .zero,
      CGRect(x: CGFloat.nan, y: 0, width: 10, height: 10)] {
      XCTAssertNil(web.viewRect(ofPageRect: rect))
    }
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
