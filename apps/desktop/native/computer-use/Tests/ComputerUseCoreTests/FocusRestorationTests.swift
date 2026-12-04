import ApplicationServices
import XCTest
@testable import ComputerUseCore

final class FocusRestorationTests: XCTestCase {
  func testOwnerRestorationStillHasTimeAfterTheFirstBatchExpires() {
    let time = Locked<TimeInterval>(10)
    let firstBatch = OwnerInputAXBudget(deadline: 9, now: { time.current }, check: {})
    XCTAssertNil(firstBatch.timeout())
    let restoration = FocusEnforcer.ownerRestorationBudget(started: 10, now: firstBatch.now)
    XCTAssertEqual(restoration.timeout(), 0.1)
    time.withLock { $0 = 12 }
    XCTAssertNil(restoration.timeout())
  }

  func testVerifiedAgentRestorationDoesNotRequireBothAppKitNotices() {
    XCTAssertTrue(FocusEnforcer.restorationAcknowledged(
      restored: true, originalActivated: true, targetDeactivated: false, afterAgentInput: true))
    XCTAssertFalse(FocusEnforcer.restorationAcknowledged(
      restored: true, originalActivated: true, targetDeactivated: false, afterAgentInput: false))
  }

  func testSiblingEnforcerStopDeactivatesTheRemainingBeliefDespiteARound() {
    let (kind, deactivated, activated) = (FocusEvents.appKitDefined, FocusEvents.deactivated, FocusEvents.activated)
    let roundDropsAll: (UInt32, Int64) -> Bool = { _, _ in true }
    func notice(helper: Bool, _ subtype: Int64, window: CGWindowID = 0,
                suppress: ((UInt32, Int64) -> Bool)? = roundDropsAll) -> FocusEnforcer.Notice {
      FocusEnforcer.notice(fromHelper: helper, kind, subtype, window: window, suppress: suppress)
    }
    // B's `undoActivation` reaches the app, so A must prepare it again and
    // stop a delivery the app no longer takes.
    XCTAssertEqual(notice(helper: true, deactivated), .pass(believesActive: false, endsDelivery: true))
    // A round's own key switch, seen late by its tap, ends neither belief nor delivery.
    XCTAssertEqual(notice(helper: true, deactivated, window: 38), .pass(believesActive: nil, endsDelivery: false))
    XCTAssertEqual(notice(helper: true, activated, window: 37), .pass(believesActive: true, endsDelivery: false))
    XCTAssertEqual(notice(helper: false, deactivated), .drop)
    XCTAssertEqual(notice(helper: false, deactivated, window: 38, suppress: nil),
      .pass(believesActive: false, endsDelivery: true))
    XCTAssertEqual(notice(helper: true, FocusEvents.resignedKey, suppress: nil),
      .pass(believesActive: nil, endsDelivery: false))
  }


  /// Real Mac (tester run 11): with the Opensteer app in front and the person watching, every
  /// typing call of an agent brought Safari forward over it, and the person's Stop clicks landed
  /// in Safari. Only the target's preparation was guarded: an act after the first (the target
  /// already believes it is active) had no guard at all, and none watched after the input.
  func testAnAgentActGuardsThePersonsFrontAppThroughItsInputWhicheverAppItIs() {
    let target: pid_t = 202
    // The person's front app: the Opensteer app watching the agent, or any other.
    for person: pid_t in [101, 303] {
      for preparing in [true, false] {
        let plan = FocusEnforcer.agentGuard(front: person, target: target, preparing: preparing)
        XCTAssertEqual(plan.original, person, "preparing: \(preparing)")
        XCTAssertTrue(plan.watchesAfterInput, "preparing: \(preparing)")
        // The screen is held only while the target is prepared.
        XCTAssertEqual(plan.holdsScreen, preparing)
      }
    }
  }

  func testAnAgentActInTheAppThePersonHasInFrontHasNoAppToPutBack() {
    for front: pid_t? in [202, nil] {
      XCTAssertEqual(
        FocusEnforcer.agentGuard(front: front, target: 202, preparing: true),
        FocusEnforcer.AgentGuard(original: nil, holdsScreen: false, watchesAfterInput: false))
    }
  }

  private struct Choice {
    var relinquished = false
    var front: pid_t? = 101
    var window: AXUIElement? = AXUIElementCreateApplication(101)
  }

  @MainActor
  private func queuedRaise(_ change: (inout Choice) -> Void, permitted: Bool) async {
    let choice = Locked(Choice())
    let original = choice.current.window!
    let queued = DispatchSemaphore(value: 0)
    let raises = Locked(0)
    // The main actor stays occupied until the worker has passed the old check.
    let pending = Task.detached { () throws -> AXError in
      guard !choice.current.relinquished else { throw FocusEnforcer.personSwitched }
      queued.signal()
      return try await MainActor.run {
        try FocusEnforcer.raiseOriginalWindow(original, originalPID: 101,
          relinquished: { choice.current.relinquished },
          frontPID: { choice.current.front }, focusedWindow: { _ in choice.current.window },
          raise: { window in
            XCTAssertTrue(CFEqual(window, original))
            raises.withLock { $0 += 1 }
            return .cannotComplete
          })
      }
    }
    XCTAssertEqual(queued.wait(timeout: .now() + 1), .success)
    choice.withLock(change)
    switch await pending.result {
    case .success(let status):
      XCTAssertTrue(permitted, "A queued raise overrode the person's later choice")
      XCTAssertEqual(status, .cannotComplete, "Preserve the native AX result")
    case .failure(let error):
      XCTAssertFalse(permitted)
      XCTAssertEqual(error as? HelperError, FocusEnforcer.personSwitched)
    }
    XCTAssertEqual(raises.current, permitted ? 1 : 0)
  }

  @MainActor func testQueuedRaiseDoesNotUndoAPersonClick() async {
    await queuedRaise({ $0.relinquished = true }, permitted: false)
  }
  @MainActor func testQueuedRaiseDoesNotOverrideAnotherOriginalAppWindow() async {
    await queuedRaise({ $0.window = AXUIElementCreateApplication(102) }, permitted: false)
  }
  @MainActor func testQueuedRaiseDoesNotFollowAChangedFrontApp() async {
    await queuedRaise({ $0.front = 103 }, permitted: false)
  }
  @MainActor func testQueuedRaiseRefusesUnreadableFocusedWindowIdentity() async {
    await queuedRaise({ $0.window = nil }, permitted: false)
  }
  @MainActor func testQueuedRaisePreservesTheUnchangedChoiceAndNativeStatus() async {
    await queuedRaise({ _ in }, permitted: true)
  }

  func testPersonNeedsWindowSwitchAcceptsGroupMembersAndRejectsUnrelatedWindows() {
    let group: Set<CGWindowID> = [10, 11]
    let inGroup: (CGWindowID) -> Bool = { group.contains($0) }
    XCTAssertFalse(FocusEnforcer.personNeedsWindowSwitch(
      target: 10, active: true, keyWindow: 10, inGroup: inGroup))
    XCTAssertFalse(FocusEnforcer.personNeedsWindowSwitch(
      target: 10, active: true, keyWindow: 11, inGroup: inGroup),
      "An associated popup that is already key needs no window switch")
    XCTAssertTrue(FocusEnforcer.personNeedsWindowSwitch(
      target: 10, active: true, keyWindow: 99, inGroup: inGroup),
      "A separate unrelated window still requires switching (or refusing when front)")
    XCTAssertTrue(FocusEnforcer.personNeedsWindowSwitch(
      target: 10, active: true, keyWindow: nil, inGroup: inGroup))
    XCTAssertFalse(FocusEnforcer.personNeedsWindowSwitch(
      target: 10, active: false, keyWindow: 99, inGroup: inGroup))
  }

  func testPersonDeliveryTransitionDistinguishesGroupResignFromOutsideTakeover() {
    let group: Set<CGWindowID> = [10, 11]
    let inGroup: (CGWindowID) -> Bool = { group.contains($0) }
    // Opening a popup resigns key on root: defer to boundary AX verification rather than failing delivery.
    XCTAssertEqual(
      FocusEnforcer.personDeliveryTransition(
        kind: FocusEvents.appKitDefined, subtype: FocusEvents.resignedKey, window: 10, inGroup: inGroup),
      .keyMoved)
    XCTAssertEqual(
      FocusEnforcer.personDeliveryTransition(
        kind: FocusEvents.appKitDefined, subtype: FocusEvents.resignedKey, window: 0, inGroup: inGroup),
      .keyMoved)
    // Activation of an associated popup stays in group.
    XCTAssertEqual(
      FocusEnforcer.personDeliveryTransition(
        kind: FocusEvents.appKitDefined, subtype: FocusEvents.activated, window: 11, inGroup: inGroup),
      .keep)
    // Activation of an unrelated window or app deactivation ends delivery immediately.
    XCTAssertEqual(
      FocusEnforcer.personDeliveryTransition(
        kind: FocusEvents.appKitDefined, subtype: FocusEvents.activated, window: 99, inGroup: inGroup),
      .lost)
    XCTAssertEqual(
      FocusEnforcer.personDeliveryTransition(
        kind: FocusEvents.appKitDefined, subtype: FocusEvents.deactivated, window: 0, inGroup: inGroup),
      .lost)
  }
}
