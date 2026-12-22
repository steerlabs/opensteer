package com.opensteer.phonebrowser

import org.junit.Assert.*
import org.junit.Test

class BrowserStateTest {
  @Test fun onlyInPageSchemesOpenInsideWebView() {
    for (allowed in listOf(
      "http://example.com/",
      "https://m.facebook.com/login",
      "HTTP://EXAMPLE.COM/",
      "HTTPS://M.FACEBOOK.COM/",
      "about:blank",
      "blob:https://example.com/1234",
      "data:text/html,<h1>ok</h1>",
    )) {
      assertTrue(allowed, BrowserUrlPolicy.opensInPage(allowed))
    }
    for (blocked in listOf(
      "fb://profile/123",
      "intent://scan/#Intent;scheme=zxing;end",
      "mailto:hello@example.com",
      "tel:+15551234567",
      "sms:+15551234567",
      "javascript:void(0)",
      "market://details?id=com.example",
      "http",
      "",
      "://missing-scheme",
    )) {
      assertFalse(blocked, BrowserUrlPolicy.opensInPage(blocked))
    }
  }

  @Test fun onlyMailPhoneAndMessageLinksMayOpenAnotherApp() {
    for (allowed in listOf("mailto:hello@example.com", "TEL:+15551234567", "sms:+15551234567")) {
      assertTrue(allowed, BrowserUrlPolicy.opensOtherApp(allowed))
    }
    for (blocked in listOf("https://example.com/mailto:a", "intent://scan/#Intent;scheme=tel;end", "file:///sdcard/x", "market://details?id=com.example", "tel", "")) {
      assertFalse(blocked, BrowserUrlPolicy.opensOtherApp(blocked))
    }
  }

  @Test fun preCommitCancellationNeverErasesAnAlreadyStartedCommit() {
    val navigation = BrowserNavigation()
    val url = "https://example.org/204"
    navigation.begin(url)
    assertTrue(navigation.isPendingPreCommit)
    assertTrue(navigation.canSettlePreCommitFinish(url, "https://example.org/start"))
    assertFalse(navigation.canSettlePreCommitFinish(url, url))
    assertFalse(navigation.canSettlePreCommitFinish("https://other.example/", "https://example.org/start"))

    // Once onPageStarted fires (commit), cancellation guards must NOT erase the committed page.
    navigation.markStarted()
    assertFalse(navigation.isPendingPreCommit)
    assertFalse(navigation.canSettlePreCommitFinish(url, "https://example.org/start"))

    // After stop(), no pending pre-commit attempt remains.
    navigation.stop()
    assertFalse(navigation.isPendingPreCommit)
    assertFalse(navigation.canSettlePreCommitFinish(url, "https://example.org/start"))
  }

  @Test fun onlyBareOriginsMayGainATrailingSlash() {
    val navigation = BrowserNavigation()
    val first = navigation.begin("https://example.org")
    assertTrue(navigation.finish(first, "https://example.org/"))
    val second = navigation.begin("https://example.org/app")
    assertFalse(navigation.fail(second, "https://example.org/app/", -2, "late"))
    assertTrue(navigation.finish(second, "https://example.org/app"))
  }

  @Test fun onlyTheCurrentAttemptCanFailAndRetryUsesItsUrl() {
    val navigation = BrowserNavigation()
    val url = "https://krillion.com/"
    val old = navigation.begin(url)
    val next = navigation.begin(url)
    assertFalse(navigation.fail(old, url, -2, "late DNS"))
    assertTrue(navigation.finish(next, url))
    assertFalse(navigation.fail(next, url, -7, "after commit"))
    val aborted = navigation.begin(url)
    assertTrue(navigation.fail(aborted, url, -1, "net::ERR_ABORTED"))
    assertNull(navigation.error)
    assertNull(navigation.pending)
    val cancelled = navigation.begin(url)
    navigation.stop()
    assertFalse(navigation.fail(cancelled, url, -6, "cancelled"))
    assertNull(navigation.error)
    for ((code, kind) in listOf(-2 to "dns", -6 to "connection-refused", -8 to "timeout", -7 to "offline", -11 to "tls")) {
      val attempt = navigation.begin(url)
      assertFalse(navigation.fail(attempt, "https://another.example/", code, "late"))
      assertTrue(navigation.fail(attempt, url, code, "failure"))
      assertEquals(kind, navigation.error?.get("kind"))
      assertEquals(url, navigation.failedUrl)
      assertNull(navigation.pending)
    }
    navigation.crash(url)
    assertEquals("crashed", navigation.error?.get("kind"))
    navigation.begin(navigation.failedUrl!!)
    assertEquals(url, navigation.pending)
    assertNull(navigation.error)
  }

  @Test fun boundedHistoryKeepsAbsolutePositions() {
    assertEquals(0..1, BrowserNavigation.historyWindow(0, 2))
    assertEquals(15..64, BrowserNavigation.historyWindow(40, 100))
    assertEquals(50..99, BrowserNavigation.historyWindow(99, 100))
  }

  @Test fun popupsAreRetainedEvenWhenBothLiveSlotsAreOccupied() {
    val pool = PoolLedger(retainedLimit = 2)
    pool.create("person"); pool.show("person")
    pool.create("agent")
    pool.reserve("failed")
    pool.destroy("failed")
    for (id in listOf("first", "second", "third")) {
      pool.reserve(id)
      assertEquals(if (id == "third") listOf("first") else emptyList<String>(), pool.retain(id))
    }
    assertEquals(listOf("second", "third"), pool.retainedIds())
    assertEquals(TabState.LIVE, pool.state("person"))
    assertEquals(TabState.LIVE, pool.state("agent"))
  }

  @Test fun queuedCallsCannotCrossAFence() {
    val gate = EpochGate()
    val issued = gate.epoch
    var mutations = 0
    val queued = { gate.execute(issued) { mutations++ } }
    gate.advance()
    assertEquals("stale-epoch", assertThrows(BrowserFailure::class.java) { queued() }.reason)
    assertEquals(0, mutations)
    gate.execute(gate.epoch) { mutations++ }
    assertEquals(1, mutations)
  }

  @Test fun twoLiveAndFourRetainedAreGlobalBounds() {
    val pool = PoolLedger(retainedLimit = 3)
    pool.create("person"); pool.create("actor")
    assertEquals("target-suspended", assertThrows(BrowserFailure::class.java) { pool.create("third") }.reason)
    pool.retain("person")
    pool.create("third")
    assertThrows(BrowserFailure::class.java) { pool.resume("person") }
    assertEquals(TabState.RETAINED, pool.state("person"))
    pool.retain("actor"); pool.retain("third")
    pool.create("fourth"); pool.retain("fourth")
    pool.resume("person"); pool.retain("person")
    pool.create("fifth")
    assertEquals(listOf("actor"), pool.retain("fifth"))
    assertEquals(TabState.DISCARDED, pool.state("actor"))
    assertEquals(listOf("third", "fourth", "person", "fifth"), pool.retainedIds())
    assertEquals(TabState.RETAINED, pool.resume("person"))
  }

  @Test fun theShownPageIsRememberedUntilItIsNoLongerLive() {
    val pool = PoolLedger()
    pool.create("person"); pool.create("agent")
    pool.show("person")
    // Its screen may leave first. The page still holds its place until the next one takes it.
    assertEquals("person", pool.shown)
    assertThrows(BrowserFailure::class.java) { pool.create("next") }
    pool.retain(pool.shown!!)
    assertEquals(null, pool.shown)
    pool.create("next"); pool.show("next")
    // An agent may take up a page the person left. It is not the person's to put away again.
    pool.retain("agent"); pool.resume("person")
    assertEquals("next", pool.shown)
    pool.discard("next")
    assertEquals(null, pool.shown)
    pool.resume("next"); pool.show("next"); pool.destroy("next")
    assertEquals(null, pool.shown)
    pool.show("person")
    pool.applyFence()
    assertEquals(null, pool.shown)
  }

  @Test fun makingRoomForAPageNeverLetsThatPageGo() {
    val pool = PoolLedger()
    for (id in listOf("a", "b", "c", "d")) { pool.create(id); pool.retain(id) }
    pool.create("e")
    // Five pages fit: one shown and four kept. Going round them reloads none.
    for ((from, to) in listOf("e" to "a", "a" to "b", "b" to "c", "c" to "d", "d" to "e")) {
      assertEquals(emptyList<String>(), pool.retain(from, next = to))
      assertEquals(TabState.RETAINED, pool.resume(to))
    }
    // The tab grid stands over the page, so it is put away before the next one is chosen.
    for ((from, to) in listOf("e" to "a", "a" to "b", "b" to "c", "c" to "d", "d" to "e")) {
      assertEquals(emptyList<String>(), pool.retain(from))
      pool.resume(to); pool.show(to)
    }
    pool.reserve("f")
    assertEquals(listOf("a"), pool.retain("e", next = "f"))
  }

  @Test fun anchorsUseElementDisplacementAndClampTheFallback() {
    assertEquals(1050.0, AnchorMath.offset(900.0, 140.0, -10.0, 2000.0), 0.001)
    assertEquals(700.0, AnchorMath.offset(900.0, null, -10.0, 700.0), 0.001)
    assertEquals(0.0, AnchorMath.offset(30.0, -400.0, 10.0, 500.0), 0.001)
    assertEquals(0.0, AnchorMath.offset(30.0, null, 0.0, -5.0), 0.001)
  }

  @Test fun markersNeverGuessFromOtherTargets() {
    assertEquals("owned", TargetMarkers.match("fresh", mapOf("foreign" to null, "owned" to "fresh")))
    assertThrows(BrowserFailure::class.java) { TargetMarkers.match("fresh", mapOf("foreign" to "old")) }
    assertThrows(BrowserFailure::class.java) { TargetMarkers.match("fresh", mapOf("first" to "fresh", "second" to "fresh")) }
  }

  @Test fun epochGateSerializesAdoptWithExecute() {
    val gate = EpochGate()
    val entered = java.util.concurrent.CountDownLatch(1)
    val allowFinish = java.util.concurrent.CountDownLatch(1)
    val observedDuringExecute = java.util.concurrent.atomic.AtomicInteger(-1)
    val order = java.util.Collections.synchronizedList(mutableListOf<String>())

    val execThread = Thread {
      gate.execute(0) {
        entered.countDown()
        assertTrue(allowFinish.await(2, java.util.concurrent.TimeUnit.SECONDS))
        observedDuringExecute.set(gate.epoch)
        order.add("execute-done")
      }
    }
    execThread.start()
    assertTrue(entered.await(2, java.util.concurrent.TimeUnit.SECONDS))

    val adoptThread = Thread {
      gate.adopt(1)
      order.add("adopt-done")
    }
    adoptThread.start()
    Thread.sleep(50)
    allowFinish.countDown()
    execThread.join(2000)
    adoptThread.join(2000)

    assertEquals(0, observedDuringExecute.get())
    assertEquals(listOf("execute-done", "adopt-done"), order)
    assertEquals(1, gate.epoch)
    assertEquals("stale-epoch", assertThrows(BrowserFailure::class.java) { gate.execute(0) {} }.reason)
  }

  @Test fun progressCoalescerThrottlesIntermediatesAndEmitsBoundariesImmediately() {
    val coalescer = ProgressCoalescer(minIntervalMs = 55L)
    assertEquals(ProgressCoalescer.Decision.Emit(0.0), coalescer.evaluate(0, 1000L))
    assertEquals(ProgressCoalescer.Decision.Drop, coalescer.evaluate(0, 1010L))
    assertEquals(ProgressCoalescer.Decision.Delayed(35L), coalescer.evaluate(25, 1020L))
    assertEquals(0.37, coalescer.flush(37, 1055L)!!, 0.0001)
    assertNull(coalescer.flush(37, 1060L))
    assertEquals(ProgressCoalescer.Decision.Emit(1.0), coalescer.evaluate(100, 1070L))
    assertEquals(ProgressCoalescer.Decision.Drop, coalescer.evaluate(100, 1080L))
    coalescer.reset()
    assertEquals(ProgressCoalescer.Decision.Emit(0.1), coalescer.evaluate(10, 1085L))
  }

  @Test fun metadataFingerprintAndHistoryKeysSkipIdenticalSnapshots() {
    val base = TabMetadataFingerprint(
      generation = 1, documentId = "doc-1", geometryRevision = 2L, captureRevision = 0L,
      title = "Home", url = "https://example.com/", loading = true, navigationError = null,
      pendingUrl = null, progressPercent = 25, historyVersion = 1, residency = "live",
      canGoBack = false, canGoForward = false, width = 390, height = 844,
    )
    val same = base.copy()
    val changed = base.copy(progressPercent = 26)
    assertEquals(base, same)
    assertNotEquals(base, changed)

    val h1 = HistorySnapshotKey(0, listOf(HistoryEntryKey(0, "https://a.test/", "A")))
    val h2 = HistorySnapshotKey(0, listOf(HistoryEntryKey(0, "https://a.test/", "A")))
    val h3 = HistorySnapshotKey(0, listOf(HistoryEntryKey(0, "https://a.test/", "B")))
    assertEquals(h1, h2)
    assertNotEquals(h1, h3)
  }
}
