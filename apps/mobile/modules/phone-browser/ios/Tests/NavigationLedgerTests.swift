import XCTest
@testable import PhoneBrowserCore

final class NavigationLedgerTests: XCTestCase {
  func testSupersededNavigationWithoutCallbackCanBeReleased() {
    let ledger = NavigationLedger<NSObject>()
    let fixture = NSObject()
    weak var dropped: NSObject?
    // Reading a weak key hands it to the pool, which would otherwise keep it past the assertion.
    autoreleasepool {
      let blank = NSObject()
      dropped = blank
      ledger.submit(blank, id: "blank")
      ledger.submit(fixture, id: "fixture")
    }
    XCTAssertNil(dropped)
    ledger.finish(fixture)
    XCTAssertEqual(ledger.started(NSObject(), id: "link"), "link")
  }

  func testStopAndLateFailureAreNotNavigationFailures() {
    let ledger = NavigationLedger<NSObject>()
    let first = NSObject(), second = NSObject()
    ledger.submit(first, id: "one")
    ledger.stop()
    XCTAssertNil(ledger.started(first, id: "late"))
    XCTAssertNil(ledger.current(first))
    ledger.submit(second, id: "two")
    ledger.finish(first)
    XCTAssertEqual(ledger.current(second), "two")
    XCTAssertNil(BrowserNavigation.failureKind(NSError(domain: NSURLErrorDomain, code: -999)))
  }

  func testAFailedLoadSaysWhatFailedAndNeverThatThePageCrashed() {
    let address = "https://krillion.com/"
    let failure = BrowserNavigation.failure(NSError(domain: NSURLErrorDomain, code: -1003), address: address)
    XCTAssertEqual(failure?["kind"], "dns")
    XCTAssertEqual(failure?["code"], "-1003")
    XCTAssertEqual(failure?["failedUrl"], address)
    // A cancelled load, and a process that ended, are not failures of the address.
    for error in [NSError(domain: NSURLErrorDomain, code: -999), NSError(domain: "WKErrorDomain", code: 2)] {
      XCTAssertNil(BrowserNavigation.failure(error, address: address))
    }
  }

  func testWebKitPolicyInterruptionsAreCancellationsWhileRestrictionsRemainBlocked() {
    let address = "https://m.facebook.com/"
    for code in [102, 204] {
      let error = NSError(domain: "WebKitErrorDomain", code: code)
      XCTAssertNil(BrowserNavigation.failureKind(error))
      XCTAssertNil(BrowserNavigation.failure(error, address: address))
    }
    for code in [101, 103, 104, 105, 106] {
      let error = NSError(domain: "WebKitErrorDomain", code: code)
      XCTAssertEqual(BrowserNavigation.failureKind(error), "blocked")
      XCTAssertEqual(BrowserNavigation.failure(error, address: address)?["kind"], "blocked")
    }
    XCTAssertEqual(BrowserNavigation.failureKind(NSError(domain: "WKErrorDomain", code: 102)), "unknown")
    XCTAssertEqual(BrowserNavigation.failureKind(NSError(domain: "WebKitErrorDomain", code: 100)), "unknown")
  }

  func testAllowsPopupURLMatchesInPagePolicy() {
    XCTAssertTrue(BrowserNavigation.allowsPopupURL(nil))
    XCTAssertTrue(BrowserNavigation.allowsPopupURL(URL(string: "https://m.facebook.com/")))
    XCTAssertTrue(BrowserNavigation.allowsPopupURL(URL(string: "http://example.com/path")))
    XCTAssertTrue(BrowserNavigation.allowsPopupURL(URL(string: "about:blank")))
    XCTAssertTrue(BrowserNavigation.allowsPopupURL(URL(string: "blob:https://example.com/123")))
    XCTAssertFalse(BrowserNavigation.allowsPopupURL(URL(string: "https://user:pass@example.com/")))
    XCTAssertFalse(BrowserNavigation.allowsPopupURL(URL(string: "fb://profile/123")))
    XCTAssertFalse(BrowserNavigation.allowsPopupURL(URL(string: "mailto:hello@example.com")))
    XCTAssertFalse(BrowserNavigation.allowsPopupURL(URL(string: "tel:+15551234567")))
    XCTAssertFalse(BrowserNavigation.allowsPopupURL(URL(string: "sms:+15551234567")))
    XCTAssertFalse(BrowserNavigation.allowsPopupURL(URL(string: "javascript:void(0)")))
  }

  func testShouldDownloadResponseHonorsContentDispositionAttachment() {
    XCTAssertTrue(BrowserNavigation.shouldDownloadResponse(canShowMIMEType: false, contentDisposition: nil))
    XCTAssertFalse(BrowserNavigation.shouldDownloadResponse(canShowMIMEType: true, contentDisposition: nil))
    XCTAssertFalse(BrowserNavigation.shouldDownloadResponse(canShowMIMEType: true, contentDisposition: "inline; filename=\"note.txt\""))
    XCTAssertTrue(BrowserNavigation.shouldDownloadResponse(canShowMIMEType: true, contentDisposition: "attachment; filename=\"note.txt\""))
    XCTAssertTrue(BrowserNavigation.shouldDownloadResponse(canShowMIMEType: true, contentDisposition: "  ATTACHMENT ; filename=\"report.csv\""))
  }

  func testFailureKindsAndBoundedHistory() {
    for (kind, codes) in ["dns": [-1003, -1006], "offline": [-1009, -1005, -1020],
      "timeout": [-1001], "connection-refused": [-1004], "tls": Array(-1206 ... -1200)] {
      for code in codes {
        XCTAssertEqual(BrowserNavigation.failureKind(NSError(domain: NSURLErrorDomain, code: code)), kind)
      }
    }
    XCTAssertEqual(BrowserNavigation.historyWindow(index: 0, count: 3), 0..<3)
    XCTAssertEqual(BrowserNavigation.historyWindow(index: 60, count: 120), 35..<85)
    XCTAssertEqual(BrowserNavigation.historyWindow(index: 119, count: 120), 70..<120)
  }

  func testSupersededNavigationCannotCommitOrFailTheNewRequest() {
    let ledger = NavigationLedger<NSObject>()
    let first = NSMutableString(string: "same"), second = NSMutableString(string: "same")
    ledger.submit(first, id: "first")
    XCTAssertEqual(ledger.started(first, id: "generated"), "first")
    ledger.submit(second, id: "second")
    XCTAssertNil(ledger.current(first), "Late cancellation must not be attributed to the new navigation")
    XCTAssertNil(ledger.started(first, id: "late-start"))
    ledger.finish(first)
    XCTAssertEqual(ledger.current(second), "second")
    ledger.finish(second)
    XCTAssertNil(ledger.current(second))
    XCTAssertEqual(ledger.started(NSObject(), id: "person-link"), "person-link")
  }

  func testProgressCoalescerThrottlesIntermediatesAndEmitsBoundariesImmediately() {
    var coalescer = ProgressCoalescer(minInterval: 0.055)
    // First sample emits immediately.
    XCTAssertEqual(coalescer.evaluate(raw: 0.0, now: 1.000), .emit(0.0))
    // Identical or sub-1% noise is dropped.
    XCTAssertEqual(coalescer.evaluate(raw: 0.002, now: 1.010), .drop)
    // Intermediate tick inside throttle window is deferred with remaining delay.
    if case .delayed(let delay) = coalescer.evaluate(raw: 0.25, now: 1.020) {
      XCTAssertEqual(delay, 0.035, accuracy: 0.001)
    } else {
      XCTFail("Expected delayed decision")
    }
    // Trailing flush emits latest quantized progress and updates window.
    XCTAssertEqual(coalescer.flush(raw: 0.37, now: 1.055), 0.37)
    XCTAssertNil(coalescer.flush(raw: 0.37, now: 1.060))
    // Completion boundary (1.0) emits immediately even inside the throttle window.
    XCTAssertEqual(coalescer.evaluate(raw: 1.0, now: 1.070), .emit(1.0))
    XCTAssertEqual(coalescer.evaluate(raw: 1.0, now: 1.080), .drop)
    // Reset allows the next navigation to emit immediately again.
    coalescer.reset()
    XCTAssertEqual(coalescer.evaluate(raw: 0.1, now: 1.085), .emit(0.1))
    // Remaining delay is always non-negative.
    if case .delayed(let delay) = coalescer.evaluate(raw: 0.2, now: 1.085 + 0.0549999999999999) {
      XCTAssertGreaterThanOrEqual(delay, 0)
    } else {
      XCTFail("Expected non-negative delayed decision")
    }
  }

  func testTabBroadcastFingerprintAndHistoryKeyDetectMeaningfulChangesOnly() {
    let base = TabBroadcastFingerprint(
      generation: 1, documentId: "doc-1", geometryRevision: 2, captureRevision: 0,
      title: "Home", url: "https://example.com/", loading: true, navigationError: nil,
      pendingURL: nil, progress: 0.251, historyVersion: 1, residency: "live",
      canGoBack: false, canGoForward: false, width: 390, height: 844
    )
    let identical = TabBroadcastFingerprint(
      generation: 1, documentId: "doc-1", geometryRevision: 2, captureRevision: 0,
      title: "Home", url: "https://example.com/", loading: true, navigationError: nil,
      pendingURL: nil, progress: 0.254, historyVersion: 1, residency: "live",
      canGoBack: false, canGoForward: false, width: 390, height: 844
    )
    let progressed = TabBroadcastFingerprint(
      generation: 1, documentId: "doc-1", geometryRevision: 2, captureRevision: 0,
      title: "Home", url: "https://example.com/", loading: true, navigationError: nil,
      pendingURL: nil, progress: 0.26, historyVersion: 1, residency: "live",
      canGoBack: false, canGoForward: false, width: 390, height: 844
    )
    XCTAssertEqual(base, identical)
    XCTAssertNotEqual(base, progressed)

    let h1 = HistorySnapshotKey(index: 0, entries: [HistoryEntryKey(index: 0, url: "https://a.test/", title: "A")])
    let h2 = HistorySnapshotKey(index: 0, entries: [HistoryEntryKey(index: 0, url: "https://a.test/", title: "A")])
    let h3 = HistorySnapshotKey(index: 0, entries: [HistoryEntryKey(index: 0, url: "https://a.test/", title: "Updated")])
    XCTAssertEqual(h1, h2)
    XCTAssertNotEqual(h1, h3)
  }
}
