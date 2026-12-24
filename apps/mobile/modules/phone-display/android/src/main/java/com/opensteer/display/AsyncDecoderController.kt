package com.opensteer.display

import kotlin.math.max
import kotlin.math.min

/** Coherent max access-unit size supported by the Android H.264 decoder path (wire max 4 MiB). */
internal const val MAX_H264_ACCESS_UNIT_BYTES = 4 * 1024 * 1024

/** Brief window to retain a valid first keyframe while TextureView surface creation completes. */
internal const val SURFACE_KEYFRAME_TTL_MS = 1_500L

/** Single decoder-progress stall watchdog timeout while inputs are queued/in-flight with no outputs. */
internal const val DECODER_STALL_WATCHDOG_MS = 1_500L

/** Bounded pending encoded H.264 samples waiting on async `onInputBufferAvailable`. */
internal const val MAX_PENDING_H264_SAMPLES = 8

/**
 * Zero-allocation Annex-B NAL scanner checking whether an H.264 access unit carries both
 * an SPS (NAL type 7) and a PPS (NAL type 8), required for safe adaptive resolution reuse.
 */
internal fun hasH264SpsAndPps(bytes: ByteArray, offset: Int, length: Int): Boolean {
  val end = offset + length
  if (offset < 0 || length <= 4 || end > bytes.size) return false
  var hasSps = false
  var hasPps = false
  var i = offset
  while (i + 3 < end) {
    val b2 = bytes[i + 2].toInt() and 0xff
    if (b2 > 1) {
      i += 3
      continue
    }
    var nalStart = -1
    if (bytes[i].toInt() == 0 && bytes[i + 1].toInt() == 0) {
      if (b2 == 1) {
        nalStart = i + 3
        i += 3
      } else if (b2 == 0 && i + 4 < end && bytes[i + 3].toInt() == 1) {
        nalStart = i + 4
        i += 4
      }
    }
    if (nalStart in offset until end) {
      val nalType = bytes[nalStart].toInt() and 0x1f
      if (nalType == 7) hasSps = true
      else if (nalType == 8) hasPps = true
      if (hasSps && hasPps) return true
    } else {
      i += 1
    }
  }
  return false
}

internal enum class CodecReuseAction {
  REUSE_SAME_SIZE,
  REUSE_ADAPTIVE,
  RECREATE,
}

/**
 * Decides whether the current `MediaCodec` can be reused in place for an incoming H.264 frame
 * or requires a deliberate single recreation. Adaptive-playback-capable codecs are reused across
 * in-bounds resolution changes introduced by a valid SPS/PPS IDR on the same surface.
 */
internal fun decideCodecAction(
  hasCodec: Boolean,
  codecSurfaceGen: Long,
  currentSurfaceGen: Long,
  codecWidth: Int,
  codecHeight: Int,
  codecAdaptive: Boolean,
  codecMaxWidth: Int,
  codecMaxHeight: Int,
  frameWidth: Int,
  frameHeight: Int,
  isKey: Boolean,
  hasSpsAndPps: Boolean,
): CodecReuseAction {
  if (!hasCodec || codecSurfaceGen != currentSurfaceGen) return CodecReuseAction.RECREATE
  if (frameWidth == codecWidth && frameHeight == codecHeight) return CodecReuseAction.REUSE_SAME_SIZE
  if (
    isKey &&
    codecAdaptive &&
    frameWidth in 1..codecMaxWidth &&
    frameHeight in 1..codecMaxHeight &&
    hasSpsAndPps
  ) {
    return CodecReuseAction.REUSE_ADAPTIVE
  }
  return CodecReuseAction.RECREATE
}

/**
 * Computes coherent `KEY_MAX_INPUT_SIZE` bounded up to [MAX_H264_ACCESS_UNIT_BYTES] (4 MiB).
 */
internal fun coherentMaxInputSize(maxWidth: Int, maxHeight: Int, minRequiredBytes: Int = 0): Int {
  val pixelEstimate = maxWidth.toLong() * maxHeight.toLong()
  val baseline = max(2L * 1024L * 1024L, minRequiredBytes.toLong())
  return min(MAX_H264_ACCESS_UNIT_BYTES.toLong(), max(baseline, pixelEstimate)).toInt()
}

/**
 * Pure four-generation output fence matching decoder, subscription, picture, and surface
 * generations before allowing `releaseOutputBuffer(..., true)`.
 */
internal data class FencedFrameMeta(
  val decoderGen: Long,
  val subscriptionGen: Long,
  val pictureGen: Long,
  val surfaceGen: Long,
  val header: MediaFrameHeader,
  val config: MediaConfigBody?,
  val token: MediaSubscriptionToken? = null,
)

internal data class OutputTakeResult(
  val meta: FencedFrameMeta?,
  val skipped: List<FencedFrameMeta>,
)

/**
 * Removes and returns the [FencedFrameMeta] matching [outputPtsUs] while sweeping every older
 * in-flight entry (`key < outputPtsUs`) that the hardware decoder skipped without producing output.
 */
internal fun takeInFlightFrameAndSweepSkipped(
  inFlightFrames: LinkedHashMap<Long, FencedFrameMeta>,
  outputPtsUs: Long,
): OutputTakeResult {
  var skipped: ArrayList<FencedFrameMeta>? = null
  val iter = inFlightFrames.entries.iterator()
  while (iter.hasNext()) {
    val entry = iter.next()
    if (entry.key < outputPtsUs) {
      if (skipped == null) skipped = ArrayList()
      skipped.add(entry.value)
      iter.remove()
    }
  }
  val meta = inFlightFrames.remove(outputPtsUs)
  return OutputTakeResult(meta = meta, skipped = skipped ?: emptyList())
}

/**
 * Arms the decoder-progress stall watchdog ONLY when output is actually blocked: queued inputs
 * waiting for codec buffers, more than 1 frame buffered inside the codec, or before the first
 * output after codec creation/keyframe. A live codec holding 1 buffered frame on a static screen
 * must never be torn down.
 */
internal fun shouldArmDecoderStallWatchdog(
  hasCodec: Boolean,
  pendingSampleCount: Int,
  inFlightCount: Int,
  awaitingFirstOutput: Boolean,
): Boolean {
  if (!hasCodec) return false
  if (pendingSampleCount > 0) return true
  if (inFlightCount > 1) return true
  return awaitingFirstOutput && inFlightCount > 0
}

/**
 * Validates that a stashed pending first keyframe still matches the active subscription, picture
 * fence, and current stream CONFIG epoch before replaying it onto a newly available Surface.
 */
internal fun canReplayStashedSurfaceKeyframe(
  stashedSubscriptionGen: Long,
  activeSubscriptionGen: Long,
  stashedPictureGen: Long,
  activePictureGen: Long,
  stashedEpoch: Long,
  workerConfigEpoch: Long?,
): Boolean {
  if (stashedSubscriptionGen != activeSubscriptionGen) return false
  if (stashedPictureGen != activePictureGen) return false
  return workerConfigEpoch == null || workerConfigEpoch == stashedEpoch
}

/**
 * Coordinates TextureView SurfaceTexture destruction with the decoder worker thread.
 * Returns `true` so Android releases the SurfaceTexture synchronously if the view is already
 * destroyed or the worker looper has quit and rejected the teardown runnable; returns `false`
 * only when the worker accepted the runnable and will call `st.release()` after `releaseCodec()`.
 */
internal fun resolveSurfaceTextureDestroyed(
  destroyed: Boolean,
  postToWorker: (() -> Unit) -> Boolean,
  onWorkerTeardown: () -> Unit,
  releaseOldSurfaceSync: () -> Unit,
): Boolean {
  if (destroyed) {
    releaseOldSurfaceSync()
    return true
  }
  val posted = postToWorker(onWorkerTeardown)
  if (!posted) {
    releaseOldSurfaceSync()
    return true
  }
  return false
}

internal fun shouldRenderFencedOutput(
  meta: FencedFrameMeta?,
  callbackDecoderGen: Long,
  activeDecoderGen: Long,
  activeSubscriptionGen: Long,
  activePictureGen: Long,
  activeSurfaceGen: Long,
  visible: Boolean,
  attached: Boolean,
  destroyed: Boolean,
  surfaceValid: Boolean,
): Boolean {
  if (destroyed || !visible || !attached || !surfaceValid || meta == null) return false
  return callbackDecoderGen == activeDecoderGen &&
    meta.decoderGen == activeDecoderGen &&
    meta.subscriptionGen == activeSubscriptionGen &&
    meta.pictureGen == activePictureGen &&
    meta.surfaceGen == activeSurfaceGen
}

/**
 * Bounded async input/output coordinator for `MediaCodec.Callback` on the decoder `HandlerThread`.
 * Separates pure queueing, backpressure, pending-surface-keyframe retention, and progress watchdog
 * transitions from Android `MediaCodec` bindings so every edge case runs on plain JVM JUnit.
 */
internal class AsyncH264Queue<Sample>(
  private val maxPendingSamples: Int = MAX_PENDING_H264_SAMPLES,
) {
  data class PendingEntry<Sample>(
    val subscriptionGen: Long,
    val pictureGen: Long,
    val header: MediaFrameHeader,
    val config: MediaConfigBody?,
    val sample: Sample,
    val token: MediaSubscriptionToken? = null,
  )

  sealed class EnqueueOutcome<Sample> {
    data class Queued<Sample>(val superseded: List<PendingEntry<Sample>>) : EnqueueOutcome<Sample>()
    data class Overflow<Sample>(val dropped: List<PendingEntry<Sample>>) : EnqueueOutcome<Sample>()
  }

  private val pendingSamples = ArrayDeque<PendingEntry<Sample>>()
  private val availableInputBuffers = ArrayDeque<Int>()
  private var pendingSurfaceKey: PendingEntry<Sample>? = null

  val pendingSampleCount: Int get() = pendingSamples.size
  val availableInputCount: Int get() = availableInputBuffers.size
  val hasPendingSurfaceKey: Boolean get() = pendingSurfaceKey != null

  /** Buffers a valid first keyframe briefly while the TextureView Surface is still pending. */
  fun stashSurfaceKeyframe(entry: PendingEntry<Sample>): PendingEntry<Sample>? {
    val previous = pendingSurfaceKey
    pendingSurfaceKey = entry
    return previous
  }

  fun takeSurfaceKeyframe(): PendingEntry<Sample>? {
    val stashed = pendingSurfaceKey
    pendingSurfaceKey = null
    return stashed
  }

  fun clearSurfaceKeyframe(): PendingEntry<Sample>? = takeSurfaceKeyframe()

  fun addAvailableInputBuffer(index: Int) {
    availableInputBuffers.addLast(index)
  }

  fun enqueueSample(entry: PendingEntry<Sample>): EnqueueOutcome<Sample> {
    if (entry.header.isKey) {
      val superseded = pendingSamples.toList()
      pendingSamples.clear()
      pendingSamples.addLast(entry)
      return EnqueueOutcome.Queued(superseded)
    }
    if (pendingSamples.size >= maxPendingSamples) {
      val dropped = ArrayList<PendingEntry<Sample>>(pendingSamples.size + 1)
      dropped.addAll(pendingSamples)
      dropped.add(entry)
      pendingSamples.clear()
      return EnqueueOutcome.Overflow(dropped)
    }
    pendingSamples.addLast(entry)
    return EnqueueOutcome.Queued(emptyList())
  }

  fun hasPairReady(): Boolean = pendingSamples.isNotEmpty() && availableInputBuffers.isNotEmpty()

  fun pollPair(): Pair<Int, PendingEntry<Sample>>? {
    if (!hasPairReady()) return null
    val index = availableInputBuffers.removeFirst()
    val sample = pendingSamples.removeFirst()
    return Pair(index, sample)
  }

  fun clearCodecQueues(): List<PendingEntry<Sample>> {
    availableInputBuffers.clear()
    val dropped = pendingSamples.toList()
    pendingSamples.clear()
    return dropped
  }
}

/**
 * Rate-limits KEYREQ emissions to [minIntervalMs] while scheduling a trailing retry whenever a
 * request is throttled instead of dropping it forever.
 */
internal class KeyframeRequestThrottle(private val minIntervalMs: Long = 1_000L) {
  sealed class Action {
    object SendNow : Action()
    data class ScheduleTrailing(val delayMs: Long) : Action()
    object AlreadyScheduled : Action()
  }

  private var lastSentAtMs: Long? = null
  private var trailingScheduled: Boolean = false

  fun request(nowMs: Long): Action {
    val last = lastSentAtMs
    if (last != null && nowMs - last < minIntervalMs) {
      if (trailingScheduled) return Action.AlreadyScheduled
      trailingScheduled = true
      return Action.ScheduleTrailing(max(1L, minIntervalMs - (nowMs - last)))
    }
    lastSentAtMs = nowMs
    trailingScheduled = false
    return Action.SendNow
  }

  fun fireTrailing(nowMs: Long, stillWaiting: Boolean): Boolean {
    if (!trailingScheduled) return false
    trailingScheduled = false
    if (!stillWaiting) return false
    lastSentAtMs = nowMs
    return true
  }

  fun markSatisfied() {
    trailingScheduled = false
  }

  fun resetForNewGeneration() {
    lastSentAtMs = null
    trailingScheduled = false
  }
}

/**
 * Bounds off-thread JPEG frame and poster decodes to at most one active decode and one newest
 * pending entry per surface, retiring superseded entries while discarding late posters after live video.
 */
internal class LatestPictureDecodeGate<Job> {
  sealed class SubmitResult<Job> {
    class StartNow<Job> : SubmitResult<Job>()
    data class Queued<Job>(val superseded: Job?) : SubmitResult<Job>()
    class Dropped<Job> : SubmitResult<Job>()
  }

  private var active = false
  private var pending: Job? = null
  private var pendingIsPoster = false

  val hasActive: Boolean get() = active
  val hasPending: Boolean get() = pending != null

  fun submit(job: Job, isPoster: Boolean, hasLiveVideo: Boolean): SubmitResult<Job> {
    if (isPoster && hasLiveVideo) return SubmitResult.Dropped()
    if (!active) {
      active = true
      return SubmitResult.StartNow()
    }
    if (isPoster && pending != null && !pendingIsPoster) {
      return SubmitResult.Dropped()
    }
    val superseded = pending
    pending = job
    pendingIsPoster = isPoster
    return SubmitResult.Queued(superseded)
  }

  fun finishActive(): Job? {
    val next = pending
    if (next != null) {
      pending = null
      pendingIsPoster = false
      return next
    }
    active = false
    return null
  }

  fun dropPending(postersOnly: Boolean = false): Job? {
    if (postersOnly && !pendingIsPoster) return null
    val dropped = pending
    pending = null
    pendingIsPoster = false
    return dropped
  }
}

/** Run on the view thread. Disconnecting the codec can discard the texture's buffer,
 * so establish a drawable replacement (or report no picture) before queuing release.
 * A held JPEG or poster needs no copy, including on a quick second pause. */
internal inline fun <Picture : Any> pauseMediaPicture(
  preserve: Boolean,
  showingVideo: Boolean,
  copyVideo: () -> Picture?,
  showStill: (Picture) -> Unit,
  clearPicture: () -> Unit,
  queueRelease: () -> Unit,
) {
  if (!preserve) {
    clearPicture()
  } else if (showingVideo) {
    val picture = copyVideo()
    if (picture != null) showStill(picture) else clearPicture()
  }
  queueRelease()
}
