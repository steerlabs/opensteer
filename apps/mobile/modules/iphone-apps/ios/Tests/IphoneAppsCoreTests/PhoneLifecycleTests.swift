import XCTest
@testable import IphoneAppsCore

final class PhoneLifecycleTests: XCTestCase {
  func testLifecycleTransitionsMaintainMonotonicSeqAndDeduplicate() {
    let lifecycle = PhoneLifecycle(initialPhase: .active)
    XCTAssertEqual(lifecycle.current, PhoneLifecycleState(phase: .active, seq: 1))

    var observed: [PhoneLifecycleState] = []
    let unsubscribe = lifecycle.subscribe { observed.append($0) }

    // Same-phase transition is a no-op.
    XCTAssertNil(lifecycle.transition(to: .active))
    XCTAssertEqual(lifecycle.current, PhoneLifecycleState(phase: .active, seq: 1))
    XCTAssertTrue(observed.isEmpty)

    // active -> interrupted -> active -> background
    XCTAssertEqual(lifecycle.transition(to: .interrupted), PhoneLifecycleState(phase: .interrupted, seq: 2))
    XCTAssertEqual(lifecycle.transition(to: .active), PhoneLifecycleState(phase: .active, seq: 3))
    XCTAssertEqual(lifecycle.transition(to: .background), PhoneLifecycleState(phase: .background, seq: 4))
    XCTAssertNil(lifecycle.transition(to: .background))

    XCTAssertEqual(observed, [
      PhoneLifecycleState(phase: .interrupted, seq: 2),
      PhoneLifecycleState(phase: .active, seq: 3),
      PhoneLifecycleState(phase: .background, seq: 4),
    ])

    let dict = lifecycle.current.dictionary
    XCTAssertEqual(dict["phase"] as? String, "background")
    XCTAssertEqual(dict["seq"] as? Int, 4)

    unsubscribe()
    XCTAssertEqual(lifecycle.transition(to: .active), PhoneLifecycleState(phase: .active, seq: 5))
    XCTAssertEqual(observed.count, 3)
  }
}
