package com.opensteer.phonebrowser

import android.graphics.Bitmap
import android.graphics.Canvas
import android.util.Base64
import expo.modules.kotlin.Promise
import java.io.ByteArrayOutputStream
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import kotlin.math.roundToInt

/** Pictures of a tab's WebView: an agent's one-off capture, local previews, and the media producer's JPEGs. One at a time. */
internal class BrowserCapture(private val pool: PhoneBrowserPool, private val previewBlocked: (NativeTab) -> Boolean) {
  private val coordinator = CaptureTaskCoordinator(Executors.newSingleThreadExecutor(), pool.main::post)

  val idle: Boolean get() = coordinator.idle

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

  private fun previewable(tab: NativeTab, url: String?): Boolean {
    val view = tab.view ?: return false
    return pool.isForeground && !tab.creating && tab.live && view.isAttachedToWindow &&
      runCatching { pool.ledger.state(tab.id) == TabState.LIVE }.getOrDefault(false) &&
      tab.document.isDone && !tab.document.isCompletedExceptionally && !tab.failed && !tab.loading &&
      tab.initialDestination == null && tab.navigation.pending == null && !previewBlocked(tab) &&
      (tab.url.startsWith("https://") || tab.url.startsWith("http://")) &&
      view.url == tab.url && (url == null || tab.url == url)
  }

  /**
   * Lightweight JPEG thumbnail of a live local profile tab for the Tabs switcher write-through cache.
   * Draws a scaled bitmap directly on the main thread, recycles it immediately after JPEG compression,
   * and performs JPEG compression + Base64 encoding off the UI thread. Always resolves `null` cleanly
   * on stale, unmounted, guest, busy, or zero-size tabs.
   */
  fun preview(input: PreviewRecord, promise: Promise) {
    if (coordinator.isClosed) {
      promise.resolve(null)
      return
    }
    val posted = pool.main.post {
      if (coordinator.isClosed) {
        promise.resolve(null)
        return@post
      }
      val epoch = try {
        input.epoch.also(pool.gate::check)
      } catch (_: Throwable) {
        promise.resolve(null)
        return@post
      }
      val (genValid, expectedGeneration) = PreviewCapturePolicy.parseExpectedGeneration(input.encodedExpectedGeneration)
      if (!genValid || !pool.isForeground) {
        promise.resolve(null)
        return@post
      }
      val tab = pool.tabs[input.surfaceId]
      val browser = tab?.view
      val documentId = tab?.documentId
      val previewToken = tab?.storeHandle?.let(::previewTokenFor)
      if (tab == null || browser == null || previewToken == null || !previewable(tab, input.expectedUrl) ||
        !PreviewCapturePolicy.matches(tab.generation, documentId, expectedGeneration, input.expectedDocumentId)
      ) {
        promise.resolve(null)
        return@post
      }
      val dimensions = PreviewCapturePolicy.targetDimensions(browser.width, browser.height, input.maxWidth)
      if (dimensions == null) {
        promise.resolve(null)
        return@post
      }
      if (!coordinator.tryAcquireSlot()) {
        promise.resolve(null)
        return@post
      }
      val (targetWidth, targetHeight) = dimensions
      val generation = tab.generation
      val url = tab.url
      val quality = PreviewCapturePolicy.clampQuality(input.quality)
      val bitmap = try {
        Bitmap.createBitmap(targetWidth, targetHeight, Bitmap.Config.ARGB_8888)
      } catch (_: Throwable) {
        coordinator.releaseSlot()
        promise.resolve(null)
        return@post
      }
      try {
        val canvas = Canvas(bitmap)
        // The bitmap clips the bottom of tall pages. Keep both axes at the same scale.
        val scale = targetWidth.toFloat() / browser.width
        canvas.scale(scale, scale)
        // Drawing the view directly skips its parent's scroll transform (as in View.drawToBitmap).
        canvas.translate(-browser.scrollX.toFloat(), -browser.scrollY.toFloat())
        browser.draw(canvas)
      } catch (_: Throwable) {
        bitmap.recycle()
        coordinator.releaseSlot()
        promise.resolve(null)
        return@post
      }
      coordinator.submit(
        encodeOnWorker = {
          val jpeg = ByteArrayOutputStream().use { output ->
            if (bitmap.compress(Bitmap.CompressFormat.JPEG, quality, output)) output.toByteArray() else null
          }
          if (jpeg != null && jpeg.size <= PreviewCapturePolicy.MAX_JPEG_BYTES) {
            Base64.encodeToString(jpeg, Base64.NO_WRAP)
          } else {
            null
          }
        },
        recycleResource = { bitmap.recycle() },
        deliverOnMain = { base64 ->
          val stillValid = base64 != null &&
            pool.gate.epoch == epoch &&
            pool.tabs[tab.id] === tab &&
            tab.view === browser &&
            tab.generation == generation &&
            tab.documentId == documentId &&
            isPreviewTokenValid(tab.storeHandle, previewToken) &&
            previewable(tab, url)
          if (stillValid) {
            promise.resolve(mapOf("base64" to base64, "width" to targetWidth, "height" to targetHeight))
          } else {
            promise.resolve(null)
          }
        },
        cancelSettlement = { promise.resolve(null) },
      )
    }
    if (!posted) {
      promise.resolve(null)
    }
  }

  private fun previewTokenFor(storeHandle: String): Long? {
    if (storeHandle.isEmpty()) return null
    val profiles = BrowserStartup.profiles ?: return null
    return profiles.previewToken(storeHandle)
  }

  private fun isPreviewTokenValid(storeHandle: String, expectedToken: Long): Boolean {
    if (storeHandle.isEmpty()) return false
    val profiles = BrowserStartup.profiles ?: return false
    return profiles.isPreviewTokenValid(storeHandle, expectedToken)
  }

  /**
   * The media producer's picture of a live tab, on the main thread: the WebView drawn no larger than
   * `longSide`, JPEG-encoded off it. `done` hears null when it cannot be taken or no longer holds.
   */
  fun media(tab: NativeTab, longSide: Int, done: (MediaProducerPicture?) -> Unit) {
    val browser = tab.view
    val document = tab.documentId
    if (coordinator.isClosed || !pool.isForeground || browser == null || document == null || pool.ledger.state(tab.id) != TabState.LIVE ||
      !tab.document.isDone || tab.document.isCompletedExceptionally || browser.width <= 0 || browser.height <= 0 || !coordinator.tryAcquireSlot()) return done(null)
    val geometryRevision = tab.geometryRevision
    val generation = tab.generation
    val cssWidth = tab.rendererGeometry.getOrNull(0) ?: (browser.width / browser.scale.toDouble().coerceAtLeast(0.01))
    val cssHeight = tab.rendererGeometry.getOrNull(1) ?: (browser.height / browser.scale.toDouble().coerceAtLeast(0.01))
    val shrink = minOf(1.0, longSide.toDouble() / maxOf(browser.width, browser.height))
    val width = (browser.width * shrink).roundToInt().coerceIn(1, MediaProducer.MAX_DIMENSION)
    val height = (browser.height * shrink).roundToInt().coerceIn(1, MediaProducer.MAX_DIMENSION)
    val bitmap = try {
      Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    } catch (_: Throwable) { coordinator.releaseSlot(); return done(null) }
    try {
      val canvas = Canvas(bitmap)
      canvas.scale(width.toFloat() / browser.width, height.toFloat() / browser.height)
      browser.draw(canvas)
    } catch (_: Throwable) { bitmap.recycle(); coordinator.releaseSlot(); return done(null) }
    val geometry = MediaProducerGeometry.of(cssWidth.roundToInt().coerceAtLeast(1), cssHeight.roundToInt().coerceAtLeast(1),
      width, height, browser.width / cssWidth.coerceAtLeast(0.01), geometryRevision)
    coordinator.submit(
      encodeOnWorker = {
        ByteArrayOutputStream().use { output -> if (bitmap.compress(Bitmap.CompressFormat.JPEG, 75, output)) output.toByteArray() else null }
      },
      recycleResource = { bitmap.recycle() },
      deliverOnMain = { jpeg ->
        val current = tab.live && tab.generation == generation && tab.documentId == document && tab.geometryRevision == geometryRevision
        done(if (jpeg != null && jpeg.size <= MediaProducer.MAX_JPEG_BYTES && current) MediaProducerPicture(jpeg, geometry) else null)
      },
      cancelSettlement = { done(null) },
    )
  }

  private fun encode(tab: NativeTab, epoch: Int, channel: String, request: String, format: String, quality: Double, clip: ClipRecord?, attachment: String): CompletableFuture<String> {
    if (!coordinator.tryAcquireSlot()) throw BrowserFailure("capture-busy")
    val result = CompletableFuture<String>()
    var handedToCoordinator = false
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
      handedToCoordinator = true
      coordinator.submitWorkerOnly(
        runOnWorker = {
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
        },
        recycleResource = { bitmap.recycle() },
        cancelSettlement = { result.completeExceptionally(BrowserFailure("target-closed")) },
      )
    } catch (error: Throwable) {
      if (!handedToCoordinator) coordinator.releaseSlot()
      result.completeExceptionally(error)
    }
    return result
  }

  fun close() { coordinator.close() }
}
