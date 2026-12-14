import CoreGraphics
import ApplicationServices
import XCTest
@testable import ComputerUseCore

final class OwnerInputStateTests: XCTestCase {
  func testTimedOutFocusedFieldReadIsUnavailable() {
    XCTAssertThrowsError(try MacOwnerInputWorker.focusedElement(.cannotComplete, value: nil, waitsForClick: true)) {
      XCTAssertEqual(($0 as? MacOwnerInput.Refusal)?.reason, "unavailable")
    }
  }

  func testOwnerAXReadsSpendTheRemainingBatchBudget() {
    let time = Locked<TimeInterval>(10)
    let budget = OwnerInputAXBudget(deadline: 13, now: { time.current }, check: {})
    XCTAssertEqual(budget.timeout(), 2)
    time.withLock { $0 = 12.625 }
    XCTAssertEqual(budget.timeout(), 0.375)
    time.withLock { $0 = 13 }
    XCTAssertNil(budget.timeout())
  }

  func testUnansweredOwnerAXReadEndsFurtherReadsWithinTheBatch() {
    let budget = OwnerInputAXBudget(deadline: 13, now: { 10 }, check: {})
    OwnerInputAXBudget.$current.withValue(budget) {
      XCTAssertEqual(budget.timeout(), 2)
      _ = OwnerInputAXBudget.received(.cannotComplete)
      XCTAssertNil(budget.timeout())
    }
  }

  func testStopDuringPreWriteReadFencesSelectionWrite() throws {
    let stopped = Locked(false)
    let effects = Locked(false)
    let gate: @Sendable () throws -> Void = {
      if stopped.current { throw MacOwnerInput.Refusal("unavailable") }
    }
    let budget = OwnerInputAXBudget(deadline: 13, effects: effects, now: { 10 }, check: gate)
    let field = AXUIElementCreateApplication(getpid())
    try OwnerInputAXBudget.$current.withValue(budget) {
      XCTAssertEqual(budget.timeout(), 2)
      stopped.withLock { $0 = true }
      XCTAssertThrowsError(try MacOwnerInputWorker.beginAXWrite(field, proceed: gate))
      XCTAssertFalse(effects.current)
    }
  }

  func testAgentWaitsForPersonBatchAndIdleAttachmentDoesNotExclude() async throws {
    let lane = AppMutationCoordinator()
    await lane.beginPerson()
    let started = expectation(description: "agent submitted")
    let entered = Locked(false)
    let agent = Task {
      started.fulfill()
      try await lane.beginAgent()
      entered.withLock { $0 = true }
      lane.endAgent()
    }
    await fulfillment(of: [started], timeout: 1)
    XCTAssertFalse(entered.current)
    lane.endPerson()
    try await agent.value
    XCTAssertTrue(entered.current)
    try await lane.beginAgent()
    lane.endAgent()
  }

  func testAgentFailsOnlyWhilePersonContactIsHeld() async throws {
    let lane = AppMutationCoordinator()
    await lane.beginPerson()
    lane.setHeld(true, attachment: "person")
    lane.endPerson()
    do {
      try await lane.beginAgent()
      lane.endAgent()
      XCTFail("An agent must not enter a held contact")
    } catch let error as HelperError {
      XCTAssertEqual(error.code, .failed)
      XCTAssertEqual(error.message, "A person is pressing in this app; try again.")
    }
    await lane.beginPerson()
    lane.setHeld(false, attachment: "person")
    lane.endPerson()
    try await lane.beginAgent()
    lane.endAgent()
  }

  func testAnotherViewOfTheAppCannotPressWhileOneHoldsButTheHolderCanRelease() async {
    let lane = AppMutationCoordinator()
    await lane.beginPerson()
    lane.setHeld(true, attachment: "window-a")
    lane.endPerson()
    XCTAssertTrue(lane.heldByOther("window-b"))
    XCTAssertFalse(lane.heldByOther("window-a"))
    await lane.beginPerson()
    lane.setHeld(false, attachment: "window-a")
    lane.endPerson()
    XCTAssertFalse(lane.heldByOther("window-b"))
  }

  func testPersonBatchWaitsForAgentAXMutation() async throws {
    let lane = AppMutationCoordinator()
    try await lane.beginAgent()
    let submitted = expectation(description: "person submitted")
    let effects = Locked<[String]>([])
    let person = Task {
      submitted.fulfill()
      await lane.beginPerson()
      effects.withLock { $0.append("person") }
      lane.endPerson()
    }
    await fulfillment(of: [submitted], timeout: 1)
    XCTAssertTrue(effects.current.isEmpty)
    effects.withLock { $0.append("AX value") }
    lane.endAgent()
    await person.value
    XCTAssertEqual(effects.current, ["AX value", "person"])
    XCTAssertEqual(lane.revision, 1)
  }

  func testHoverSkipsEditingChangesButHeldMovesAndOtherInputKeepThem() throws {
    func event(_ json: String) throws -> MacOwnerInput.Event {
      let event = try JSONDecoder().decode(MacOwnerInput.Event.self, from: Data(json.utf8))
      try event.validate()
      return event
    }
    let move = try event(#"{"kind":"mouse","phase":"move","button":"none","x":0.5,"y":0.5}"#)
    XCTAssertFalse(MacOwnerInput.changesEditing([move], buttonsHeld: false))
    XCTAssertFalse(MacOwnerInput.changesEditing([move, move], buttonsHeld: false))
    XCTAssertTrue(MacOwnerInput.changesEditing([move], buttonsHeld: true), "Held moves drag")
    let inputs = [
      #"{"kind":"mouse","phase":"down","button":"left","x":0.5,"y":0.5}"#,
      #"{"kind":"mouse","phase":"up","button":"left","x":0.5,"y":0.5}"#,
      #"{"kind":"mouse","phase":"cancel","button":"none","x":0.5,"y":0.5}"#,
      #"{"kind":"scroll","x":0.5,"y":0.5,"dx":0,"dy":0.1}"#,
      #"{"kind":"key","action":"down","key":"a","code":"KeyA"}"#,
      #"{"kind":"command","command":"selectAll","contextId":"00000000-0000-4000-8000-000000000001"}"#,
      #"{"kind":"edit","edit":{"contextId":"00000000-0000-0000-0000-000000000001","text":"a","before":"","after":""}}"#,
      #"{"kind":"paste","text":"a","contextId":"00000000-0000-4000-8000-000000000001"}"#,
      #"{"kind":"copy","contextId":"00000000-0000-4000-8000-000000000001"}"#,
    ]
    for json in inputs {
      let input = try event(json)
      for held in [false, true] {
        XCTAssertTrue(MacOwnerInput.changesEditing([input], buttonsHeld: held), json)
        XCTAssertTrue(MacOwnerInput.changesEditing([move, input, move], buttonsHeld: held), json)
      }
    }
  }

  func testQueueBoundsOrderAndInvalidation() throws {
    let lane = OwnerInputAdmission(maxBatches: 2, maxBytes: 100)
    let first = try lane.admit(sequence: 0, bytes: 40)
    XCTAssertThrowsError(try lane.admit(sequence: 0, bytes: 1))
    let second = try lane.admit(sequence: 1, bytes: 50)
    XCTAssertThrowsError(try lane.admit(sequence: 2, bytes: 1))
    lane.complete(first)
    XCTAssertThrowsError(try lane.admit(sequence: 2, bytes: 51))
    lane.invalidate()
    XCTAssertFalse(lane.isCurrent(second))
    XCTAssertEqual(lane.pendingBatches, 0)
    XCTAssertThrowsError(try lane.admit(sequence: 3, bytes: 1))
  }

  func testCaptureIncarnationNeverAcceptsRetiredSamples() {
    let fence = OwnerSampleFence()
    let old = fence.current
    XCTAssertTrue(fence.accepts(old))
    fence.retire()
    XCTAssertFalse(fence.accepts(old))
    let next = fence.start()
    XCTAssertGreaterThan(next.generation, old.generation)
    XCTAssertFalse(fence.accepts(old))
    XCTAssertTrue(fence.accepts(next))
    fence.retire()
    XCTAssertFalse(fence.accepts(next))
  }
  func testRichPasteMetadataRefusesBeforeDispatch() throws {
    let data = Data(#"{"kind":"paste","items":[{"type":"image/png","size":64}]}"#.utf8)
    let event = try JSONDecoder().decode(MacOwnerInput.Event.self, from: data)
    XCTAssertThrowsError(try event.validate()) { error in
      XCTAssertEqual((error as? MacOwnerInput.Refusal)?.reason, "unsupported")
    }
  }

  func testBurstMailboxKeepsOneDrainAndNeverStrandsAnArrival() {
    let mailbox = OwnerInputMailbox<Int>()
    XCTAssertTrue(mailbox.append(1))
    XCTAssertFalse(mailbox.append(2))
    XCTAssertEqual(mailbox.pop(), 1)
    XCTAssertFalse(mailbox.finishIfEmpty())
    XCTAssertEqual(mailbox.pop(), 2)
    XCTAssertFalse(mailbox.hasPending)
    // The focus watch still owns the drain. A new batch joins it and can be
    // observed without consuming its reservation or scheduling a second drain.
    XCTAssertFalse(mailbox.append(3))
    XCTAssertTrue(mailbox.hasPending)
    XCTAssertTrue(mailbox.hasPending)
    XCTAssertEqual(mailbox.pop(), 3)
    XCTAssertTrue(mailbox.finishIfEmpty())
    XCTAssertTrue(mailbox.append(4))
    XCTAssertEqual(mailbox.pop(), 4)
    XCTAssertTrue(mailbox.finishIfEmpty())
  }

  func testInputDuringTheWatchCannotRenewTheFiveSecondBurst() {
    let burst = OwnerInputBurst(started: 10)
    for arrival in [10.0, 10.1, 10.3, 12, 14.999] {
      XCTAssertTrue(burst.acceptsInput(at: arrival))
    }
    XCTAssertFalse(burst.acceptsInput(at: 15))
    XCTAssertFalse(burst.acceptsInput(at: 15.001))
  }

  func testRefusedBurstCannotResumeWhenAnotherBatchArrivesDuringItsWatch() {
    var burst = OwnerInputBurst(started: 10)
    XCTAssertTrue(burst.acceptsInput(at: 10.1))
    burst.end()
    XCTAssertFalse(burst.acceptsInput(at: 10.2))
    XCTAssertFalse(burst.acceptsInput(at: 14))
    XCTAssertTrue(OwnerInputBurst(started: 10.5).acceptsInput(at: 10.5))
  }

  func testFocusRoundsShareOneNonblockingGate() async {
    let gate = OwnerFocusGate()
    await gate.acquire()
    let started = expectation(description: "second focus round started")
    let entered = Locked(false)
    let second = Task {
      started.fulfill()
      await gate.acquire()
      entered.withLock { $0 = true }
      gate.release()
    }
    await fulfillment(of: [started], timeout: 1)
    XCTAssertFalse(entered.current)
    gate.release()
    await second.value
    XCTAssertTrue(entered.current)
  }

  func testHeldPointerCrossesPictureGapsWithoutChangingRecipient() throws {
    let map = MacOwnerInputMap(generation: 1, crop: CGRect(x: 0, y: 0, width: 300, height: 100),
      windows: [.init(windowID: 1, frame: CGRect(x: 0, y: 0, width: 100, height: 100)),
        .init(windowID: 2, frame: CGRect(x: 200, y: 0, width: 100, height: 100))], revision: 1)
    let down = try map.target(x: 0.1, y: 0.5, process: 123)
    let gap = try map.target(x: 0.5, y: 0.5, process: 123, pinned: down)
    XCTAssertEqual(gap.windowID, down.windowID)
    XCTAssertEqual(gap.windowPoint.x, 150)
    let sibling = try map.target(x: 0.9, y: 0.5, process: 123, pinned: down)
    XCTAssertEqual(sibling.windowID, down.windowID)
    XCTAssertThrowsError(try map.target(x: 0.5, y: 0.5, process: 123))
  }

  func testWindowGroupContainsAcceptsRootAndOwnedOnScreenAssociatedMembers() {
    let root: CGWindowID = 10
    let ownedPopup: CGWindowID = 11
    let foreignSheet: CGWindowID = 12
    let offScreen: CGWindowID = 13
    let otherBrowser: CGWindowID = 14
    let associated: [CGWindowID] = [ownedPopup, foreignSheet, offScreen]
    let ownedOnScreen: Set<CGWindowID> = [root, ownedPopup, otherBrowser]
    let check: (CGWindowID) -> Bool = { id in
      WindowGroup.contains(id, root: root, associated: associated) { ownedOnScreen.contains($0) }
    }
    XCTAssertTrue(check(root))
    XCTAssertTrue(check(ownedPopup))
    XCTAssertFalse(check(foreignSheet), "Cross-process associated sheets are excluded")
    XCTAssertFalse(check(offScreen), "Off-screen associated windows are excluded")
    XCTAssertFalse(check(otherBrowser), "Unassociated windows of the same app are excluded")
    XCTAssertFalse(check(0))
  }

  func testLiveMembersPreservesResolvedMenuBarWindowsWithoutAdmittingUnrelatedMenus() {
    let root = AppWindows.Entry(
      window: ObservedWindow(windowID: 10, frame: CGRect(x: 0, y: 0, width: 600, height: 400)),
      layer: 0, onScreen: true, alpha: 1)
    let associatedPopup = AppWindows.Entry(
      window: ObservedWindow(windowID: 11, frame: CGRect(x: 100, y: 100, width: 200, height: 120)),
      layer: 0, onScreen: true, alpha: 1)
    let resolvedBarMenu = AppWindows.Entry(
      window: ObservedWindow(windowID: 12, frame: CGRect(x: 20, y: 24, width: 180, height: 240)),
      layer: AppWindows.popUpMenuLevel, onScreen: true, alpha: 1)
    let unrelatedMenu = AppWindows.Entry(
      window: ObservedWindow(windowID: 13, frame: CGRect(x: 300, y: 24, width: 180, height: 240)),
      layer: AppWindows.popUpMenuLevel, onScreen: true, alpha: 1)
    let reusedAsNormalWindow = AppWindows.Entry(
      window: ObservedWindow(windowID: 14, frame: CGRect(x: 50, y: 50, width: 300, height: 300)),
      layer: 0, onScreen: true, alpha: 1)

    let live = WindowGroup.liveMembers(
      root: root.window.windowID,
      associated: [associatedPopup.window.windowID],
      resolvedMembers: [root.window.windowID, resolvedBarMenu.window.windowID, reusedAsNormalWindow.window.windowID],
      onScreenEntries: [resolvedBarMenu, unrelatedMenu, associatedPopup, reusedAsNormalWindow, root])

    XCTAssertEqual(
      live.map(\.windowID),
      [resolvedBarMenu.window.windowID, associatedPopup.window.windowID, root.window.windowID])
  }

  func testLiveTargetHitsLivePopupAndRefusesDisappearedSnappedMemberOnDown() throws {
    let root = ObservedWindow(windowID: 10, frame: CGRect(x: 0, y: 0, width: 400, height: 300))
    let snappedPopup = ObservedWindow(windowID: 20, frame: CGRect(x: 100, y: 50, width: 120, height: 80))
    let freshPopup = ObservedWindow(windowID: 30, frame: CGRect(x: 240, y: 50, width: 120, height: 80))
    let map = MacOwnerInputMap(
      generation: 1, crop: root.frame, windows: [snappedPopup, root],
      layoutWindows: [root], rootWindowID: root.windowID, revision: 1)

    // Live popup not yet in `map.windows` is hit front-to-back over root.
    let hitFresh = try map.liveTarget(
      x: 0.75, y: 0.3, process: 123, liveWindows: [freshPopup, root], checkDisappearedMember: true)
    XCTAssertEqual(hitFresh.target.windowID, freshPopup.windowID)
    XCTAssertEqual(hitFresh.frame, freshPopup.frame)

    // A snapped popup that closed before mouse-down refuses `stale` instead of clicking through to root.
    XCTAssertThrowsError(try map.liveTarget(
      x: 0.4, y: 0.3, process: 123, liveWindows: [root], checkDisappearedMember: true)) { error in
      XCTAssertEqual((error as? MacOwnerInput.Refusal)?.reason, "stale")
    }

    // Hover (`checkDisappearedMember == false`) over the closed popup area still resolves root cleanly.
    let hover = try map.liveTarget(
      x: 0.4, y: 0.3, process: 123, liveWindows: [root], checkDisappearedMember: false)
    XCTAssertEqual(hover.target.windowID, root.windowID)

    // Pinned drag stays on the pinned window even outside its bounds, and fails stale if it vanished.
    let dragged = try map.liveTarget(
      x: 0.1, y: 0.1, process: 123, liveWindows: [freshPopup, root], pinned: hitFresh.target)
    XCTAssertEqual(dragged.target.windowID, freshPopup.windowID)
    XCTAssertThrowsError(try map.liveTarget(
      x: 0.1, y: 0.1, process: 123, liveWindows: [root], pinned: hitFresh.target)) { error in
      XCTAssertEqual((error as? MacOwnerInput.Refusal)?.reason, "stale")
    }
  }

  func testScopedSecureInputPointerPolicy() throws {
    func event(_ json: String) throws -> MacOwnerInput.Event {
      let decoded = try JSONDecoder().decode(MacOwnerInput.Event.self, from: Data(json.utf8))
      try decoded.validate()
      return decoded
    }
    let click = try event(#"{"kind":"mouse","phase":"down","button":"left","x":0.5,"y":0.5}"#)
    let scroll = try event(#"{"kind":"scroll","x":0.5,"y":0.5,"dx":0,"dy":0.1}"#)
    let key = try event(#"{"kind":"key","action":"down","key":"a","code":"KeyA"}"#)
    XCTAssertTrue(MacOwnerInput.pointerOnly([click, scroll]))
    XCTAssertFalse(MacOwnerInput.pointerOnly([click, key]))
    XCTAssertFalse(MacOwnerInput.pointerOnly([]))

    let target: pid_t = 500
    let desktop: pid_t = 600
    let terminal: pid_t = 700
    // Target is frontmost: pointer clicks allowed regardless of secure input owner.
    XCTAssertTrue(MacOwnerInput.allowsPointerUnderSecureInput(
      targetPID: target, frontPID: target, peerPID: desktop, secureInputOwnerPID: target))
    // Opensteer Desktop is frontmost and target itself owns Secure Input: pointer allowed.
    XCTAssertTrue(MacOwnerInput.allowsPointerUnderSecureInput(
      targetPID: target, frontPID: desktop, peerPID: desktop, secureInputOwnerPID: target))
    // Desktop is frontmost, but another app (or unknown owner) holds Secure Input: fail closed.
    XCTAssertFalse(MacOwnerInput.allowsPointerUnderSecureInput(
      targetPID: target, frontPID: desktop, peerPID: desktop, secureInputOwnerPID: terminal))
    XCTAssertFalse(MacOwnerInput.allowsPointerUnderSecureInput(
      targetPID: target, frontPID: desktop, peerPID: desktop, secureInputOwnerPID: nil))
    // Any other frontmost app (e.g. Terminal sudo / 1Password) fails closed even if target owns Secure Input.
    XCTAssertFalse(MacOwnerInput.allowsPointerUnderSecureInput(
      targetPID: target, frontPID: terminal, peerPID: desktop, secureInputOwnerPID: target))
    XCTAssertFalse(MacOwnerInput.allowsPointerUnderSecureInput(
      targetPID: target, frontPID: nil, peerPID: desktop, secureInputOwnerPID: target))
  }

  func testClassifyPreparationErrorSeparatesRecoverableContentionFromFatalGuardLoss() {
    let personsWindow = MacOwnerInput.classifyPreparationError(FocusEnforcer.personsWindow)
    XCTAssertEqual(personsWindow.reason, "contended")
    XCTAssertFalse(personsWindow.fatal)

    let personSwitched = MacOwnerInput.classifyPreparationError(FocusEnforcer.personSwitched)
    XCTAssertEqual(personSwitched.reason, "contended")
    XCTAssertFalse(personSwitched.fatal)

    let personTookOver = MacOwnerInput.classifyPreparationError(FocusEnforcer.personTookOver)
    XCTAssertEqual(personTookOver.reason, "contended")
    XCTAssertFalse(personTookOver.fatal)

    let unconfirmed = MacOwnerInput.classifyPreparationError(WindowKey.unconfirmed)
    XCTAssertEqual(unconfirmed.reason, "unavailable")
    XCTAssertFalse(unconfirmed.fatal)

    let sensitive = MacOwnerInput.classifyPreparationError(MacOwnerInput.Refusal("sensitive"))
    XCTAssertEqual(sensitive.reason, "sensitive")
    XCTAssertFalse(sensitive.fatal)

    let leftInFront = MacOwnerInput.classifyPreparationError(FocusEnforcer.leftInFront)
    XCTAssertEqual(leftInFront.reason, "unsupported")
    XCTAssertTrue(leftInFront.fatal)

    let unguarded = MacOwnerInput.classifyPreparationError(FocusEnforcer.unguarded)
    XCTAssertEqual(unguarded.reason, "unsupported")
    XCTAssertTrue(unguarded.fatal)
  }

  func testScrollAccumulatorPreservesExactFractionalTotalsWithoutOvershoot() {
    let cases: [(delta: Double, count: Int, expected: Int32)] = [
      (0.25, 100, 25),
      (0.50, 100, 50),
      (0.60, 100, 60),
      (1.50, 100, 150),
      (-0.60, 100, -60),
    ]
    for c in cases {
      var acc = OwnerScrollAccumulator()
      var totalY: Int32 = 0
      for _ in 0..<c.count {
        totalY += acc.consume(dx: 0, dy: c.delta, targetWindowID: 42).dy
      }
      XCTAssertEqual(totalY, c.expected, "delta=\(c.delta) x \(c.count)")
    }
    // Direction reversal and target window switch reset residuals cleanly.
    var acc = OwnerScrollAccumulator()
    _ = acc.consume(dx: 0, dy: 0.4, targetWindowID: 1) // rem +0.4
    let reversed = acc.consume(dx: 0, dy: -0.6, targetWindowID: 1)
    XCTAssertEqual(reversed.dy, -1)
    _ = acc.consume(dx: 0, dy: -0.4, targetWindowID: 1) // rem -0.4
    let switched = acc.consume(dx: 0, dy: -0.4, targetWindowID: 2)
    XCTAssertEqual(switched.dy, 0)

    // Idle axis preserves fractional residual without emitting alternating +/-1 oscillations.
    var idleAcc = OwnerScrollAccumulator()
    let horizontalInputs: [Double] = [0.5, 0, 0, 0, 0, 0, 0.5]
    let emittedX = horizontalInputs.map { idleAcc.consume(dx: $0, dy: 1.0, targetWindowID: 7).dx }
    XCTAssertEqual(emittedX, [1, 0, 0, 0, 0, 0, 0])
  }

  func testExpiredBurstWithPendingMailboxCannotWakeForInput() {
    let mailbox = OwnerInputMailbox<Int>()
    _ = mailbox.append(1)
    let burst = OwnerInputBurst(started: 100)
    let eligibleAt: (TimeInterval) -> Bool = { now in
      burst.acceptsInput(at: now) && !mailbox.hasPending
    }
    // Queued item while burst is active: should drain via additionalInput, not wake-wait.
    XCTAssertFalse(eligibleAt(101))
    // After burst expires with pending input still queued: MUST remain false (sleep, never spin).
    XCTAssertFalse(eligibleAt(106))
    _ = mailbox.pop()
    // Empty mailbox with active burst: wake-wait allowed; after expiry: disabled.
    XCTAssertTrue(eligibleAt(101))
    XCTAssertFalse(eligibleAt(106))
  }

  func testMailboxWaitForWakeWakesOnAppendTimeoutAndCancellation() async {
    let mailbox = OwnerInputMailbox<Int>()
    // 1. Timeout completes promptly when empty.
    let t0 = ProcessInfo.processInfo.systemUptime
    await mailbox.waitForWake(nanoseconds: 15_000_000)
    XCTAssertLessThan(ProcessInfo.processInfo.systemUptime - t0, 1.0)

    // 2. Append wakes waiter before long timeout.
    let t1 = ProcessInfo.processInfo.systemUptime
    let appender = Task {
      try? await Task.sleep(nanoseconds: 10_000_000)
      _ = mailbox.append(7)
    }
    await mailbox.waitForWake(nanoseconds: 5_000_000_000)
    await appender.value
    XCTAssertLessThan(ProcessInfo.processInfo.systemUptime - t1, 1.0)
    XCTAssertEqual(mailbox.pop(), 7)

    // 3. Cancellation resumes waiter cleanly without hanging.
    let t2 = ProcessInfo.processInfo.systemUptime
    let waiter = Task {
      await mailbox.waitForWake(nanoseconds: 5_000_000_000)
    }
    try? await Task.sleep(nanoseconds: 10_000_000)
    waiter.cancel()
    await waiter.value
    XCTAssertLessThan(ProcessInfo.processInfo.systemUptime - t2, 1.0)
  }
}
