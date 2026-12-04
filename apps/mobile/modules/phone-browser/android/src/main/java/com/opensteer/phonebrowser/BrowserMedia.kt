package com.opensteer.phonebrowser

import android.os.SystemClock
import com.opensteer.display.MediaCodecId
import com.opensteer.display.MediaConfigBody
import com.opensteer.display.MediaFrameFlags
import com.opensteer.display.MediaFrameHeader
import com.opensteer.display.MediaWire
import com.opensteer.display.MediaWireRecord
import com.opensteer.phoneconnection.MediaUplink
import com.opensteer.phoneconnection.MediaUplinkListener

/**
 * This phone's media producers (docs/browser-streaming.md): one `MediaProducer` per Host stream,
 * each picturing one live tab over the media uplink. All of it runs on the main thread, where
 * the WebViews are drawn; nothing is taken while the uplink is down.
 */
internal class BrowserMedia(
  private val pool: PhoneBrowserPool,
  private val capture: BrowserCapture,
  private val uplink: () -> MediaUplink?,
) : MediaUplinkListener {
  private companion object {
    /** How soon to look again while an agent's capture holds the WebView. */
    const val BUSY_RETRY_MS = 50L
  }

  private class Stream(val tab: NativeTab, val producer: MediaProducer, var geometryRevision: Long)

  private val streams = linkedMapOf<Long, Stream>()
  private var link: MediaUplink? = null
  private var turn = 0
  private val tick = Runnable { pump() }

  private fun now() = SystemClock.uptimeMillis()

  /** The Host's `media.start`: a producer for the tab, or a new budget for the one it has. */
  fun start(input: MediaStartRecord) {
    val stream = input.stream
    val minGeneration = input.minGeneration
    if (stream == 0L || input.maxLongSide !in 64..16_384 || input.maxFps !in 1..60 || (minGeneration != null && minGeneration !in 1..0xffff)) throw BrowserFailure("forbidden")
    val tab = pool.check(input)
    PhoneBrowserNative.authority?.requireViewer(input.epoch, input.channelId, input.sessionId) ?: throw BrowserFailure("forbidden")
    if (pool.ledger.state(tab.id) != TabState.LIVE) throw BrowserFailure("target-suspended")
    listen()
    val existing = streams[stream]
    if (existing != null && existing.tab === tab && (minGeneration ?: 0) <= existing.producer.generation) {
      existing.producer.rated(input.maxLongSide, input.maxFps, now())
      return pump()
    }
    // A restarted stream, or another stream of the same tab, is replaced: the Host has moved on from it.
    for ((handle, other) in streams.entries.toList()) if (handle == stream || other.tab === tab) {
      streams.remove(handle)
      other.producer.end(null)
    }
    val producer = MediaProducer(stream, minGeneration ?: 1, input.maxLongSide, input.maxFps)
    streams[stream] = Stream(tab, producer, tab.geometryRevision)
    send(stream, producer.start(now()))
    pump()
  }

  /** The Host's `media.stop`. The Host asked, so nothing is told back. */
  fun stop(input: MediaStopRecord) {
    streams.remove(input.stream)?.producer?.end(null)
    pump()
  }

  /** The tab changed: a picture of a geometry it no longer has is taken again, never re-sent. */
  fun changed(tab: NativeTab) {
    var owed = false
    for (entry in streams.values) if (entry.tab === tab && refresh(entry)) owed = true
    if (owed) pump()
  }

  /** The tab is gone, so are its producers. */
  fun removed(tab: NativeTab) = end("tab-closed") { it.tab === tab }

  /** The browser was fenced: every producer ends, and the Host starts again. */
  fun fence() = end("producer-lost") { true }

  fun close() {
    for (entry in streams.values) entry.producer.end(null)
    streams.clear()
    pool.main.removeCallbacks(tick)
    link?.listener = null
    link = null
  }

  override fun opened() {
    pool.main.post {
      val now = now()
      for ((stream, entry) in streams.entries.toList()) {
        refresh(entry)
        send(stream, entry.producer.keyRequested(0, now))
      }
      pump()
    }
  }

  override fun received(record: ByteArray) {
    pool.main.post { receive(record) }
  }

  private fun receive(record: ByteArray) {
    val decoded = try { MediaWire.decode(record) } catch (_: RuntimeException) { return }
    val now = now()
    when (decoded) {
      is MediaWireRecord.Ack -> streams[decoded.stream]?.producer?.acknowledged(decoded.epoch, decoded.sequence)
      is MediaWireRecord.KeyReq -> streams[decoded.stream]?.let { entry ->
        refresh(entry)
        send(decoded.stream, entry.producer.keyRequested(decoded.epoch, now))
      }
      is MediaWireRecord.Rate -> streams[decoded.stream]?.producer?.rated(decoded.maxLongSide, decoded.maxFps.toInt(), now)
      is MediaWireRecord.Close -> streams.remove(decoded.stream)?.producer?.end(null)
      else -> return
    }
    pump()
  }

  /** Whether the tab's geometry moved on since the producer last heard. */
  private fun refresh(entry: Stream): Boolean {
    if (entry.geometryRevision == entry.tab.geometryRevision) return false
    entry.geometryRevision = entry.tab.geometryRevision
    entry.producer.geometryChanged(now())
    return true
  }

  private fun end(reason: String, which: (Stream) -> Boolean) {
    for ((stream, entry) in streams.entries.toList()) if (which(entry)) {
      streams.remove(stream)
      send(stream, entry.producer.end(reason))
    }
    pump()
  }

  private fun listen() {
    val current = uplink() ?: return
    if (link === current) return
    link?.listener = null
    current.listener = this
    link = current
  }

  /** Takes the next picture that is due, one at a time across tabs, and wakes when the next one is. */
  private fun pump() {
    pool.main.removeCallbacks(tick)
    if (streams.isEmpty() || link?.isConnected != true) return
    if (!capture.idle) return run { pool.main.postDelayed(tick, BUSY_RETRY_MS) }
    val now = now()
    val entries = streams.entries.toList()
    for (offset in entries.indices) {
      val (stream, entry) = entries[(turn + offset) % entries.size]
      if (!entry.producer.beginCapture(now)) continue
      turn = (turn + offset + 1) % entries.size
      capture.media(entry.tab, entry.producer.captureLongSide) { picture ->
        val records = entry.producer.captured(picture, now())
        if (streams[stream] === entry) send(stream, records)
        pool.main.post(tick)
      }
      return
    }
    val due = streams.values.mapNotNull { it.producer.captureDueAtMs() }.minOrNull() ?: return
    pool.main.postDelayed(tick, maxOf(1L, due - now))
  }

  private fun send(stream: Long, records: List<MediaProducerRecord>) {
    val current = link ?: return
    for (record in records) if (!current.send(encode(stream, record))) return
  }

  private fun encode(stream: Long, record: MediaProducerRecord): ByteArray = when (record) {
    MediaProducerRecord.Open -> MediaWire.encodeOpen(stream, MediaCodecId.JPEG)
    is MediaProducerRecord.Config -> record.geometry.let { g ->
      MediaWire.encodeConfig(stream, MediaConfigBody(record.epoch, MediaCodecId.JPEG, g.viewportWidth.toDouble(), g.viewportHeight.toDouble(),
        g.captureWidth.toDouble(), g.captureHeight.toDouble(), g.deviceScaleFactor, g.geometryRevision.toInt()))
    }
    is MediaProducerRecord.Frame -> record.picture.let { picture ->
      MediaWire.encodeFrame(MediaFrameHeader(MediaFrameFlags.KEY, MediaCodecId.JPEG, stream, record.epoch, record.sequence, record.sequence,
        picture.jpeg.size, record.ptsMicros, picture.geometry.captureWidth, picture.geometry.captureHeight), picture.jpeg)
    }
    is MediaProducerRecord.Close -> MediaWire.encodeClose(stream, record.reason)
  }
}
