package com.opensteer.phonebrowser

import android.graphics.Bitmap
import android.graphics.Canvas
import java.io.ByteArrayOutputStream
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToInt

/** Pictures of a tab's WebView: an agent's one-off capture, and the media producer's JPEGs. One at a time. */
internal class BrowserCapture(private val pool: PhoneBrowserPool) {
  private val encoder = Executors.newSingleThreadExecutor()
  private val busy = AtomicBoolean()

  val idle: Boolean get() = !busy.get()

  fun once(input: CaptureRecord): String {
    val future = pool.ui(input.epoch) {
      val tab = pool.check(input, true, true)
      if (input.format !in setOf("jpeg", "png") || input.quality != null && (!input.quality!!.isFinite() || input.quality!! !in 0.0..100.0)) throw BrowserFailure("unsupported-operation")
      PhoneBrowserNative.authority?.requireAttachment(input.epoch, input.attachmentId, input.sessionId, input.tabId) ?: throw BrowserFailure("forbidden")
      PhoneBrowserNative.authority?.requireViewer(input.epoch, input.channelId, input.sessionId, true) ?: throw BrowserFailure("forbidden")
      if (PhoneBrowserNative.authority?.captureWritable(input.epoch, input.channelId) != true) throw BrowserFailure("capture-busy")
      encode(tab, input.epoch, input.channelId, input.requestId, input.format, (input.quality ?: 80.0) / 100.0, input.clip, input.attachmentId)
    }
    return try { pool.await(future) } catch (error: Throwable) { future.completeExceptionally(error); throw error }
  }

  /**
   * The media producer's picture of a live tab, on the main thread: the WebView drawn no larger than
   * `longSide`, JPEG-encoded off it. `done` hears null when it cannot be taken or no longer holds.
   */
  fun media(tab: NativeTab, longSide: Int, done: (MediaProducerPicture?) -> Unit) {
    val browser = tab.view
    val document = tab.documentId
    if (!pool.isForeground || browser == null || document == null || pool.ledger.state(tab.id) != TabState.LIVE ||
      !tab.document.isDone || tab.document.isCompletedExceptionally || browser.width <= 0 || browser.height <= 0 || !busy.compareAndSet(false, true)) return done(null)
    val geometryRevision = tab.geometryRevision
    val generation = tab.generation
    val cssWidth = tab.rendererGeometry.getOrNull(0) ?: (browser.width / browser.scale.toDouble().coerceAtLeast(0.01))
    val cssHeight = tab.rendererGeometry.getOrNull(1) ?: (browser.height / browser.scale.toDouble().coerceAtLeast(0.01))
    val shrink = minOf(1.0, longSide.toDouble() / maxOf(browser.width, browser.height))
    val width = (browser.width * shrink).roundToInt().coerceIn(1, MediaProducer.MAX_DIMENSION)
    val height = (browser.height * shrink).roundToInt().coerceIn(1, MediaProducer.MAX_DIMENSION)
    val bitmap = try {
      Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).also { bitmap ->
        val canvas = Canvas(bitmap)
        canvas.scale(width.toFloat() / browser.width, height.toFloat() / browser.height)
        browser.draw(canvas)
      }
    } catch (_: Throwable) { busy.set(false); return done(null) }
    val geometry = MediaProducerGeometry.of(cssWidth.roundToInt().coerceAtLeast(1), cssHeight.roundToInt().coerceAtLeast(1),
      width, height, browser.width / cssWidth.coerceAtLeast(0.01), geometryRevision)
    encoder.execute {
      val jpeg = try {
        ByteArrayOutputStream().use { output -> if (bitmap.compress(Bitmap.CompressFormat.JPEG, 75, output)) output.toByteArray() else null }
      } catch (_: Throwable) { null } finally { bitmap.recycle() }
      pool.main.post {
        busy.set(false)
        val current = tab.live && tab.generation == generation && tab.documentId == document && tab.geometryRevision == geometryRevision
        done(if (jpeg != null && jpeg.size <= MediaProducer.MAX_JPEG_BYTES && current) MediaProducerPicture(jpeg, geometry) else null)
      }
    }
  }

  private fun encode(tab: NativeTab, epoch: Int, channel: String, request: String, format: String, quality: Double, clip: ClipRecord?, attachment: String): CompletableFuture<String> {
    if (!busy.compareAndSet(false, true)) throw BrowserFailure("capture-busy")
    val result = CompletableFuture<String>()
    try {
      val sink = PhoneBrowserNative.sink ?: throw BrowserFailure("unsupported-operation")
      val browser = tab.view ?: throw BrowserFailure("target-suspended")
      val document = tab.documentId ?: throw BrowserFailure("target-not-ready")
      val geometry = tab.geometryRevision
      val generation = tab.generation
      val renderer = tab.rendererGeometry
      val geometrySnapshot = PhoneBrowserGeometry(renderer.getOrNull(0) ?: browser.width.toDouble()/browser.scale, renderer.getOrNull(1) ?: browser.height.toDouble()/browser.scale,
        renderer.getOrNull(2) ?: 1.0, renderer.getOrNull(3) ?: 0.0, renderer.getOrNull(4) ?: 0.0, renderer.getOrNull(5) ?: 0.0, renderer.getOrNull(6) ?: 0.0,
        browser.width, browser.height, browser.scale.toDouble(), tab.geometry.lastOrNull()?.toInt() ?: 0)
      val cssScale = browser.scale.toDouble().coerceAtLeast(0.01)
      val x = (clip?.x ?: 0.0) * cssScale
      val y = (clip?.y ?: 0.0) * cssScale
      val width = (clip?.width?.times(cssScale) ?: browser.width.toDouble())
      val height = (clip?.height?.times(cssScale) ?: browser.height.toDouble())
      if (listOf(x,y,width,height).any { !it.isFinite() } || x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > browser.width + 0.01 || y + height > browser.height + 0.01) throw BrowserFailure("invalid-viewport")
      val raster = CaptureRaster.size(width,height)
      val rasterWidth = raster.first
      val rasterHeight = raster.second
      val bitmap = Bitmap.createBitmap(rasterWidth, rasterHeight, Bitmap.Config.ARGB_8888)
      try {
        val canvas = Canvas(bitmap)
        canvas.scale((rasterWidth/width).toFloat(), (rasterHeight/height).toFloat()); canvas.translate(-x.toFloat(), -y.toFloat())
        browser.draw(canvas)
      } catch (error: Throwable) { bitmap.recycle(); throw error }
      val revision = ++tab.captureRevision
      val reference = UUID.randomUUID().toString()
      encoder.execute {
        try {
          val bytes = ByteArrayOutputStream().use { output ->
            if (!bitmap.compress(if (format == "png") Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG, (quality * 100).roundToInt(), output)) throw BrowserFailure("capture-failed")
            output.toByteArray()
          }
          if (bytes.size > 7864320) throw BrowserFailure("too-large")
          if (!tab.live) throw BrowserFailure("target-suspended")
          if (result.isDone) throw BrowserFailure("timeout")
          pool.gate.check(epoch)
          if (tab.documentId != document || tab.geometryRevision != geometry || tab.generation != generation) throw BrowserFailure("stale-geometry")
          PhoneBrowserNative.authority?.requireAttachment(epoch,attachment,tab.sessionId,tab.id) ?: throw BrowserFailure("forbidden")
          pool.ui(epoch) {
            if (!tab.live || tab.documentId != document || tab.geometryRevision != geometry) throw BrowserFailure("stale-geometry")
          }
          sink.deliver(PhoneBrowserArtifact(reference, epoch, tab.sessionId, tab.id, generation, document, geometry, revision, rasterWidth, rasterHeight, "image/$format", geometrySnapshot, bytes, channel, request, attachment,
            { pool.gate.epoch == epoch && tab.live && tab.generation == generation && tab.documentId == document && tab.geometryRevision == geometry }))
          pool.gate.check(epoch)
          result.complete(reference)
        } catch (error: Throwable) { result.completeExceptionally(error) }
        finally { bitmap.recycle(); busy.set(false) }
      }
    } catch (error: Throwable) { busy.set(false); result.completeExceptionally(error) }
    return result
  }

  fun close() { encoder.shutdownNow() }
}
