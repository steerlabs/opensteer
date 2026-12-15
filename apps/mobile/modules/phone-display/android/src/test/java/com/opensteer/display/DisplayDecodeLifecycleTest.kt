package com.opensteer.display

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class DisplayDecodeLifecycleTest {
  @Test fun destroyWithStalledDecoderAndQueuedFramesSettlesEveryAcceptedPromiseOnceBeforeCleanup() {
    val worker = Executors.newSingleThreadExecutor()
    try {
      val workerOpen = AtomicBoolean(true)
      val drainRemoved = AtomicInteger(0)
      val lifecycle = DisplayDecodeLifecycle(
        maxPending = 4,
        postToWorker = { task ->
          if (!workerOpen.get()) false
          else try {
            worker.execute(task)
            true
          } catch (_: Throwable) {
            false
          }
        },
        removeDrainCallback = { drainRemoved.incrementAndGet() },
      )

      val firstStarted = CountDownLatch(1)
      val releaseFirst = CountDownLatch(1)
      val cleanupDone = CountDownLatch(1)
      val events = CopyOnWriteArrayList<String>()

      val settleCounts = List(6) { AtomicInteger(0) }
      val settleValues = CopyOnWriteArrayList<Pair<Int, Boolean>>()
      val decodedIds = CopyOnWriteArrayList<Int>()
      val rejectedBeforeWorker = CopyOnWriteArrayList<Int>()

      // Frame 0: stalls on the serial decoder worker.
      assertTrue(
        lifecycle.submit(
          onRejectedBeforeWorker = { rejectedBeforeWorker.add(0) },
          settle = { accepted ->
            settleCounts[0].incrementAndGet()
            settleValues.add(0 to accepted)
            events.add("settle:0:$accepted")
          },
        ) {
          decodedIds.add(0)
          firstStarted.countDown()
          assertTrue(releaseFirst.await(5, TimeUnit.SECONDS))
          true
        },
      )
      assertTrue(firstStarted.await(5, TimeUnit.SECONDS))

      // Frames 1, 2, 3: queued behind the stalled Frame 0.
      for (id in 1..3) {
        assertTrue(
          lifecycle.submit(
            onRejectedBeforeWorker = { rejectedBeforeWorker.add(id) },
            settle = { accepted ->
              settleCounts[id].incrementAndGet()
              settleValues.add(id to accepted)
              events.add("settle:$id:$accepted")
            },
          ) {
            decodedIds.add(id)
            true
          },
        )
      }
      assertEquals(4, lifecycle.pending)

      // Frame 4: exceeds maxPending (4), rejected synchronously without posting.
      assertFalse(
        lifecycle.submit(
          onRejectedBeforeWorker = { rejectedBeforeWorker.add(4) },
          settle = { accepted ->
            settleCounts[4].incrementAndGet()
            settleValues.add(4 to accepted)
            events.add("settle:4:$accepted")
          },
        ) {
          decodedIds.add(4)
          true
        },
      )
      assertEquals(listOf(4), rejectedBeforeWorker)
      assertEquals(4, lifecycle.pending)

      // Teardown runs while Frame 0 is stalled and Frames 1..3 are queued in worker FIFO.
      var invalidated = false
      assertTrue(
        lifecycle.destroy(
          onStateInvalidated = { invalidated = true },
          onCleanup = {
            events.add("cleanup")
            assertEquals("pending must reach 0 before codec release/quit", 0, lifecycle.pending)
            workerOpen.set(false)
            cleanupDone.countDown()
          },
        ),
      )
      assertTrue(invalidated)
      assertEquals(1, drainRemoved.get())
      // Second destroy is a no-op.
      assertFalse(lifecycle.destroy(onCleanup = { events.add("cleanup-duplicate") }))
      // Cleanup MUST NOT have fired while Frame 0 is still running.
      assertEquals(1L, cleanupDone.count)

      // Frame 5: submitted after destroy() settles synchronously with false without touching worker.
      assertFalse(
        lifecycle.submit(
          onRejectedBeforeWorker = { rejectedBeforeWorker.add(5) },
          settle = { accepted ->
            settleCounts[5].incrementAndGet()
            settleValues.add(5 to accepted)
            events.add("settle:5:$accepted")
          },
        ) {
          decodedIds.add(5)
          true
        },
      )

      // Unblock stalled Frame 0 and wait for orderly worker teardown.
      releaseFirst.countDown()
      assertTrue(cleanupDone.await(5, TimeUnit.SECONDS))

      // Every frame (stalled, queued, overflowed, post-destroy) settled EXACTLY ONCE.
      for (id in 0..5) {
        assertEquals("Frame $id must settle exactly once", 1, settleCounts[id].get())
      }
      val byId = settleValues.toMap()
      assertEquals(true, byId[0])
      assertEquals(false, byId[1])
      assertEquals(false, byId[2])
      assertEquals(false, byId[3])
      assertEquals(false, byId[4])
      assertEquals(false, byId[5])

      // Queued frames 1..3 short-circuited on destroyed without running decodeTask.
      assertEquals(listOf(0), decodedIds)
      assertEquals(0, lifecycle.pending)

      // Cleanup ran strictly AFTER all already-queued frames settled.
      val cleanupIndex = events.indexOf("cleanup")
      assertTrue(cleanupIndex > 0)
      for (id in 0..3) {
        val settleIndex = events.indexOfFirst { it.startsWith("settle:$id:") }
        assertTrue("Frame $id must settle before cleanup ($events)", settleIndex in 0 until cleanupIndex)
      }
    } finally {
      worker.shutdownNow()
    }
  }

  @Test fun postFailureImmediatelyRestoresPendingAndSettlesPromiseOnce() {
    var rejected = 0
    val lifecycle = DisplayDecodeLifecycle(
      maxPending = 4,
      postToWorker = { false },
      removeDrainCallback = {},
    )
    val settled = mutableListOf<Boolean>()
    assertFalse(
      lifecycle.submit(
        onRejectedBeforeWorker = { rejected += 1 },
        settle = { settled.add(it) },
      ) { true },
    )
    assertEquals(1, rejected)
    assertEquals(listOf(false), settled)
    assertEquals(0, lifecycle.pending)

    // When worker is already stopped, destroy runs cleanup synchronously once.
    var cleanups = 0
    assertTrue(lifecycle.destroy(onCleanup = { cleanups += 1 }))
    assertFalse(lifecycle.destroy(onCleanup = { cleanups += 1 }))
    assertEquals(1, cleanups)
  }

  @Test fun concurrentSubmissionsRacingWithDestroySettleEveryPromiseExactlyOnce() {
    val worker = Executors.newSingleThreadExecutor()
    val producers = Executors.newFixedThreadPool(4)
    try {
      val lifecycle = DisplayDecodeLifecycle(
        maxPending = 4,
        postToWorker = { task ->
          try {
            worker.execute(task)
            true
          } catch (_: Throwable) {
            false
          }
        },
        removeDrainCallback = {},
      )
      val totalFrames = 200
      val settledCounts = Array(totalFrames) { AtomicInteger(0) }
      val allSubmitted = CountDownLatch(totalFrames)
      val cleanupDone = CountDownLatch(1)
      val cleanupCount = AtomicInteger(0)

      for (i in 0 until totalFrames) {
        producers.execute {
          lifecycle.submit(
            settle = { settledCounts[i].incrementAndGet() },
          ) {
            Thread.sleep(1)
            true
          }
          allSubmitted.countDown()
        }
        if (i == 40) {
          producers.execute {
            lifecycle.destroy(
              onCleanup = {
                cleanupCount.incrementAndGet()
                cleanupDone.countDown()
              },
            )
          }
        }
      }

      assertTrue(allSubmitted.await(10, TimeUnit.SECONDS))
      assertTrue(cleanupDone.await(10, TimeUnit.SECONDS))
      assertEquals(1, cleanupCount.get())
      assertEquals(0, lifecycle.pending)
      for (i in 0 until totalFrames) {
        assertEquals("Frame $i must settle exactly once", 1, settledCounts[i].get())
      }
    } finally {
      producers.shutdownNow()
      worker.shutdownNow()
    }
  }
}
