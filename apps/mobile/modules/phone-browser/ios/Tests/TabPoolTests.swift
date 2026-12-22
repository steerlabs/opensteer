import XCTest
@testable import PhoneBrowserCore

final class TabPoolTests: XCTestCase {
  func testNewDocumentCanRestRetainedWithoutALiveSlot() throws {
    var pool = TabPoolState(retainedLimit: 4)
    try pool.create("person")
    try pool.activate("person", covered: false)
    try pool.create("agent")
    try pool.activate("agent", covered: true)
    try pool.create("new")
    XCTAssertEqual(try pool.suspend("new"), [])
    XCTAssertEqual(pool.tabs["new"], .retained)
    XCTAssertEqual(pool.retained, ["new"])
    XCTAssertEqual(pool.visible, "person")
    XCTAssertEqual(pool.covered, "agent")
    XCTAssertThrowsError(try pool.activate("new", covered: true))
    for index in 0..<4 {
      try pool.create("loaded-\(index)")
      let evicted = try pool.suspend("loaded-\(index)")
      XCTAssertEqual(evicted, index == 3 ? ["new"] : [])
    }
    XCTAssertEqual(pool.tabs["new"], .discarded)
    XCTAssertEqual(pool.visible, "person")
    XCTAssertEqual(pool.covered, "agent")
  }

  func testLiveSlotsRetainedLRUAndPressure() throws {
    var pool = TabPoolState(retainedLimit: 4)
    for index in 0..<7 { try pool.create("tab-\(index)") }
    try pool.activate("tab-0", covered: false)
    try pool.activate("tab-1", covered: true)
    XCTAssertThrowsError(try pool.activate("tab-2", covered: true))
    for index in 1..<6 {
      if index > 1 { try pool.activate("tab-\(index)", covered: true) }
      let evicted = try pool.suspend("tab-\(index)")
      XCTAssertEqual(evicted, index == 5 ? ["tab-1"] : [])
    }
    XCTAssertEqual(pool.tabs["tab-1"], .discarded)
    try pool.activate("tab-2", covered: true)
    XCTAssertEqual(try pool.suspend("tab-2"), [])
    XCTAssertEqual(pool.retained, ["tab-3", "tab-4", "tab-5", "tab-2"])
    try pool.activate("tab-6", covered: true)
    XCTAssertEqual(pool.memoryPressure(), ["tab-3", "tab-4", "tab-5", "tab-2", "tab-6"])
    XCTAssertEqual(pool.visible, "tab-0")
    XCTAssertEqual(pool.tabs.values.filter { $0 == .live }.count, 1)
  }

  func testMakingRoomForAPageNeverLetsThatPageGo() throws {
    var pool = TabPoolState(retainedLimit: 4)
    for id in ["a", "b", "c", "d"] {
      try pool.create(id)
      XCTAssertEqual(try pool.suspend(id), [])
    }
    try pool.create("e")
    try pool.activate("e", covered: false)
    // Five pages fit: one shown and four kept. Going round them reloads none.
    for (from, to) in [("e", "a"), ("a", "b"), ("b", "c"), ("c", "d"), ("d", "e")] {
      XCTAssertEqual(try pool.suspend(from, for: to), [])
      XCTAssertEqual(pool.tabs[to], .retained)
      try pool.activate(to, covered: false)
    }
    // The tab grid stands over the page, so it is put away before the next one is chosen.
    for (from, to) in [("e", "a"), ("a", "b"), ("b", "c"), ("c", "d"), ("d", "e")] {
      XCTAssertEqual(try pool.suspend(from), [])
      try pool.activate(to, covered: false)
    }
    try pool.create("f")
    XCTAssertEqual(try pool.suspend("e", for: "f"), ["a"])
  }

  func testPopupsShareRetainedBudgetAcrossBackgroundFences() throws {
    var pool = TabPoolState(retainedLimit: 2)
    try pool.create("person")
    try pool.activate("person", covered: false)
    try pool.create("agent")
    try pool.activate("agent", covered: true)
    XCTAssertEqual(try pool.createPopup("a"), [])
    XCTAssertEqual(try pool.createPopup("b"), [])
    XCTAssertThrowsError(try pool.createPopup("b"))
    XCTAssertEqual(try pool.createPopup("c"), ["a"])
    XCTAssertEqual(pool.covered, "agent")
    XCTAssertEqual(pool.visible, "person")
    try pool.destroy("b")
    XCTAssertFalse(BrowserFenceDisposition.requiresFullSuspend(reason: "background"))
    XCTAssertEqual(pool.applyFence(exemptVisibleTab: "person").suspended, ["agent"])
    XCTAssertEqual(pool.visible, "person")
    XCTAssertEqual(pool.retained, ["c", "agent"])
    var empty = TabPoolState(retainedLimit: 0)
    XCTAssertThrowsError(try empty.createPopup("blocked"))
    XCTAssertTrue(empty.tabs.isEmpty)
  }

  func testEpochRejectsWorkQueuedBeforeFence() throws {
    let gate = EpochGate()
    let issued = gate.current
    let queue = DispatchQueue(label: "phone-browser-epoch-test")
    let rejected = expectation(description: "Queued browser mutation rejected after fence")
    queue.suspend()
    queue.async {
      do {
        try gate.perform(issued) { XCTFail("Stale mutation ran") }
        XCTFail("Stale epoch was admitted")
      } catch {
        XCTAssertEqual(error as? BrowserRefusal, .staleEpoch)
      }
      rejected.fulfill()
    }
    XCTAssertEqual(gate.advance(), issued + 1)
    queue.resume()
    wait(for: [rejected], timeout: 1)
    XCTAssertEqual(try gate.perform(gate.current) { "admitted" }, "admitted")
  }
}
