package com.opensteer.phonebrowser

import org.junit.Assert.*
import org.junit.Test
import java.io.File

class PageLifecycleTest {
  @Test fun aPageInUseReloadsByItselfUntilItKeepsEnding() {
    val revival = PageRevival()
    assertTrue(revival.reloads(100_000))
    assertTrue(revival.reloads(130_000))
    // The third time within a minute, loading it again is not helping.
    assertFalse(revival.reloads(150_000))
    // The person's own Reload starts over.
    revival.reset()
    assertTrue(revival.reloads(151_000))
    val apart = PageRevival()
    for (time in 0L..3_600_000L step 45_000L) assertTrue(apart.reloads(time))
  }
  @Test fun personPickerSurvivesAnEpochFenceAndActivityStopButNotTeardownOrReplacedPage() {
    val person = PageChooser(3, 1, "document", true)
    assertTrue(person.survivesFence())
    assertFalse(person.shouldCancelOnFence(fullSuspend = false, cancelPersonChooser = false))
    // Activity onStop ("background") keeps the interactive page mounted:
    // fullscreen Android system document picker MUST survive Activity onStop.
    assertFalse(BrowserFenceDisposition.requiresFullSuspend("background"))
    assertFalse(BrowserFenceDisposition.cancelsPersonChooser("background"))
    assertFalse(person.shouldCancelOnFence(fullSuspend = true, cancelPersonChooser = BrowserFenceDisposition.cancelsPersonChooser("background")))
    // Teardown / module destroy / deployment removal MUST cancel the person chooser.
    for (reason in listOf("disposed", "leaving", "deployment-removed", "browser-unavailable", "removal-persist-failed", "enrollment-replaced")) {
      assertTrue(BrowserFenceDisposition.cancelsPersonChooser(reason))
      assertTrue(person.shouldCancelOnFence(fullSuspend = true, cancelPersonChooser = BrowserFenceDisposition.cancelsPersonChooser(reason)))
    }
    // Tab generation / document change invalidates the person chooser.
    assertTrue(person.current(4, 1, "document"))
    assertFalse(person.current(4, 2, "document"))
    assertFalse(person.current(4, 1, null))
    assertFalse(person.current(4, 1, "navigation"))
    // Remote / agent chooser is cancelled on EVERY fence (including interrupted and background).
    val agent = person.copy(person = false)
    assertFalse(agent.survivesFence())
    assertTrue(agent.shouldCancelOnFence(fullSuspend = false, cancelPersonChooser = false))
    assertTrue(agent.shouldCancelOnFence(fullSuspend = true, cancelPersonChooser = false))
    assertTrue(agent.shouldCancelOnFence(fullSuspend = true, cancelPersonChooser = true))
    assertFalse(agent.current(4, 1, "document"))
    assertTrue(agent.current(3, 1, "document"))
  }
  @Test fun remoteInteractionOriginDeniesPersonFenceExemptionOnVisibleTab() {
    val origin = TabInteractionOrigin()
    assertTrue(origin.isPersonOwned(mountedInteractive = true, nowMs = 1_000L))
    assertFalse(origin.isPersonOwned(mountedInteractive = false, nowMs = 1_000L))

    origin.beginRemoteAction(1_000L)
    assertFalse(origin.isPersonOwned(mountedInteractive = true, nowMs = 1_100L))
    origin.endRemoteAction(1_200L)
    assertFalse(origin.isPersonOwned(mountedInteractive = true, nowMs = 2_000L))
    // Waiting out a timer MUST NOT auto-promote back to person ownership.
    assertFalse(origin.isPersonOwned(mountedInteractive = true, nowMs = 100_000L))

    // Explicit local person touch restores person ownership.
    origin.recordPersonTouch(101_000L)
    assertTrue(origin.isPersonOwned(mountedInteractive = true, nowMs = 101_100L))

    // Delayed dialog from a remote navigation stays remote indefinitely until explicit local person interaction.
    origin.recordRemoteInteraction(200_000L)
    assertFalse(origin.isPersonOwned(mountedInteractive = true, nowMs = 202_000L))
    assertFalse(origin.isPersonOwned(mountedInteractive = true, nowMs = 260_000L))
    assertFalse(origin.isPersonOwned(mountedInteractive = true, nowMs = 3_800_000L))

    origin.recordPersonTouch(3_801_000L)
    assertTrue(origin.isPersonOwned(mountedInteractive = true, nowMs = 3_801_500L))
  }
  @Test fun aTouchLetsAPageAskOnlyOnce() {
    val origin = TabInteractionOrigin()
    assertFalse("nobody has touched the page", origin.spendTouch())
    origin.recordPersonTouch(1_000L, onPage = true)
    assertTrue(origin.spendTouch())
    assertFalse("a timer in the page asks again", origin.spendTouch())
    origin.recordPersonTouch(1_500L)
    assertFalse("Stop is not a touch on the page", origin.spendTouch())
    origin.recordPersonTouch(2_000L, onPage = true)
    origin.beginRemoteAction(2_100L); origin.endRemoteAction(2_200L)
    assertFalse("an agent has acted since", origin.spendTouch())
    origin.beginRemoteAction(2_300L); origin.recordPersonTouch(2_400L, onPage = true); origin.endRemoteAction(2_500L)
    assertFalse("an agent was acting", origin.spendTouch())
    origin.recordPersonTouch(3_000L, onPage = true)
    origin.reset()
    assertFalse("a new view has no touch", origin.spendTouch())
  }
  @Test fun mountAttachmentPolicyAlwaysReattachesWhenWebViewWasParkedOnDetach() {
    // Even if cached tabId and hostId match, a parked WebView (actualParentMatchesHost == false) MUST reattach.
    assertTrue(MountAttachmentPolicy.needsReattach(
      cachedTabId = "tab-1", requestedTabId = "tab-1",
      cachedHostId = "host-1", requestedHostId = "host-1",
      actualParentMatchesHost = false,
    ))
    assertFalse(MountAttachmentPolicy.needsReattach(
      cachedTabId = "tab-1", requestedTabId = "tab-1",
      cachedHostId = "host-1", requestedHostId = "host-1",
      actualParentMatchesHost = true,
    ))
    assertTrue(MountAttachmentPolicy.needsReattach(
      cachedTabId = "tab-1", requestedTabId = "tab-2",
      cachedHostId = "host-1", requestedHostId = "host-1",
      actualParentMatchesHost = true,
    ))
  }
  @Test fun hostDetachAndCoveredRootPoliciesNeverRequireDestroyedActivity() {
    assertEquals(
      DetachDisposition.MOVE_COVERED,
      HostDetachPolicy.decide(foreground = true, tabLive = true, hasLiveActivity = true),
    )
    // Detach when Activity is finishing/destroyed/missing MUST park detached without throwing.
    assertEquals(
      DetachDisposition.PARK_DETACHED,
      HostDetachPolicy.decide(foreground = true, tabLive = true, hasLiveActivity = false),
    )
    assertEquals(
      DetachDisposition.PARK_DETACHED,
      HostDetachPolicy.decide(foreground = false, tabLive = true, hasLiveActivity = true),
    )
    assertEquals(
      DetachDisposition.PARK_DETACHED,
      HostDetachPolicy.decide(foreground = true, tabLive = false, hasLiveActivity = true),
    )

    // Covered holder root releases as soon as its last child leaves or its hosting Activity is gone.
    assertFalse(CoveredRootPolicy.shouldRelease(childCount = 1, ownerFinishingOrDestroyed = false))
    assertTrue(CoveredRootPolicy.shouldRelease(childCount = 0, ownerFinishingOrDestroyed = false))
    assertTrue(CoveredRootPolicy.shouldRelease(childCount = 2, ownerFinishingOrDestroyed = true))
  }
  @Test fun hostRegistryIgnoresUnattachedViewsRemovesStaleIdsAndPurgesDestroyedActivityAndClose() {
    data class FakeHost(val activityId: String)
    val registry = HostRegistry<FakeHost>()
    val preallocated = FakeHost("activity-1")

    // Preallocated view receiving hostId before attachment must NEVER be retained.
    assertFalse(registry.register("host-pre", preallocated, attached = false, ready = false))
    assertNull(registry.get("host-pre"))
    assertEquals(0, registry.size())
    assertEquals(0, registry.readinessCount())

    // Attaching before layout registers the host without completing readiness yet; layout completes it.
    val attached = FakeHost("activity-1")
    val waiting = registry.awaitReady("host-1")
    assertFalse(registry.register("host-1", attached, attached = true, ready = false))
    assertSame(attached, registry.get("host-1"))
    assertFalse(waiting.isDone)
    assertTrue(registry.register("host-1", attached, attached = true, ready = true))
    assertTrue(waiting.isDone && !waiting.isCompletedExceptionally)

    // Changing hostId on an attached view removes the stale id mapping and registers the new id.
    assertTrue(registry.register("host-2", attached, attached = true, ready = true))
    assertNull(registry.get("host-1"))
    assertSame(attached, registry.get("host-2"))
    assertEquals(1, registry.size())

    // Detaching removes by object identity even if id was renamed.
    val second = FakeHost("activity-2")
    val secondWait = registry.awaitReady("host-a2")
    assertFalse(registry.register("host-a2", second, attached = true, ready = false))
    registry.detach(attached)
    assertNull(registry.get("host-2"))

    // Purging a destroyed Activity removes only that Activity's hosts and fails pending waiters.
    val third = FakeHost("activity-3")
    assertTrue(registry.register("host-a3", third, attached = true, ready = true))
    registry.purgeMatching { it.activityId == "activity-2" }
    assertNull(registry.get("host-a2"))
    assertTrue(secondWait.isCompletedExceptionally)
    assertSame(third, registry.get("host-a3"))

    // Pool close clears all remaining hosts and fails any outstanding waiters.
    val orphanWait = registry.awaitReady("host-orphan")
    registry.clear()
    assertEquals(0, registry.size())
    assertEquals(0, registry.readinessCount())
    assertTrue(orphanWait.isCompletedExceptionally)
  }
  @Test fun personDialogSurvivesRemoteFenceWhileAgentDialogDoesNot() {
    val person = PageDialog(3, 1, "document", true)
    assertTrue(person.survivesFence())
    assertTrue(person.current(4, 1, "document"))
    assertFalse(person.current(4, 2, "document"))
    assertFalse(person.current(4, 1, "other"))
    assertFalse(person.current(4, 1, null))
    val agent = person.copy(person = false)
    assertFalse(agent.survivesFence())
    assertFalse(agent.current(4, 1, "document"))
    assertTrue(agent.current(3, 1, "document"))
  }
  @Test fun lifecyclePublisherTransitionsMonotonicallyAndDeduplicates() {
    val lifecycle = PhoneLifecycle(PhoneLifecyclePhase.ACTIVE)
    assertEquals(PhoneLifecycleState(PhoneLifecyclePhase.ACTIVE, 1), lifecycle.current())
    val observed = mutableListOf<PhoneLifecycleState>()
    val unsubscribe = lifecycle.subscribe { observed.add(it) }
    assertNull(lifecycle.transition(PhoneLifecyclePhase.ACTIVE))
    assertEquals(PhoneLifecycleState(PhoneLifecyclePhase.INTERRUPTED, 2), lifecycle.transition(PhoneLifecyclePhase.INTERRUPTED))
    assertEquals(PhoneLifecycleState(PhoneLifecyclePhase.ACTIVE, 3), lifecycle.transition(PhoneLifecyclePhase.ACTIVE))
    assertEquals(PhoneLifecycleState(PhoneLifecyclePhase.BACKGROUND, 4), lifecycle.transition(PhoneLifecyclePhase.BACKGROUND))
    assertNull(lifecycle.transition(PhoneLifecyclePhase.BACKGROUND))
    assertEquals(listOf(
      PhoneLifecycleState(PhoneLifecyclePhase.INTERRUPTED, 2),
      PhoneLifecycleState(PhoneLifecyclePhase.ACTIVE, 3),
      PhoneLifecycleState(PhoneLifecyclePhase.BACKGROUND, 4),
    ), observed)
    assertEquals(mapOf("phase" to "background", "seq" to 4), lifecycle.current().toMap())
    unsubscribe()
    assertEquals(PhoneLifecycleState(PhoneLifecyclePhase.ACTIVE, 5), lifecycle.transition(PhoneLifecyclePhase.ACTIVE))
    assertEquals(3, observed.size)
  }
  @Test fun fenceExemptsMountedPersonTabOnInterruptedAndSuspendsAllOnBackground() {
    val ledger = PoolLedger()
    ledger.create("person")
    ledger.create("agent")
    val tracker = PendingFenceTracker()
    tracker.record(1, "stream-closed", BrowserFenceDisposition.requiresFullSuspend("stream-closed"))
    tracker.record(2, "interrupted", BrowserFenceDisposition.requiresFullSuspend("interrupted"))
    val interrupted = tracker.takePending()!!
    assertEquals(2, interrupted.epoch)
    assertFalse(interrupted.fullSuspend)
    val plan = ledger.applyFence(exemptTabId = if (interrupted.fullSuspend) null else "person")
    assertEquals("person", plan.exempted)
    assertEquals(listOf("agent"), plan.suspended)
    assertEquals(TabState.LIVE, ledger.state("person"))
    assertEquals(TabState.RETAINED, ledger.state("agent"))

    tracker.record(3, "background", BrowserFenceDisposition.requiresFullSuspend("background"))
    tracker.record(4, "manager-fenced", BrowserFenceDisposition.requiresFullSuspend("manager-fenced"))
    val bg = tracker.takePending()!!
    assertEquals(4, bg.epoch)
    assertFalse(bg.fullSuspend)
    assertFalse(bg.cancelPersonChooser)
    val bgPlan = ledger.applyFence(exemptTabId = if (bg.fullSuspend) null else "person")
    assertEquals("person", bgPlan.exempted)
    assertTrue(bgPlan.suspended.isEmpty())
    assertEquals(TabState.LIVE, ledger.state("person"))

    // Teardown reason followed by non-teardown fence latches cancelPersonChooser = true.
    tracker.record(5, "disposed", BrowserFenceDisposition.requiresFullSuspend("disposed"))
    tracker.record(6, "manager-fenced", BrowserFenceDisposition.requiresFullSuspend("manager-fenced"))
    val teardown = tracker.takePending()!!
    assertEquals(6, teardown.epoch)
    assertTrue(teardown.fullSuspend)
    assertTrue(teardown.cancelPersonChooser)
  }
  @Test fun restartingWhileActiveCleansUpOldTabsAndResumesTheNewBrowser() {
    val tracker = PendingFenceTracker()
    tracker.record(5, "disposed", true)
    tracker.record(6, "initialize", false)
    val restart = tracker.takePending()!!
    assertTrue(restart.fullSuspend)
    assertTrue(restart.cancelPersonChooser)
    assertTrue(restart.resume(true))
    assertFalse(restart.resume(false))
    tracker.record(7, "disposed", true)
    assertFalse(tracker.takePending()!!.resume(true))
  }
  @Test fun androidModuleExposesCurrentLifecycleWithoutProcessLifecycleOwner() {
    val repo = File(System.getProperty("phone.repo"))
    val module = repo.resolve("apps/mobile/modules/phone-browser/android/src/main/java/com/opensteer/phonebrowser/PhoneBrowserModule.kt").readText()
    val runtime = repo.resolve("apps/mobile/modules/phone-browser/android/src/main/java/com/opensteer/phonebrowser/PhoneBrowserRuntime.kt").readText()
    assertTrue(module.contains("Function(\"currentLifecycle\")"))
    assertTrue(module.contains("Function(\"currentEpoch\")"))
    assertFalse(module.contains("ProcessLifecycleOwner"))
    assertFalse(runtime.contains("ProcessLifecycleOwner"))
  }
  @Test fun pageCloseDestroysBeforeEmittingExactlyOneNativeTabReference() {
    val lifecycle = PageClose()
    var destroyed = false
    val events = mutableListOf<Map<String, Any?>>()
    val ref = mapOf("epoch" to 3, "sessionId" to "session", "tabId" to "tab", "generation" to 2)
    repeat(2) { lifecycle.close(ref, { assertFalse(destroyed); destroyed = true }, { assertTrue(destroyed); events.add(it) }) }
    assertEquals(listOf(ref + ("type" to "closed")), events)
  }
  @Test fun connectionEpochIsAdoptedAndNeverIndependentlyAdvanced() {
    val gate = EpochGate()
    gate.adopt(7)
    assertEquals(7, gate.epoch)
    gate.adopt(7)
    assertThrows(BrowserFailure::class.java) { gate.adopt(6) }
    assertThrows(BrowserFailure::class.java) { gate.check(6) }
    gate.adopt(8)
    assertThrows(BrowserFailure::class.java) { gate.check(7) }
  }
  @Test fun expoNamesTrackTheSharedFacadeAndProps() {
    val repo = File(System.getProperty("phone.repo"))
    val facade = repo.resolve("apps/mobile/modules/phone-browser/index.ts").readText()
    val module = repo.resolve("apps/mobile/modules/phone-browser/android/src/main/java/com/opensteer/phonebrowser/PhoneBrowserModule.kt").readText()
    val event = Regex("native\\.addListener\\(\"([^\"]+)\"").find(facade)!!.groupValues[1]
    assertTrue(module.contains("Events(\"$event\")"))
    assertTrue(module.contains("sendEvent(\"$event\", event)"))
    val methods = Regex("native\\.([A-Za-z]+)\\(").findAll(facade).map { it.groupValues[1] }.filter { it != "addListener" }.toSet()
    for (method in methods) assertTrue("Missing $method", Regex("(?:AsyncFunction|Function)\\(\"$method\"\\)").containsMatchIn(module))
    val views = Regex("\"(PhoneBrowser(?:Host|Picture|Download))\"").findAll(facade).map { it.groupValues[1] }.toSet()
    for (view in views) assertTrue("Missing $view", module.contains("Name(\"$view\")"))
    for (prop in listOf("hostId", "tabId", "downloadId")) assertTrue(module.contains("Prop(\"$prop\")"))
  }
}
