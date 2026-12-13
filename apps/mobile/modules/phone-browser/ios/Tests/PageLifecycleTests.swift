import XCTest
@testable import PhoneBrowserCore

final class PageLifecycleTests: XCTestCase {
  func testRapidBackToBackFencesKeepTabPoolConsistentAndExemptMountedPersonTab() throws {
    var pool = TabPoolState()
    try pool.create("person")
    try pool.activate("person", covered: false)
    try pool.create("agent")
    try pool.activate("agent", covered: true)

    let tracker = PendingFenceTracker()
    // Rapid back-to-back remote fences before main actor drains.
    tracker.record(epoch: 1, reason: "stream-closed", fullSuspend: BrowserFenceDisposition.requiresFullSuspend(reason: "stream-closed"))
    tracker.record(epoch: 2, reason: "interrupted", fullSuspend: BrowserFenceDisposition.requiresFullSuspend(reason: "interrupted"))
    tracker.record(epoch: 3, reason: "manager-fenced", fullSuspend: BrowserFenceDisposition.requiresFullSuspend(reason: "manager-fenced"))

    let pending = try XCTUnwrap(tracker.takePending())
    XCTAssertEqual(pending.epoch, 3)
    XCTAssertFalse(pending.fullSuspend)
    XCTAssertNil(tracker.takePending())

    let plan = pool.applyFence(exemptVisibleTab: pending.fullSuspend ? nil : pool.visible)
    XCTAssertEqual(plan.exempted, "person")
    XCTAssertEqual(plan.suspended, ["agent"])
    XCTAssertEqual(plan.evicted, [])
    XCTAssertEqual(pool.tabs["person"], .live)
    XCTAssertEqual(pool.visible, "person")
    XCTAssertEqual(pool.tabs["agent"], .retained)
    XCTAssertNil(pool.covered)

    // A teardown fence must survive a subsequent transport fence.
    tracker.record(epoch: 4, reason: "terminated", fullSuspend: BrowserFenceDisposition.requiresFullSuspend(reason: "terminated"))
    tracker.record(epoch: 5, reason: "manager-fenced", fullSuspend: BrowserFenceDisposition.requiresFullSuspend(reason: "manager-fenced"))

    let bgPending = try XCTUnwrap(tracker.takePending())
    XCTAssertEqual(bgPending.epoch, 5)
    XCTAssertTrue(bgPending.fullSuspend)

    let bgPlan = pool.applyFence(exemptVisibleTab: bgPending.fullSuspend ? nil : pool.visible)
    XCTAssertNil(bgPlan.exempted)
    XCTAssertEqual(bgPlan.suspended, ["person"])
    XCTAssertEqual(pool.tabs["person"], .retained)
    XCTAssertNil(pool.visible)
  }

  func testSameEpochOfflineFenceStillTriggersFlush() throws {
    let tracker = PendingFenceTracker()
    tracker.record(epoch: 0, reason: "interrupted", fullSuspend: false)
    let first = try XCTUnwrap(tracker.takePending())
    XCTAssertEqual(first.epoch, 0)
    XCTAssertFalse(first.fullSuspend)

    tracker.record(epoch: 0, reason: "background", fullSuspend: true)
    let second = try XCTUnwrap(tracker.takePending())
    XCTAssertEqual(second.epoch, 0)
    XCTAssertTrue(second.fullSuspend)
    XCTAssertGreaterThan(second.sequence, first.sequence)
  }

  func testPersonChooserAndDialogSurviveRemoteFenceWhileAgentOnesDoNot() {
    let personChooser = PageChooserPolicy(epoch: 3, generation: 1, documentId: "doc-1", person: true)
    XCTAssertTrue(personChooser.survivesFence)
    XCTAssertTrue(personChooser.isCurrent(epoch: 4, generation: 1, documentId: "doc-1"))
    XCTAssertFalse(personChooser.isCurrent(epoch: 4, generation: 2, documentId: "doc-1"))
    XCTAssertFalse(personChooser.isCurrent(epoch: 4, generation: 1, documentId: "doc-2"))
    XCTAssertFalse(personChooser.isCurrent(epoch: 4, generation: 1, documentId: nil))

    let agentChooser = PageChooserPolicy(epoch: 3, generation: 1, documentId: "doc-1", person: false)
    XCTAssertFalse(agentChooser.survivesFence)
    XCTAssertFalse(agentChooser.isCurrent(epoch: 4, generation: 1, documentId: "doc-1"))
    XCTAssertTrue(agentChooser.isCurrent(epoch: 3, generation: 1, documentId: "doc-1"))

    let personDialog = PageDialogPolicy(epoch: 3, generation: 1, documentId: "doc-1", person: true)
    XCTAssertTrue(personDialog.survivesFence)
    XCTAssertTrue(personDialog.isCurrent(epoch: 4, generation: 1, documentId: "doc-1"))
    XCTAssertFalse(personDialog.isCurrent(epoch: 4, generation: 2, documentId: "doc-1"))
    XCTAssertFalse(personDialog.isCurrent(epoch: 4, generation: 1, documentId: "doc-2"))

    let agentDialog = PageDialogPolicy(epoch: 3, generation: 1, documentId: "doc-1", person: false)
    XCTAssertFalse(agentDialog.survivesFence)
    XCTAssertFalse(agentDialog.isCurrent(epoch: 4, generation: 1, documentId: "doc-1"))
    XCTAssertTrue(agentDialog.isCurrent(epoch: 3, generation: 1, documentId: "doc-1"))
  }

  func testProcessRecoveryReloadsMountedActiveTabWithCrashLoopGuard() {
    var recovery = ProcessRecoveryPolicy()
    XCTAssertFalse(recovery.shouldReloadInPlace(mountedActive: false, now: 100))
    XCTAssertTrue(recovery.shouldReloadInPlace(mountedActive: true, now: 100))
    // Immediate didFinish after reload must NOT reset the crash counter.
    recovery.noteLoadFinished(at: 100.5)
    XCTAssertEqual(recovery.consecutiveTerminations, 1)
    XCTAssertEqual(recovery.lastLoadFinishedAt, 100.5)
    XCTAssertTrue(recovery.shouldReloadInPlace(mountedActive: true, now: 101))
    recovery.noteLoadFinished(at: 101.5)
    XCTAssertEqual(recovery.consecutiveTerminations, 2)
    // Third rapid termination after didFinish still hits the cap and stops reload loops.
    XCTAssertFalse(recovery.shouldReloadInPlace(mountedActive: true, now: 102))
    // After the stable interval (10s) elapses AFTER didFinish without another termination, recovery is allowed again.
    recovery.noteLoadFinished(at: 102.5)
    XCTAssertTrue(recovery.shouldReloadInPlace(mountedActive: true, now: 112.5))
    XCTAssertEqual(recovery.consecutiveTerminations, 1)
    // Explicit reset clears the counter.
    recovery.reset()
    XCTAssertEqual(recovery.consecutiveTerminations, 0)
    XCTAssertNil(recovery.lastLoadFinishedAt)
    XCTAssertTrue(recovery.shouldReloadInPlace(mountedActive: true, now: 114))
  }

  func testSlowLoadingPageCrashingImmediatelyAfterDidFinishStillHitsCrashLoopCap() {
    var recovery = ProcessRecoveryPolicy()
    // Crash #1 at t = 100
    XCTAssertTrue(recovery.shouldReloadInPlace(mountedActive: true, now: 100))
    // Reload takes 11s (> stableIntervalSeconds) before didFinish fires, then crashes immediately.
    recovery.noteLoadFinished(at: 111)
    XCTAssertTrue(recovery.shouldReloadInPlace(mountedActive: true, now: 111.1))
    XCTAssertEqual(recovery.consecutiveTerminations, 2)
    // Reload takes another 11s before didFinish fires, then crashes immediately -> MUST hit cap!
    recovery.noteLoadFinished(at: 122.1)
    XCTAssertFalse(recovery.shouldReloadInPlace(mountedActive: true, now: 122.2))
    XCTAssertEqual(recovery.consecutiveTerminations, 3)

    // Also verify a crash loop where didFinish NEVER fires still hits the cap even >10s apart.
    var stuckLoad = ProcessRecoveryPolicy()
    XCTAssertTrue(stuckLoad.shouldReloadInPlace(mountedActive: true, now: 10))
    XCTAssertTrue(stuckLoad.shouldReloadInPlace(mountedActive: true, now: 25))
    XCTAssertFalse(stuckLoad.shouldReloadInPlace(mountedActive: true, now: 40))
    XCTAssertEqual(stuckLoad.consecutiveTerminations, 3)
  }

  func testPartialDeploymentErasureFailureThrowsOutcomeUnknown() async {
    struct DiskIOError: Error {}
    // Failure before any durable mutation preserves the original error; untyped errors still fail closed at the bridge.
    var beforeMutation = DeploymentErasureTracker()
    XCTAssertThrowsError(try beforeMutation.run { throw DiskIOError() }) { error in
      XCTAssertTrue(error is DiskIOError)
      XCTAssertEqual(BrowserBridgeErrorCode.map(error), "outcome-unknown")
    }
    XCTAssertThrowsError(try beforeMutation.run { throw BrowserRefusal.notActionable }) { error in
      XCTAssertEqual(error as? BrowserRefusal, .notActionable)
      XCTAssertEqual(BrowserBridgeErrorCode.map(error), "not-actionable")
    }
    XCTAssertFalse(beforeMutation.mutated)

    // Failure after a prior tombstone/store mutation MUST settle as outcome-unknown.
    var partial = DeploymentErasureTracker()
    XCTAssertNoThrow(try partial.run { /* first profile tombstone committed */ })
    XCTAssertTrue(partial.mutated)
    XCTAssertThrowsError(try partial.run { throw DiskIOError() }) { error in
      XCTAssertEqual(error as? BrowserRefusal, .outcomeUnknown)
      XCTAssertEqual(BrowserBridgeErrorCode.map(error), "outcome-unknown")
    }

    // Async store erasure failure after tombstone mutation also settles as outcome-unknown.
    do {
      _ = try await partial.runAsync { () async throws -> String in throw DiskIOError() }
      XCTFail("Expected outcomeUnknown")
    } catch {
      XCTAssertEqual(error as? BrowserRefusal, .outcomeUnknown)
      XCTAssertEqual(BrowserBridgeErrorCode.map(error), "outcome-unknown")
    }
  }

  func testRemoteInteractionOriginDeniesPersonFenceExemptionOnVisibleTab() {
    var origin = TabInteractionOrigin()
    XCTAssertTrue(origin.isPersonOwned(mountedInteractive: true, now: 10))
    XCTAssertFalse(origin.isPersonOwned(mountedInteractive: false, now: 10))

    // During an active remote action, dialogs on an interactively mounted tab are NOT person-owned.
    origin.beginRemoteAction(at: 10)
    XCTAssertFalse(origin.isPersonOwned(mountedInteractive: true, now: 10.1))

    // Even long after the remote action finishes, ownership stays remote (never timer-promoted).
    origin.endRemoteAction(at: 10.2)
    XCTAssertFalse(origin.isPersonOwned(mountedInteractive: true, now: 11.0))
    XCTAssertFalse(origin.isPersonOwned(mountedInteractive: true, now: 100.0))

    // Active agent operation also denies person exemption.
    XCTAssertFalse(origin.isPersonOwned(mountedInteractive: true, hasActiveRemoteAttachment: true, now: 30.0))

    // Confirmed local person touch restores person ownership immediately when no remote action is active.
    origin.recordPersonTouch(at: 101.0)
    XCTAssertTrue(origin.isPersonOwned(mountedInteractive: true, now: 101.1))

    // Delayed dialog from a remote navigation does NOT become person-owned merely by waiting out a timer.
    origin.recordRemoteInteraction(at: 200.0)
    XCTAssertFalse(origin.isPersonOwned(mountedInteractive: true, now: 202.0))
    XCTAssertFalse(origin.isPersonOwned(mountedInteractive: true, now: 210.0))
    XCTAssertFalse(origin.isPersonOwned(mountedInteractive: true, now: 3800.0))

    // Only an explicit positive local person interaction promotes ownership back to person.
    origin.recordPersonTouch(at: 3801.0)
    XCTAssertTrue(origin.isPersonOwned(mountedInteractive: true, now: 3801.5))
  }

  func testMountAttachmentPolicyAlwaysReattachesWhenParentViewWasParked() {
    // Even if cached tabId and hostId match, a parked WebView (actualParentMatchesHost == false) MUST reattach.
    XCTAssertTrue(MountAttachmentPolicy.needsReattach(
      cachedTabId: "tab-1", requestedTabId: "tab-1",
      cachedHostId: "host-1", requestedHostId: "host-1",
      actualParentMatchesHost: false
    ))
    // Already attached to the exact same host and tab does not need detaching/reattaching.
    XCTAssertFalse(MountAttachmentPolicy.needsReattach(
      cachedTabId: "tab-1", requestedTabId: "tab-1",
      cachedHostId: "host-1", requestedHostId: "host-1",
      actualParentMatchesHost: true
    ))
    // Different host or tab requires reattachment.
    XCTAssertTrue(MountAttachmentPolicy.needsReattach(
      cachedTabId: "tab-1", requestedTabId: "tab-2",
      cachedHostId: "host-1", requestedHostId: "host-1",
      actualParentMatchesHost: true
    ))
  }

  func testTabAdoptionPolicyAllowsLiveProfileTabWhenAdoptLiveIsEnabled() throws {
    // Without adoptLive, live tab is rejected.
    XCTAssertThrowsError(try TabAdoptionPolicy.validate(
      epoch: 4, allocationEpoch: 3, residency: .live, adoptLive: false,
      currentSessionId: "s1", currentGeneration: 2, restoreSessionId: "s1", restoreGeneration: 2,
      tabStoreHandle: "store-1", requestedStoreHandle: "store-1", isGuestTab: false
    ))
    // With adoptLive == true, live profile tab is admitted at both same epoch (channel-less replacement) and newer epoch.
    XCTAssertNoThrow(try TabAdoptionPolicy.validate(
      epoch: 3, allocationEpoch: 3, residency: .live, adoptLive: true,
      currentSessionId: "s1", currentGeneration: 2, restoreSessionId: "s1", restoreGeneration: 2,
      tabStoreHandle: "store-1", requestedStoreHandle: "store-1", isGuestTab: false
    ))
    XCTAssertNoThrow(try TabAdoptionPolicy.validate(
      epoch: 4, allocationEpoch: 3, residency: .live, adoptLive: true,
      currentSessionId: "s1", currentGeneration: 2, restoreSessionId: "s1", restoreGeneration: 2,
      tabStoreHandle: "store-1", requestedStoreHandle: "store-1", isGuestTab: false
    ))
    // A signed owner restore can keep the local Guest mounted at the same epoch.
    XCTAssertNoThrow(try TabAdoptionPolicy.validate(
      epoch: 3, allocationEpoch: 3, residency: .live, adoptLive: true,
      currentSessionId: "local-1", currentGeneration: 2, restoreSessionId: "local-1", restoreGeneration: 2,
      tabStoreHandle: "guest-1", requestedStoreHandle: nil, isGuestTab: true, localGuestViewer: true
    ))
    // The adoptLive flag alone never grants access to a Guest.
    XCTAssertThrowsError(try TabAdoptionPolicy.validate(
      epoch: 4, allocationEpoch: 3, residency: .live, adoptLive: true,
      currentSessionId: "s1", currentGeneration: 2, restoreSessionId: "s1", restoreGeneration: 2,
      tabStoreHandle: "guest-1", requestedStoreHandle: nil, isGuestTab: true
    ))
    // Stale epoch, mismatched store, or mismatched generation are still rejected.
    XCTAssertThrowsError(try TabAdoptionPolicy.validate(
      epoch: 2, allocationEpoch: 3, residency: .live, adoptLive: true,
      currentSessionId: "s1", currentGeneration: 2, restoreSessionId: "s1", restoreGeneration: 2,
      tabStoreHandle: "store-1", requestedStoreHandle: "store-1", isGuestTab: false
    ))
    XCTAssertThrowsError(try TabAdoptionPolicy.validate(
      epoch: 4, allocationEpoch: 3, residency: .live, adoptLive: true,
      currentSessionId: "s1", currentGeneration: 2, restoreSessionId: "s1", restoreGeneration: 2,
      tabStoreHandle: "store-1", requestedStoreHandle: "store-other", isGuestTab: false
    ))
  }

  func testHostLayoutResizePolicySkipsSameWidthShrinkOnlyDuringKeyboardOverlap() {
    // Ordinary layout height reduction (Split View / Slide Over / paired Thread pane) MUST resize.
    XCTAssertTrue(HostLayoutResizePolicy.shouldResizeWebView(
      previousWidth: 390, previousHeight: 800, nextWidth: 390, nextHeight: 500, keyboardOverlapping: false
    ))
    // Same-width height reduction while keyboard overlaps MUST skip resize.
    XCTAssertFalse(HostLayoutResizePolicy.shouldResizeWebView(
      previousWidth: 390, previousHeight: 800, nextWidth: 390, nextHeight: 500, keyboardOverlapping: true
    ))
    // Height growth and width changes always resize.
    XCTAssertTrue(HostLayoutResizePolicy.shouldResizeWebView(
      previousWidth: 390, previousHeight: 500, nextWidth: 390, nextHeight: 800, keyboardOverlapping: true
    ))
    XCTAssertTrue(HostLayoutResizePolicy.shouldResizeWebView(
      previousWidth: 390, previousHeight: 800, nextWidth: 800, nextHeight: 390, keyboardOverlapping: true
    ))
    // Unchanged or initial zero size does not resize.
    XCTAssertFalse(HostLayoutResizePolicy.shouldResizeWebView(
      previousWidth: 0, previousHeight: 0, nextWidth: 390, nextHeight: 800, keyboardOverlapping: false
    ))
    XCTAssertFalse(HostLayoutResizePolicy.shouldResizeWebView(
      previousWidth: 390, previousHeight: 800, nextWidth: 390, nextHeight: 800, keyboardOverlapping: false
    ))
  }

  func testObscuredInsetPinFollowsTopInsetOnlyWhenRestingAtTop() {
    // Resting at top under previous inset 59 -> next inset 82 pins to -82.
    XCTAssertEqual(
      ObscuredInsetPin.offset(previousTop: 59, nextTop: 82, offset: -59, tracking: false),
      -82
    )
    // Resting within 0.5pt slop still pins.
    XCTAssertEqual(
      ObscuredInsetPin.offset(previousTop: 59, nextTop: 82, offset: -58.6, tracking: false),
      -82
    )
    // Scrolled past the top: leave contentOffset alone so nothing jumps.
    XCTAssertNil(
      ObscuredInsetPin.offset(previousTop: 59, nextTop: 82, offset: 120, tracking: false)
    )
    // Actively tracking or decelerating: never fight the gesture.
    XCTAssertNil(
      ObscuredInsetPin.offset(previousTop: 59, nextTop: 82, offset: -59, tracking: true)
    )
    // Already pinned at the next inset: no redundant write.
    XCTAssertNil(
      ObscuredInsetPin.offset(previousTop: 82, nextTop: 82, offset: -82, tracking: false)
    )
    // Overscrolled past top (e.g. bounce or pull-to-refresh): never snap back on bottom-only or top changes.
    XCTAssertNil(
      ObscuredInsetPin.offset(previousTop: 59, nextTop: 59, offset: -120, tracking: false)
    )
    XCTAssertNil(
      ObscuredInsetPin.offset(previousTop: 59, nextTop: 82, offset: -120, tracking: false)
    )
    // Active pull-to-refresh never gets snapped back.
    XCTAssertNil(
      ObscuredInsetPin.offset(
        previousTop: 59, nextTop: 82, offset: -59, tracking: false, refreshing: true
      )
    )
    // Bottom-only inset change (top unchanged) never disturbs vertical offset.
    XCTAssertNil(
      ObscuredInsetPin.offset(previousTop: 59, nextTop: 59, offset: -59.3, tracking: false)
    )
    // Non-finite inputs fail closed.
    XCTAssertNil(
      ObscuredInsetPin.offset(previousTop: .nan, nextTop: 82, offset: -59, tracking: false)
    )
  }

  func testBridgeErrorMappingFailsClosedToOutcomeUnknownForUntypedErrors() {
    struct UnexpectedSwiftError: Error {}
    XCTAssertEqual(BrowserBridgeErrorCode.map(BrowserRefusal.outcomeUnknown), "outcome-unknown")
    XCTAssertEqual(BrowserBridgeErrorCode.map(BrowserRefusal.staleEpoch), "stale-epoch")
    XCTAssertEqual(BrowserBridgeErrorCode.map(BrowserRefusal.forbidden), "forbidden")
    XCTAssertEqual(BrowserBridgeErrorCode.map(UnexpectedSwiftError()), "outcome-unknown")
  }
}
