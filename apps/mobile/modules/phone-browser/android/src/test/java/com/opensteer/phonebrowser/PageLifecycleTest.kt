package com.opensteer.phonebrowser

import org.junit.Assert.*
import org.junit.Test
import java.io.File

class PageLifecycleTest {
  @Test fun personPickerSurvivesAnEpochFenceAndActivityStopButNotTeardownOrReplacedPage() {
    val person = PageChooser(3, 1, "document", true)
    assertTrue(person.survivesFence())
    assertFalse(person.shouldCancelOnFence(fullSuspend = false, cancelPersonChooser = false))
    // Activity onStop ("background") triggers fullSuspend = true, cancelPersonChooser = false:
    // fullscreen Android system document picker MUST survive Activity onStop.
    assertTrue(BrowserFenceDisposition.requiresFullSuspend("background"))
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
    assertTrue(bg.fullSuspend)
    assertFalse(bg.cancelPersonChooser)
    val bgPlan = ledger.applyFence(exemptTabId = if (bg.fullSuspend) null else "person")
    assertNull(bgPlan.exempted)
    assertEquals(listOf("person"), bgPlan.suspended)
    assertEquals(TabState.RETAINED, ledger.state("person"))

    // Teardown reason followed by non-teardown fence latches cancelPersonChooser = true.
    tracker.record(5, "disposed", BrowserFenceDisposition.requiresFullSuspend("disposed"))
    tracker.record(6, "manager-fenced", BrowserFenceDisposition.requiresFullSuspend("manager-fenced"))
    val teardown = tracker.takePending()!!
    assertEquals(6, teardown.epoch)
    assertTrue(teardown.fullSuspend)
    assertTrue(teardown.cancelPersonChooser)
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
