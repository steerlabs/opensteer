package com.opensteer.display

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneMediaSurfaceViewTest {
  @Test fun pauseReplacesVideoBeforeReleaseAndDoesNotCopyAStillOrProtectedPicture() {
    fun pause(preserve: Boolean, video: Boolean, frame: String?): List<String> {
      val events = mutableListOf<String>()
      pauseMediaPicture(
        preserve = preserve,
        showingVideo = video,
        copyVideo = { events.add("copy"); frame },
        showStill = { events.add("show $it") },
        clearPicture = { events.add("clear") },
        queueRelease = { events.add("release") },
      )
      return events
    }
    assertEquals(listOf("copy", "show frame", "release"), pause(true, true, "frame"))
    assertEquals(listOf("copy", "clear", "release"), pause(true, true, null))
    assertEquals(listOf("release"), pause(true, false, "still"))
    assertEquals(listOf("clear", "release"), pause(false, true, "private"))
    assertEquals(listOf("clear", "release"), pause(false, false, "private"))
  }

  private fun frameHeader(seq: Long, key: Boolean, width: Int = 1280, height: Int = 720) =
    MediaFrameHeader(
      flags = if (key) MediaFrameFlags.KEY else 0,
      codec = MediaCodecId.H264_ANNEX_B,
      stream = 1L,
      epoch = 1L,
      sequence = seq,
      keySequence = if (key) seq else 1L,
      payloadLength = 16,
      ptsMicros = seq * 1_000L,
      width = width,
      height = height,
    )

  @Test fun reportsMagnifiedPixelsUpToTheMediaLimit() {
    assertEquals(750, zoomedViewLongSide(750, 1.0))
    assertEquals(2250, zoomedViewLongSide(750, 3.0))
    assertEquals(750, zoomedViewLongSide(750, 0.5))
    assertEquals(750, zoomedViewLongSide(750, Double.NaN))
    assertEquals(4096, zoomedViewLongSide(1200, 4.0))
  }

  @Test fun asyncH264QueueHandlesInputBackpressureSupersedesOnIdrAndStashesPendingSurfaceKey() {
    val queue = AsyncH264Queue<String>(maxPendingSamples = 3)
    fun entry(seq: Long, key: Boolean) =
      AsyncH264Queue.PendingEntry(1L, 1L, frameHeader(seq, key), null, "f$seq")

    // Surface pending: stash valid first keyframe and supersede cleanly if a newer IDR arrives.
    assertNull(queue.stashSurfaceKeyframe(entry(1L, key = true)))
    assertTrue(queue.hasPendingSurfaceKey)
    val replaced = queue.stashSurfaceKeyframe(entry(2L, key = true))
    assertEquals(1L, replaced?.header?.sequence)
    val taken = queue.takeSurfaceKeyframe()
    assertEquals(2L, taken?.header?.sequence)
    assertFalse(queue.hasPendingSurfaceKey)

    // Backpressure: no input buffers available yet -> samples buffer cleanly without teardown.
    val q1 = queue.enqueueSample(entry(10L, key = true)) as AsyncH264Queue.EnqueueOutcome.Queued
    assertTrue(q1.superseded.isEmpty())
    val q2 = queue.enqueueSample(entry(11L, key = false)) as AsyncH264Queue.EnqueueOutcome.Queued
    assertTrue(q2.superseded.isEmpty())
    assertFalse(queue.hasPairReady())

    // Async callback delivers one input buffer -> drains FIFO pair (index=4, seq=10).
    queue.addAvailableInputBuffer(4)
    assertTrue(queue.hasPairReady())
    val pair = queue.pollPair()!!
    assertEquals(4, pair.first)
    assertEquals(10L, pair.second.header.sequence)
    assertEquals(1, queue.pendingSampleCount)

    // Newer IDR supersedes pending delta (seq=11) so credit is returned immediately.
    val q3 = queue.enqueueSample(entry(12L, key = true)) as AsyncH264Queue.EnqueueOutcome.Queued
    assertEquals(listOf(11L), q3.superseded.map { it.header.sequence })

    // Overflow on delta returns every buffered sample + incoming sample cleanly.
    queue.enqueueSample(entry(13L, key = false))
    queue.enqueueSample(entry(14L, key = false))
    val overflow = queue.enqueueSample(entry(15L, key = false)) as AsyncH264Queue.EnqueueOutcome.Overflow
    assertEquals(listOf(12L, 13L, 14L, 15L), overflow.dropped.map { it.header.sequence })
    assertEquals(0, queue.pendingSampleCount)
  }

  @Test fun fourGenerationOutputFenceBlocksStaleDecoderSubscriptionPictureAndSurface() {
    val meta = FencedFrameMeta(
      decoderGen = 3L,
      subscriptionGen = 7L,
      pictureGen = 11L,
      surfaceGen = 19L,
      header = frameHeader(1L, key = true),
      config = null,
    )
    assertTrue(
      shouldRenderFencedOutput(
        meta = meta,
        callbackDecoderGen = 3L,
        activeDecoderGen = 3L,
        activeSubscriptionGen = 7L,
        activePictureGen = 11L,
        activeSurfaceGen = 19L,
        visible = true,
        attached = true,
        destroyed = false,
        surfaceValid = true,
      ),
    )
    // Every individual generation mismatch or invalid surface/lifecycle must suppress render.
    assertFalse(shouldRenderFencedOutput(meta, 2L, 3L, 7L, 11L, 19L, true, true, false, true))
    assertFalse(shouldRenderFencedOutput(meta, 3L, 4L, 7L, 11L, 19L, true, true, false, true))
    assertFalse(shouldRenderFencedOutput(meta, 3L, 3L, 8L, 11L, 19L, true, true, false, true))
    assertFalse(shouldRenderFencedOutput(meta, 3L, 3L, 7L, 12L, 19L, true, true, false, true))
    assertFalse(shouldRenderFencedOutput(meta, 3L, 3L, 7L, 11L, 20L, true, true, false, true))
    assertFalse(shouldRenderFencedOutput(meta, 3L, 3L, 7L, 11L, 19L, true, true, false, false))
    assertFalse(shouldRenderFencedOutput(meta, 3L, 3L, 7L, 11L, 19L, false, true, false, true))
    assertFalse(shouldRenderFencedOutput(null, 3L, 3L, 7L, 11L, 19L, true, true, false, true))
  }

  @Test fun adaptiveCodecReuseAndCoherentMaxInputSize() {
    // 4-byte + 3-byte Annex-B start codes with SPS (0x67) + PPS (0x68) + IDR (0x65) at slice offset.
    val framed = byteArrayOf(
      9, 9, 9, 9, // header prefix bytes (ignored via offset)
      0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e,
      0, 0, 1, 0x68, 0xce.toByte(), 0x3c,
      0, 0, 0, 1, 0x65, 0x88.toByte(),
    )
    assertTrue(hasH264SpsAndPps(framed, 4, framed.size - 4))
    val idrOnly = byteArrayOf(0, 0, 0, 1, 0x65, 0x88.toByte())
    assertFalse(hasH264SpsAndPps(idrOnly, 0, idrOnly.size))

    // Same-size reuse on matching surface.
    assertEquals(
      CodecReuseAction.REUSE_SAME_SIZE,
      decideCodecAction(true, 5L, 5L, 1280, 720, true, 1920, 1080, 1280, 720, false, false),
    )
    // In-bounds adaptive reuse on valid SPS/PPS IDR on the same surface.
    assertEquals(
      CodecReuseAction.REUSE_ADAPTIVE,
      decideCodecAction(true, 5L, 5L, 1280, 720, true, 1920, 1080, 1920, 1080, true, true),
    )
    // Recreate when SPS/PPS absent, out of adaptive bounds, non-adaptive, or surface changed.
    assertEquals(
      CodecReuseAction.RECREATE,
      decideCodecAction(true, 5L, 5L, 1280, 720, true, 1920, 1080, 1920, 1080, true, false),
    )
    assertEquals(
      CodecReuseAction.RECREATE,
      decideCodecAction(true, 5L, 5L, 1280, 720, true, 1920, 1080, 2560, 1440, true, true),
    )
    assertEquals(
      CodecReuseAction.RECREATE,
      decideCodecAction(true, 5L, 5L, 1280, 720, false, 1920, 1080, 1920, 1080, true, true),
    )
    assertEquals(
      CodecReuseAction.RECREATE,
      decideCodecAction(true, 5L, 6L, 1280, 720, true, 1920, 1080, 1280, 720, true, true),
    )

    // Coherent max input size caps at 4 MiB wire max even for 4K dimensions.
    assertEquals(2 * 1024 * 1024, coherentMaxInputSize(1920, 1080))
    assertEquals(MAX_H264_ACCESS_UNIT_BYTES, coherentMaxInputSize(3840, 2160))
    assertEquals(3 * 1024 * 1024, coherentMaxInputSize(1280, 720, 3 * 1024 * 1024))
  }

  @Test fun keyframeThrottleTrailingRetryAndLatestPictureDecodeGate() {
    val throttle = KeyframeRequestThrottle(1_000L)
    assertEquals(KeyframeRequestThrottle.Action.SendNow, throttle.request(10_000L))
    assertEquals(KeyframeRequestThrottle.Action.ScheduleTrailing(750L), throttle.request(10_250L))
    assertEquals(KeyframeRequestThrottle.Action.AlreadyScheduled, throttle.request(10_500L))
    assertTrue(throttle.fireTrailing(11_000L, stillWaiting = true))
    assertEquals(KeyframeRequestThrottle.Action.ScheduleTrailing(800L), throttle.request(11_200L))
    throttle.markSatisfied()
    assertFalse(throttle.fireTrailing(12_000L, stillWaiting = true))

    val gate = LatestPictureDecodeGate<String>()
    assertTrue(gate.submit("jpeg-1", isPoster = false, hasLiveVideo = false) is LatestPictureDecodeGate.SubmitResult.StartNow)
    val q1 = gate.submit("jpeg-2", isPoster = false, hasLiveVideo = false) as LatestPictureDecodeGate.SubmitResult.Queued
    assertNull(q1.superseded)
    val q2 = gate.submit("jpeg-3", isPoster = false, hasLiveVideo = false) as LatestPictureDecodeGate.SubmitResult.Queued
    assertEquals("jpeg-2", q2.superseded)
    assertTrue(gate.submit("poster-1", isPoster = true, hasLiveVideo = false) is LatestPictureDecodeGate.SubmitResult.Dropped)
    assertEquals("jpeg-3", gate.finishActive())
    assertNull(gate.finishActive())
    assertTrue(gate.submit("poster-late", isPoster = true, hasLiveVideo = true) is LatestPictureDecodeGate.SubmitResult.Dropped)
  }

  @Test fun takeInFlightFrameSweepsSkippedOlderPtsAndPreservesNewerEntries() {
    val inFlight = LinkedHashMap<Long, FencedFrameMeta>()
    val token = object : MediaSubscriptionToken {
      override fun decoded(header: MediaFrameHeader) = Unit
      override fun released(header: MediaFrameHeader) = Unit
      override fun requestKeyframe() = Unit
      override fun setViewLongSide(longSide: Int) = Unit
      override fun unsubscribe() = Unit
    }
    for (pts in 1L..4L) {
      inFlight[pts] = FencedFrameMeta(
        decoderGen = 1L,
        subscriptionGen = 2L,
        pictureGen = 3L,
        surfaceGen = 4L,
        header = frameHeader(pts, key = pts == 1L),
        config = null,
        token = token,
      )
    }

    // Hardware codec skips PTS 1 & 2 and outputs PTS 3: both skipped entries must be swept and returned.
    val result = takeInFlightFrameAndSweepSkipped(inFlight, outputPtsUs = 3L)
    assertEquals(3L, result.meta?.header?.sequence)
    assertEquals(listOf(1L, 2L), result.skipped.map { it.header.sequence })
    assertEquals(listOf(4L), inFlight.keys.toList())
    assertTrue(result.skipped.all { it.token === token })
  }

  @Test fun stallWatchdogIgnoresStaticSingleBufferedFrameAndFiresOnGenuineBlockOrFirstOutput() {
    // No codec -> never armed.
    assertFalse(
      shouldArmDecoderStallWatchdog(
        hasCodec = false,
        pendingSampleCount = 2,
        inFlightCount = 3,
        awaitingFirstOutput = true,
      ),
    )
    // Static/idle screen: live codec holding 1 buffered frame after first output must NOT trigger watchdog.
    assertFalse(
      shouldArmDecoderStallWatchdog(
        hasCodec = true,
        pendingSampleCount = 0,
        inFlightCount = 1,
        awaitingFirstOutput = false,
      ),
    )
    // Idle codec with 0 in-flight frames -> never armed.
    assertFalse(
      shouldArmDecoderStallWatchdog(
        hasCodec = true,
        pendingSampleCount = 0,
        inFlightCount = 0,
        awaitingFirstOutput = true,
      ),
    )
    // Before first output after codec creation or keyframe -> armed on 1 in-flight frame.
    assertTrue(
      shouldArmDecoderStallWatchdog(
        hasCodec = true,
        pendingSampleCount = 0,
        inFlightCount = 1,
        awaitingFirstOutput = true,
      ),
    )
    // Genuine multi-frame backup (>1 in-flight) -> armed even after first output.
    assertTrue(
      shouldArmDecoderStallWatchdog(
        hasCodec = true,
        pendingSampleCount = 0,
        inFlightCount = 2,
        awaitingFirstOutput = false,
      ),
    )
    // Input buffer exhaustion (pending samples waiting) -> armed.
    assertTrue(
      shouldArmDecoderStallWatchdog(
        hasCodec = true,
        pendingSampleCount = 1,
        inFlightCount = 0,
        awaitingFirstOutput = false,
      ),
    )
  }

  @Test fun stashedSurfaceKeyframeRejectsStaleConfigEpochAndAllowsMatchingOrUnsetConfig() {
    assertTrue(
      canReplayStashedSurfaceKeyframe(
        stashedSubscriptionGen = 5L,
        activeSubscriptionGen = 5L,
        stashedPictureGen = 9L,
        activePictureGen = 9L,
        stashedEpoch = 2L,
        workerConfigEpoch = null,
      ),
    )
    assertTrue(
      canReplayStashedSurfaceKeyframe(
        stashedSubscriptionGen = 5L,
        activeSubscriptionGen = 5L,
        stashedPictureGen = 9L,
        activePictureGen = 9L,
        stashedEpoch = 2L,
        workerConfigEpoch = 2L,
      ),
    )
    // Newer CONFIG epoch arrived while surface was pending -> reject stale-epoch stashed keyframe.
    assertFalse(
      canReplayStashedSurfaceKeyframe(
        stashedSubscriptionGen = 5L,
        activeSubscriptionGen = 5L,
        stashedPictureGen = 9L,
        activePictureGen = 9L,
        stashedEpoch = 2L,
        workerConfigEpoch = 3L,
      ),
    )
    // Stale subscription or picture generation -> reject.
    assertFalse(canReplayStashedSurfaceKeyframe(4L, 5L, 9L, 9L, 2L, 2L))
    assertFalse(canReplayStashedSurfaceKeyframe(5L, 5L, 8L, 9L, 2L, 2L))
  }

  @Test fun surfaceTextureDestroyedReleasesSynchronouslyWhenDestroyedOrWorkerQuit() {
    // 1. View already destroyed -> release oldSurface synchronously, never post, return true.
    var syncReleases = 0
    var workerPosted = 0
    assertTrue(
      resolveSurfaceTextureDestroyed(
        destroyed = true,
        postToWorker = { workerPosted += 1; true },
        onWorkerTeardown = {},
        releaseOldSurfaceSync = { syncReleases += 1 },
      ),
    )
    assertEquals(1, syncReleases)
    assertEquals(0, workerPosted)

    // 2. View not marked destroyed yet, but decodeThread already quit (post returns false) ->
    //    release oldSurface synchronously and return true so TextureView releases SurfaceTexture.
    syncReleases = 0
    var ranTeardown = false
    assertTrue(
      resolveSurfaceTextureDestroyed(
        destroyed = false,
        postToWorker = { false },
        onWorkerTeardown = { ranTeardown = true },
        releaseOldSurfaceSync = { syncReleases += 1 },
      ),
    )
    assertEquals(1, syncReleases)
    assertFalse(ranTeardown)

    // 3. Worker accepted teardown runnable -> return false (worker owns Surface + SurfaceTexture release).
    syncReleases = 0
    var capturedTask: (() -> Unit)? = null
    assertFalse(
      resolveSurfaceTextureDestroyed(
        destroyed = false,
        postToWorker = { task -> capturedTask = task; true },
        onWorkerTeardown = { ranTeardown = true },
        releaseOldSurfaceSync = { syncReleases += 1 },
      ),
    )
    assertEquals(0, syncReleases)
    capturedTask?.invoke()
    assertTrue(ranTeardown)
  }
}
