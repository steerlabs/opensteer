package com.opensteer.phonebrowser

import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.util.concurrent.AbstractExecutorService
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs

class CaptureAndDownloadPolicyTest {
  @Test fun agentCapturesKeepTheWebViewsPixelsWithinBounds() {
    assertEquals(1080 to 2160,CaptureRaster.size(1080.0,2160.0))
    assertThrows(BrowserFailure::class.java) { CaptureRaster.size(15360.0,8640.0) }
    assertThrows(BrowserFailure::class.java) { CaptureRaster.size(Double.NaN,8.0) }
  }
  @Test fun previewCaptureDimensionsScaleAndPreserveAspectRatio() {
    // 20:9 Android phone portrait -> exact 512px width, aspect preserved.
    assertEquals(512 to 1138, PreviewCapturePolicy.targetDimensions(1080, 2400, 512.0))
    // Landscape -> exact 512px width, aspect preserved.
    assertEquals(512 to 230, PreviewCapturePolicy.targetDimensions(2400, 1080, 512.0))
    // Narrower than maxWidth -> never upscaled.
    assertEquals(300 to 600, PreviewCapturePolicy.targetDimensions(300, 600, 512.0))
    // Requested maxWidth clamps to [64, 512] and falls back to 512 on non-finite values.
    assertEquals(512 to 1138, PreviewCapturePolicy.targetDimensions(1080, 2400, 2000.0))
    assertEquals(64 to 142, PreviewCapturePolicy.targetDimensions(1080, 2400, 10.0))
    assertEquals(512 to 1138, PreviewCapturePolicy.targetDimensions(1080, 2400, Double.NaN))
    assertEquals(512 to 1138, PreviewCapturePolicy.targetDimensions(1080, 2400, Double.POSITIVE_INFINITY))
    // Extreme aspect ratio shrinks proportionally within MAX_PIXELS and MAX_DIMENSION.
    val extreme = PreviewCapturePolicy.targetDimensions(1080, 4000, 512.0)!!
    assertTrue(extreme.first in 1..PreviewCapturePolicy.MAX_WIDTH)
    assertTrue(extreme.second in 1..PreviewCapturePolicy.MAX_DIMENSION)
    assertTrue(extreme.first.toLong() * extreme.second.toLong() <= PreviewCapturePolicy.MAX_PIXELS)
    assertTrue(abs(extreme.first.toDouble() / extreme.second - 1080.0 / 4000.0) < 0.01)
    val ultraTall = PreviewCapturePolicy.targetDimensions(400, 4000, 512.0)!!
    assertEquals(PreviewCapturePolicy.MAX_DIMENSION, ultraTall.second)
    assertTrue(ultraTall.first.toLong() * ultraTall.second.toLong() <= PreviewCapturePolicy.MAX_PIXELS)
    // Zero or negative source dimensions return null.
    assertNull(PreviewCapturePolicy.targetDimensions(0, 1000, 512.0))
    assertNull(PreviewCapturePolicy.targetDimensions(1000, 0, 512.0))
    assertNull(PreviewCapturePolicy.targetDimensions(-10, 1000, 512.0))
  }
  @Test fun previewCaptureQualityClampsToBoundedJpegScale() {
    assertEquals(60, PreviewCapturePolicy.clampQuality(60.0))
    assertEquals(60, PreviewCapturePolicy.clampQuality(59.6))
    assertEquals(20, PreviewCapturePolicy.clampQuality(0.0))
    assertEquals(20, PreviewCapturePolicy.clampQuality(-15.0))
    assertEquals(20, PreviewCapturePolicy.clampQuality(19.0))
    assertEquals(90, PreviewCapturePolicy.clampQuality(100.0))
    assertEquals(90, PreviewCapturePolicy.clampQuality(150.0))
    assertEquals(60, PreviewCapturePolicy.clampQuality(Double.NaN))
    assertEquals(60, PreviewCapturePolicy.clampQuality(Double.NEGATIVE_INFINITY))
  }
  @Test fun previewCapturePolicyValidatesGenerationAndDocumentIdentity() {
    assertTrue(PreviewCapturePolicy.matches(2, "doc-1", 2, "doc-1"))
    assertTrue(PreviewCapturePolicy.matches(2, "doc-1", null, null))
    assertTrue(PreviewCapturePolicy.matches(2, "doc-1", 2, null))
    assertTrue(PreviewCapturePolicy.matches(2, "doc-1", null, "doc-1"))
    assertFalse(PreviewCapturePolicy.matches(2, "", 2, ""))
    assertFalse(PreviewCapturePolicy.matches(2, null, 2, null))
    assertFalse(PreviewCapturePolicy.matches(3, "doc-1", 2, "doc-1"))
    assertFalse(PreviewCapturePolicy.matches(2, "doc-2", 2, "doc-1"))
    assertEquals(true to null, PreviewCapturePolicy.parseExpectedGeneration(null))
    assertEquals(true to 4, PreviewCapturePolicy.parseExpectedGeneration(4.0))
    assertEquals(false to null, PreviewCapturePolicy.parseExpectedGeneration(-1.0))
    assertEquals(false to null, PreviewCapturePolicy.parseExpectedGeneration(2.5))
    assertEquals(false to null, PreviewCapturePolicy.parseExpectedGeneration(Double.NaN))
    assertEquals(false to null, PreviewCapturePolicy.parseExpectedGeneration(1e20))
  }
  @Test fun phoneBrowserRecordsAreOptimized() {
    val repo = File(System.getProperty("phone.repo"))
    val records = repo.resolve("apps/mobile/modules/phone-browser/android/src/main/java/com/opensteer/phonebrowser/BrowserRecords.kt").readText()
    val pageHost = repo.resolve("apps/mobile/modules/phone-browser/android/src/main/java/com/opensteer/phonebrowser/PageHost.kt").readText()
    val concreteClasses = Regex("(?m)^class\\s+([A-Za-z0-9_]+)\\s*:\\s*(EpochRecord|TabRefRecord|DocumentRef|Record)").findAll(records).toList()
    assertTrue(concreteClasses.size >= 25)
    for (match in concreteClasses) {
      val before = records.substring(0, match.range.first).trimEnd()
      assertTrue("Missing @OptimizedRecord on ${match.groupValues[1]}", before.endsWith("@OptimizedRecord"))
    }
    assertTrue(pageHost.contains("@OptimizedRecord\nclass BarInsetsRecord"))
  }

  /** Manual queue executor so tests can deterministically trigger `shutdownNow()` while tasks are queued. */
  private class QueuedTestExecutor : AbstractExecutorService() {
    private val queue = ArrayDeque<Runnable>()
    private var shutDown = false

    override fun execute(command: Runnable) {
      if (shutDown) throw java.util.concurrent.RejectedExecutionException("closed")
      queue.addLast(command)
    }

    override fun shutdown() { shutDown = true }

    override fun shutdownNow(): MutableList<Runnable> {
      shutDown = true
      val dropped = queue.toMutableList()
      queue.clear()
      return dropped
    }

    override fun isShutdown(): Boolean = shutDown
    override fun isTerminated(): Boolean = shutDown && queue.isEmpty()
    override fun awaitTermination(timeout: Long, unit: TimeUnit): Boolean = isTerminated
    fun drainOne(): Boolean {
      val next = queue.removeFirstOrNull() ?: return false
      next.run()
      return true
    }
  }

  @Test fun captureCoordinatorNormalLifecycleRecyclesOnceClearsBusyAndDeliversResult() {
    val mainQueue = ArrayDeque<Runnable>()
    val worker = Executors.newSingleThreadExecutor()
    try {
      val coordinator = CaptureTaskCoordinator(worker) { task -> mainQueue.addLast(task); true }
      assertTrue(coordinator.idle)
      assertTrue(coordinator.tryAcquireSlot())
      assertFalse(coordinator.idle)
      assertFalse(coordinator.tryAcquireSlot())

      val recycles = AtomicInteger(0)
      val delivered = CopyOnWriteArrayList<String?>()
      val cancelled = AtomicInteger(0)
      val workerDone = CountDownLatch(1)

      coordinator.submit(
        encodeOnWorker = { "encoded-jpeg-base64" },
        recycleResource = {
          recycles.incrementAndGet()
          workerDone.countDown()
        },
        deliverOnMain = { delivered.add(it) },
        cancelSettlement = { cancelled.incrementAndGet() },
      )

      assertTrue(workerDone.await(5, TimeUnit.SECONDS))
      // Wait briefly for postToMain to enqueue after recycle.
      val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
      while (mainQueue.isEmpty() && System.nanoTime() < deadline) Thread.sleep(5)
      assertEquals(1, mainQueue.size)
      assertEquals(1, recycles.get())
      assertFalse(coordinator.idle)

      mainQueue.removeFirst().run()
      assertTrue(coordinator.idle)
      assertEquals(listOf("encoded-jpeg-base64"), delivered)
      assertEquals(0, cancelled.get())
      assertEquals(1, recycles.get())
    } finally {
      worker.shutdownNow()
    }
  }

  @Test fun captureCoordinatorShutdownWhileQueuedRecyclesClearsBusyAndSettlesOnce() {
    val executor = QueuedTestExecutor()
    val mainQueue = ArrayDeque<Runnable>()
    val coordinator = CaptureTaskCoordinator(executor) { task -> mainQueue.addLast(task); true }

    assertTrue(coordinator.tryAcquireSlot())
    val recycles = AtomicInteger(0)
    val encoded = AtomicInteger(0)
    val delivered = AtomicInteger(0)
    val cancelled = AtomicInteger(0)

    coordinator.submit(
      encodeOnWorker = { encoded.incrementAndGet(); "never-runs" },
      recycleResource = { recycles.incrementAndGet() },
      deliverOnMain = { delivered.incrementAndGet() },
      cancelSettlement = { cancelled.incrementAndGet() },
    )
    assertFalse(coordinator.idle)

    // Shutdown immediately while task is still queued (unstarted) in executor.
    coordinator.close()
    assertTrue(coordinator.isClosed)
    assertTrue(coordinator.idle)
    assertEquals(1, recycles.get())
    assertEquals(0, encoded.get())
    assertEquals(0, delivered.get())
    assertEquals(1, cancelled.get())

    // Repeated close and post-close acquire must be safe no-ops.
    coordinator.close()
    assertFalse(coordinator.tryAcquireSlot())
    assertEquals(1, recycles.get())
    assertEquals(1, cancelled.get())
  }

  @Test fun captureCoordinatorShutdownWhileInFlightAvoidsConcurrentRecycleAndSettlesCancelledOnce() {
    val worker = Executors.newSingleThreadExecutor()
    val mainQueue = CopyOnWriteArrayList<Runnable>()
    try {
      val coordinator = CaptureTaskCoordinator(worker) { task -> mainQueue.add(task); true }
      assertTrue(coordinator.tryAcquireSlot())

      val encodeStarted = CountDownLatch(1)
      val allowFinish = CountDownLatch(1)
      val encodingActive = AtomicBoolean(false)
      val concurrentRecycleDetected = AtomicBoolean(false)
      val recycles = AtomicInteger(0)
      val delivered = AtomicInteger(0)
      val cancelled = AtomicInteger(0)

      coordinator.submit(
        encodeOnWorker = {
          encodingActive.set(true)
          try {
            encodeStarted.countDown()
            while (allowFinish.count > 0) {
              try {
                allowFinish.await(5, TimeUnit.SECONDS)
              } catch (_: InterruptedException) {
                // Native Bitmap.compress() is non-interruptible JNI work; hold until released to
                // verify close() never recycles concurrently while encoding is still in-flight.
              }
            }
            "late-base64"
          } finally {
            encodingActive.set(false)
          }
        },
        recycleResource = {
          if (encodingActive.get()) concurrentRecycleDetected.set(true)
          recycles.incrementAndGet()
        },
        deliverOnMain = { delivered.incrementAndGet() },
        cancelSettlement = { cancelled.incrementAndGet() },
      )

      assertTrue(encodeStarted.await(5, TimeUnit.SECONDS))
      // Shut down while worker is actively inside encodeOnWorker (compressing bitmap).
      coordinator.close()
      assertEquals("Must never recycle bitmap while worker is mid-encode", 0, recycles.get())
      assertFalse(concurrentRecycleDetected.get())

      allowFinish.countDown()
      val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
      while (mainQueue.isEmpty() && System.nanoTime() < deadline) Thread.sleep(5)
      assertEquals(1, mainQueue.size)
      assertEquals(1, recycles.get())
      assertFalse(concurrentRecycleDetected.get())

      mainQueue.removeAt(0).run()
      assertTrue(coordinator.idle)
      assertEquals(0, delivered.get())
      assertEquals(1, cancelled.get())
      assertEquals(1, recycles.get())
    } finally {
      worker.shutdownNow()
    }
  }

  @Test fun captureCoordinatorSettlesCleanlyWhenMainPostRejectsOrSubmitOccursAfterClose() {
    val executor = QueuedTestExecutor()
    val coordinator = CaptureTaskCoordinator(executor) { false }

    // Main-thread handler rejects posting delivery -> fallback settles cancelled once and frees busy slot.
    assertTrue(coordinator.tryAcquireSlot())
    val recycles = AtomicInteger(0)
    val cancelled = AtomicInteger(0)
    coordinator.submit(
      encodeOnWorker = { "ok" },
      recycleResource = { recycles.incrementAndGet() },
      deliverOnMain = { fail("deliverOnMain must not run when postToMain returns false") },
      cancelSettlement = { cancelled.incrementAndGet() },
    )
    assertTrue(executor.drainOne())
    assertTrue(coordinator.idle)
    assertEquals(1, recycles.get())
    assertEquals(1, cancelled.get())

    // Worker-only capture cancelled while queued settles once and recycles bitmap once.
    val workerOnlyCoordinator = CaptureTaskCoordinator(QueuedTestExecutor()) { true }
    assertTrue(workerOnlyCoordinator.tryAcquireSlot())
    val woRecycles = AtomicInteger(0)
    val woCancelled = AtomicInteger(0)
    workerOnlyCoordinator.submitWorkerOnly(
      runOnWorker = { fail("queued worker-only task must not run after close") },
      recycleResource = { woRecycles.incrementAndGet() },
      cancelSettlement = { woCancelled.incrementAndGet() },
    )
    workerOnlyCoordinator.close()
    assertTrue(workerOnlyCoordinator.idle)
    assertEquals(1, woRecycles.get())
    assertEquals(1, woCancelled.get())

    // Submitting directly after close still recycles, clears busy, and settles once.
    val postCloseRecycles = AtomicInteger(0)
    val postCloseCancelled = AtomicInteger(0)
    workerOnlyCoordinator.submit(
      encodeOnWorker = { fail("must not run after close") },
      recycleResource = { postCloseRecycles.incrementAndGet() },
      deliverOnMain = { fail("must not deliver after close") },
      cancelSettlement = { postCloseCancelled.incrementAndGet() },
    )
    assertEquals(1, postCloseRecycles.get())
    assertEquals(1, postCloseCancelled.get())
  }

  @Test fun validatedProfileRegistryEnforcesGuestAndErasureInvariantsInMemory() {
    val registry = ValidatedProfileRegistry()
    val storage = java.util.UUID.randomUUID().toString()
    fun entry(handle: String, guest: Boolean = false, initialized: Boolean = true, deletionId: String? = null, deleted: Boolean = false) =
      ProfileEntry(
        handle = handle,
        name = "opensteer_pb_${handle.replace("-", "")}",
        binding = ProfileBinding("dep", "runner", storage, "prof-$handle", "bind-$handle"),
        guest = guest,
        initialized = initialized,
        deletionId = deletionId,
        deleted = deleted,
      )

    val named = entry("11111111-1111-1111-1111-111111111111")
    val guest = entry("22222222-2222-2222-2222-222222222222", guest = true, deletionId = "guest:222")

    // Fail-closed before full validation.
    assertNull(registry.previewToken(named.handle, named, denied = false))

    // Guest profiles are never preview-authorized even if recorded.
    registry.recordValidated(guest)
    assertNull(registry.previewToken(guest.handle, guest, denied = false))

    // Validated non-guest initialized profile authorizes in memory with zero I/O.
    registry.recordValidated(named)
    val token = registry.previewToken(named.handle, named, denied = false)
    assertNotNull(token)
    assertTrue(registry.isTokenStillValid(named.handle, named, denied = false, expectedToken = token!!))

    // Denied, tombstoned, deleted, or uninitialized entry immediately fails closed.
    assertFalse(registry.isTokenStillValid(named.handle, named, denied = true, expectedToken = token))
    assertFalse(registry.isTokenStillValid(named.handle, named.copy(deletionId = "del-1"), denied = false, expectedToken = token))
    assertFalse(registry.isTokenStillValid(named.handle, named.copy(deleted = true), denied = false, expectedToken = token))
    assertFalse(registry.isTokenStillValid(named.handle, named.copy(initialized = false), denied = false, expectedToken = token))

    // Explicit revocation invalidates both in-flight tokens and future lookups until re-validated.
    registry.recordValidated(named)
    val preEraseToken = registry.previewToken(named.handle, named, denied = false)!!
    registry.revoke(named.handle)
    assertNull(registry.previewToken(named.handle, named, denied = false))
    assertFalse(registry.isTokenStillValid(named.handle, named, denied = false, expectedToken = preEraseToken))

    // Even if re-validated later, an old pre-erasure token stays permanently rejected.
    registry.recordValidated(named)
    val freshToken = registry.previewToken(named.handle, named, denied = false)!!
    assertNotEquals(preEraseToken, freshToken)
    assertFalse(registry.isTokenStillValid(named.handle, named, denied = false, expectedToken = preEraseToken))
    assertTrue(registry.isTokenStillValid(named.handle, named, denied = false, expectedToken = freshToken))
  }
  @Test fun downloadRefetchesCannotAddProfileCookiesToAnotherOrigin() {
    assertTrue(DownloadCookies.maySend("https://bank.example/page","https://bank.example/file"))
    assertTrue(DownloadCookies.maySend("https://bank.example:443/page","https://bank.example/file"))
    assertFalse(DownloadCookies.maySend("https://other.example/page","https://bank.example/file"))
    assertFalse(DownloadCookies.maySend("http://bank.example/page","https://bank.example/file"))
    assertFalse(DownloadCookies.maySend("https://bank.example:444/page","https://bank.example/file"))
    assertFalse(DownloadCookies.maySend("about:blank","https://bank.example/file"))
  }
  @Test fun navigationAllowsExactAboutBlankWhileDownloadUrlValidationStaysHttpHttpsOnly() {
    assertEquals("about:blank", BrowserUrlPolicy.validateNavigationTarget("about:blank"))
    assertEquals("https://example.test/page", BrowserUrlPolicy.validateNavigationTarget("https://example.test/page"))
    assertEquals("http://example.test/page", BrowserUrlPolicy.validateNavigationTarget("http://example.test/page"))
    assertThrows(BrowserFailure::class.java) { BrowserUrlPolicy.validateNavigationTarget("about:blank?x=1") }
    assertThrows(BrowserFailure::class.java) { BrowserUrlPolicy.validateNavigationTarget("about:srcdoc") }
    assertThrows(BrowserFailure::class.java) { BrowserUrlPolicy.validateNavigationTarget("javascript:alert(1)") }
    assertThrows(BrowserFailure::class.java) { BrowserUrlPolicy.validateNavigationTarget("file:///etc/passwd") }
    // Downloads (validateBrowserUrl -> validateHttpUrl) MUST remain strictly HTTP/HTTPS-only.
    assertThrows(BrowserFailure::class.java) { BrowserUrlPolicy.validateHttpUrl("about:blank") }
    assertEquals("https://example.test/file.pdf", BrowserUrlPolicy.validateHttpUrl("https://example.test/file.pdf"))
  }
}
