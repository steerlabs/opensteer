package com.opensteer.phonebrowser

import org.junit.Assert.*
import org.junit.Test

class AdoptionAndQualificationTest {
  private fun adopt(epoch: Int = 3, allocated: Int = 2, state: TabState = TabState.RETAINED,
    session: String = "old", generation: Int = 7, previousSession: String = "old", previousGeneration: Int = 7,
    store: String = "store", requested: String? = "store", guestOwner: String? = null, adoptLive: Boolean = false) =
    RetainedTabAdoption.require(epoch, allocated, state, session, generation, previousSession, previousGeneration, store, requested, guestOwner, adoptLive)

  @Test fun reconnectAdoptsOnlyTheExactRetainedAllocationAndStorage() {
    adopt()
    adopt(state = TabState.DISCARDED)
    adopt(requested = null, guestOwner = "old")
    assertThrows(BrowserFailure::class.java) { adopt(epoch = 2) }
    assertThrows(BrowserFailure::class.java) { adopt(epoch = 1) }
    assertThrows(BrowserFailure::class.java) { adopt(state = TabState.LIVE) }
    assertThrows(BrowserFailure::class.java) { adopt(previousSession = "other") }
    assertThrows(BrowserFailure::class.java) { adopt(previousGeneration = 6) }
    assertThrows(BrowserFailure::class.java) { adopt(requested = "other-store") }
    assertThrows(BrowserFailure::class.java) { adopt(requested = null) }
    assertThrows(BrowserFailure::class.java) { adopt(requested = null, guestOwner = "other") }
    assertThrows(BrowserFailure::class.java) { adopt(guestOwner = "old") }
  }

  @Test fun adoptLiveAdmitsStillLiveProfileTabOnReplacementSessionAndRejectsGuestOrStale() {
    // Still-live profile tab adopted on replacement session in the same epoch (channel-less) or newer epoch.
    adopt(epoch = 2, allocated = 2, state = TabState.LIVE, adoptLive = true)
    adopt(epoch = 3, allocated = 2, state = TabState.LIVE, adoptLive = true)
    RetainedTabAdoption.require(2, 2, TabState.LIVE, "local-1", 7, "local-1", 7, "store", null,
      "local-1", adoptLive = true, localGuestViewer = true)
    assertThrows(BrowserFailure::class.java) {
      RetainedTabAdoption.require(2, 2, TabState.LIVE, "old", 7, "old", 7, "store", null,
        "old", adoptLive = true, localGuestViewer = true)
    }
    // The adoptLive flag alone never grants access to a Guest.
    assertThrows(BrowserFailure::class.java) { adopt(epoch = 3, allocated = 2, state = TabState.LIVE, requested = null, guestOwner = "old", adoptLive = true) }
    // Older epoch, wrong store, or wrong generation still rejected.
    assertThrows(BrowserFailure::class.java) { adopt(epoch = 1, allocated = 2, state = TabState.LIVE, adoptLive = true) }
    assertThrows(BrowserFailure::class.java) { adopt(epoch = 3, allocated = 2, state = TabState.LIVE, requested = "other-store", adoptLive = true) }
    assertThrows(BrowserFailure::class.java) { adopt(epoch = 3, allocated = 2, state = TabState.LIVE, previousGeneration = 6, adoptLive = true) }
  }

  @Test fun aPassedSelfTestIsRememberedUntilAppWebViewOrAndroidChanges() {
    val file = java.io.File(java.nio.file.Files.createTempDirectory("self-test").toFile(), "phone-browser/self-test")
    val first = SelfTestProof(file, "app 1, WebView 133, Android 16")
    assertFalse(first.holds)
    first.keep()
    assertFalse("this process ran the test itself", first.holds)
    assertTrue(SelfTestProof(file, "app 1, WebView 133, Android 16").holds)
    assertFalse(SelfTestProof(file, "app 2, WebView 133, Android 16").holds)
    assertFalse(SelfTestProof(file, "app 1, WebView 134, Android 16").holds)
    file.writeText("app 1, Web")
    assertFalse("a write that was cut off", SelfTestProof(file, "app 1, WebView 133, Android 16").holds)
  }

  @Test fun debuggerShutdownFailureOnlyRemovesCdpAndNeverInventsOtherAbilities() {
    val receipts = mapOf("native browser" to true, "native input" to true, "native picture" to true,
      "native staging" to true, "passed" to true, "clipboard denial" to true)
    assertEquals(BrowserQualification(true, true, true, true), BrowserQualification.from(receipts, true, true))
    assertEquals(BrowserQualification(true, true, true, false), BrowserQualification.from(receipts, true, false))
    assertEquals(BrowserQualification(true, true, true, false), BrowserQualification.from(receipts, false, true))
    assertFalse(BrowserQualification.from(receipts - "clipboard denial", true, true).cdpBoundary)
    assertFalse(BrowserQualification.from(receipts - "native input", true, true).sharedControl)
    assertFalse(BrowserQualification.from(receipts - "native picture", true, true).sharedControl)
    assertFalse(BrowserQualification.from(receipts - "native staging", true, true).fileStaging)
    assertEquals(BrowserQualification(false, false, false, false), BrowserQualification.from(emptyMap(), true, true))
  }
}
