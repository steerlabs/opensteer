package com.opensteer.phonebrowser

import org.junit.Assert.*
import org.junit.Test

class BrowserStateTest {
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
    val pool = PoolLedger()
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
}
