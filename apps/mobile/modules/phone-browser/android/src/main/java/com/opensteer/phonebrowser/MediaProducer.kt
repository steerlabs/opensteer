package com.opensteer.phonebrowser

import kotlin.math.roundToLong

/** The geometry a picture was taken at. A CONFIG carries it, and input maps onto it. */
data class MediaProducerGeometry(
  /** The page's layout viewport, in CSS pixels. */
  val viewportWidth: Int,
  val viewportHeight: Int,
  /** The JPEG's own raster. */
  val captureWidth: Int,
  val captureHeight: Int,
  val deviceScaleFactor: Double,
  /** The tab's geometry revision, which a viewer's pointer input carries back. */
  val geometryRevision: Long,
) {
  companion object {
    /**
     * Three decimals keep CONFIG's JSON short and identical to what JavaScript would write; the
     * Host admits a scale in (0, 16].
     */
    fun of(viewportWidth: Int, viewportHeight: Int, captureWidth: Int, captureHeight: Int, deviceScaleFactor: Double, geometryRevision: Long) =
      MediaProducerGeometry(viewportWidth, viewportHeight, captureWidth, captureHeight,
        if (deviceScaleFactor.isFinite()) ((deviceScaleFactor * 1_000).roundToLong() / 1_000.0).coerceIn(0.001, 16.0) else 1.0, geometryRevision)
  }
}

class MediaProducerPicture(val jpeg: ByteArray, val geometry: MediaProducerGeometry) {
  override fun equals(other: Any?) = other is MediaProducerPicture && geometry == other.geometry && jpeg.contentEquals(other.jpeg)
  override fun hashCode() = 31 * geometry.hashCode() + jpeg.contentHashCode()
}

/** What the producer puts on the media link, before the wire encodes it. */
sealed class MediaProducerRecord {
  object Open : MediaProducerRecord()
  data class Config(val epoch: Long, val geometry: MediaProducerGeometry) : MediaProducerRecord()
  data class Frame(val epoch: Long, val sequence: Long, val ptsMicros: Long, val picture: MediaProducerPicture) : MediaProducerRecord()
  data class Close(val reason: String) : MediaProducerRecord()
}

/**
 * One tab's JPEG producer on the media link (docs/browser-streaming.md), with the semantics of
 * the CDP JPEG driver in `packages/browser-runtime-core/src/stream/tab-stream.ts`.
 *
 * A phone takes each picture on demand, so a static page can always produce one: the first is
 * taken at once, a keyframe request re-sends the last picture as the next sequence, and a picture
 * whose geometry or size no longer holds is taken again rather than re-sent. Pictures follow the
 * page at the Host's frame rate while the Host acknowledges them, one in flight at a time; a page
 * that has not changed is not sent again and is looked at less often.
 */
class MediaProducer(val stream: Long, generation: Int, maxLongSide: Int, maxFps: Int) {
  companion object {
    /** The Host's `MEDIA_MAX_FRAME_PAYLOAD_BYTES`. */
    const val MAX_JPEG_BYTES = 4 * 1_024 * 1_024
    /** The Host's `MEDIA_MAX_DIMENSION`. */
    const val MAX_DIMENSION = 16_384
    /** A WebView snapshot is never asked for more often than this. */
    const val MIN_INTERVAL_MS = 125L
    /** An unchanged page is looked at at least this often. */
    const val IDLE_INTERVAL_MS = 1_000L
    /** A picture the Host has not acknowledged by now no longer holds the next one back. */
    const val ACK_TIMEOUT_MS = 1_000L
    /** A failed picture that is owed is taken again after this. */
    const val RETRY_MS = 250L
  }

  private data class InFlight(val epoch: Long, val sequence: Long, val sentAtMs: Long)

  /** The upper 16 bits of every epoch: at least the Host's `minGeneration`. */
  val generation = generation.coerceIn(1, 0xffff)
  var maxLongSide = maxLongSide
    private set
  var maxFps = maxFps.coerceIn(1, 60)
    private set
  /**
   * A picture is owed: the first, or one after a geometry change or a keyframe request with
   * nothing current to re-send. It is taken at once, whatever is in flight.
   */
  var owed = true
    private set
  var capturing = false
    private set
  var closed = false
    private set

  private var localEpoch = 1
  private var sequence = 0L
  private var configSentEpoch: Long? = null
  private var current: MediaProducerGeometry? = null
  /** The last picture sent, unless `stale`: it shows the page as it is now. */
  private var last: MediaProducerPicture? = null
  private var stale = false
  private var inFlight: InFlight? = null
  private var nextCaptureAtMs = 0L
  private var unchanged = 0

  val epoch: Long get() = (this.generation.toLong() shl 16) or localEpoch.toLong()

  /** The longest side the next picture may have. */
  val captureLongSide: Int get() = minOf(maxLongSide, MAX_DIMENSION)

  private val intervalMs: Long get() = maxOf(MIN_INTERVAL_MS, 1_000L / maxFps)

  fun start(nowMs: Long): List<MediaProducerRecord> {
    owe(nowMs)
    return listOf(MediaProducerRecord.Open)
  }

  /** When the next picture should be taken, or null while one is being taken or none is wanted. */
  fun captureDueAtMs(): Long? {
    if (closed || capturing) return null
    if (owed) return nextCaptureAtMs
    val pending = inFlight ?: return nextCaptureAtMs
    return maxOf(nextCaptureAtMs, pending.sentAtMs + ACK_TIMEOUT_MS)
  }

  /** Claims the next picture if it is due. */
  fun beginCapture(nowMs: Long): Boolean {
    val due = captureDueAtMs() ?: return false
    if (nowMs < due) return false
    inFlight?.let { if (nowMs - it.sentAtMs >= ACK_TIMEOUT_MS) inFlight = null }
    capturing = true
    return true
  }

  /** The picture claimed by `beginCapture`, or null when it could not be taken. */
  fun captured(picture: MediaProducerPicture?, nowMs: Long): List<MediaProducerRecord> {
    if (!capturing) return emptyList()
    capturing = false
    if (closed) return emptyList()
    if (picture == null) {
      nextCaptureAtMs = nowMs + if (owed) RETRY_MS else intervalMs
      return emptyList()
    }
    if (!owed && !stale && last == picture) {
      unchanged += 1
      nextCaptureAtMs = nowMs + minOf(IDLE_INTERVAL_MS, intervalMs shl minOf(unchanged, 3))
      return emptyList()
    }
    unchanged = 0
    nextCaptureAtMs = nowMs + intervalMs
    return send(picture, nowMs)
  }

  fun acknowledged(epoch: Long, sequence: Long) {
    val pending = inFlight ?: return
    if (epoch > pending.epoch || (epoch == pending.epoch && sequence >= pending.sequence)) inFlight = null
  }

  /** A keyframe request. Epoch 0 means the link (re)opened: OPEN and CONFIG come first again. */
  fun keyRequested(epoch: Long, nowMs: Long): List<MediaProducerRecord> {
    val records = mutableListOf<MediaProducerRecord>()
    if (epoch == 0L) {
      configSentEpoch = null
      inFlight = null
      records.add(MediaProducerRecord.Open)
    }
    val picture = last
    if (owed || stale || picture == null) {
      owe(nowMs)
      return records
    }
    return records + send(picture, nowMs)
  }

  fun rated(maxLongSide: Int, maxFps: Int, nowMs: Long) {
    if (maxFps > 0) this.maxFps = minOf(60, maxFps)
    if (maxLongSide <= 0 || maxLongSide == this.maxLongSide) return
    this.maxLongSide = maxLongSide
    stale = true
    unchanged = 0
    nextCaptureAtMs = minOf(nextCaptureAtMs, nowMs)
  }

  /** The page's geometry or document changed: the last picture no longer shows it. */
  fun geometryChanged(nowMs: Long) {
    stale = true
    owe(nowMs)
  }

  /** Ends the producer. A reason is told to the Host; the Host's own stop needs none. */
  fun end(reason: String?): List<MediaProducerRecord> {
    if (closed) return emptyList()
    closed = true
    return if (reason == null) emptyList() else listOf(MediaProducerRecord.Close(reason))
  }

  private fun owe(nowMs: Long) {
    owed = true
    unchanged = 0
    nextCaptureAtMs = nowMs
  }

  /** Sends a picture as a keyframe, preceded by CONFIG when its epoch has none yet. */
  private fun send(picture: MediaProducerPicture, nowMs: Long): List<MediaProducerRecord> {
    val records = mutableListOf<MediaProducerRecord>()
    val previous = current
    if (previous != null && previous != picture.geometry && localEpoch < 0xffff) {
      localEpoch += 1
      sequence = 0
    }
    current = picture.geometry
    if (configSentEpoch != epoch) {
      configSentEpoch = epoch
      records.add(MediaProducerRecord.Config(epoch, picture.geometry))
    }
    sequence += 1
    records.add(MediaProducerRecord.Frame(epoch, sequence, maxOf(0L, nowMs) * 1_000, picture))
    inFlight = InFlight(epoch, sequence, nowMs)
    last = picture
    stale = false
    owed = false
    return records
  }
}
