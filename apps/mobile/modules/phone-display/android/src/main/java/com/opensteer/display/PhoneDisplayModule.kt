package com.opensteer.display

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.util.Base64
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.ViewOutlineProvider
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView
import expo.modules.kotlin.viewevent.EventDispatcher
import java.util.concurrent.atomic.AtomicInteger

class PhoneDisplayModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("PhoneDisplay")
    Constant("decoderRecoveryVersion") { 1 }
    // JavaScript reads this before using decodeBytes or the picture view: an
    // older binary has neither, and keeps the base64 and Image paths.
    Constant("binaryPresentationVersion") { 1 }
    // JavaScript reads this before negotiating H.264 browser video (`?video=h264`) or
    // mounting `PhoneBrowserVideo`. Older binaries omit it and stay on JPEG.
    Constant("browserVideoVersion") { 1 }
    // JavaScript reads this before mounting the unified native `/v1/media` surface.
    Constant("mediaPlaneVersion") { 1 }
    // The first view stays the module's default view, which older JavaScript requires by module name.
    View(PhoneDisplayView::class) {
      Events("onReady", "onNeedsKeyframe")
      OnViewDestroys { view: PhoneDisplayView -> view.destroy() }
      AsyncFunction("reset") { view: PhoneDisplayView, epoch: String -> view.reset(epoch) }
      AsyncFunction("resetKeepingPicture") { view: PhoneDisplayView, epoch: String -> view.reset(epoch, keepPicture = true) }
      AsyncFunction("decode") { view: PhoneDisplayView, frame: FramePacket, promise: Promise ->
        val data = frame.data
        if (data.length > 5_592_408) { view.lost(frame.epoch); promise.resolve(false) }
        else view.decode(FrameMetadata(frame), promise) { Base64.decode(data, Base64.NO_WRAP) }
      }
      // Expo copies the Uint8Array into a ByteArray once, on the JavaScript thread.
      AsyncFunction("decodeBytes") { view: PhoneDisplayView, bytes: ByteArray, metadata: FrameMetadata, promise: Promise ->
        if (bytes.size > 4_194_306) { view.lost(metadata.epoch); promise.resolve(false) } else view.decode(metadata, promise) { bytes }
      }
    }
    View(PhoneDisplayPictureView::class) {
      Name("PhoneDisplayPicture")
      Events("onCleared", "onShown")
      OnViewDestroys { view: PhoneDisplayPictureView -> view.destroy() }
      AsyncFunction("clear") { view: PhoneDisplayPictureView, generation: Int -> view.clear(generation) }
      AsyncFunction("present") { view: PhoneDisplayPictureView, bytes: ByteArray, metadata: PictureMetadata, promise: Promise ->
        view.present(bytes, metadata.request()) { promise.resolve(it.wire) }
      }
    }
    View(PhoneBrowserVideoView::class) {
      Name("PhoneBrowserVideo")
      Events("onFrameEnqueued", "onDecodeError", "onShown", "onCleared")
      OnViewDestroys { view: PhoneBrowserVideoView -> view.destroy() }
      AsyncFunction("resetBrowserVideo") { view: PhoneBrowserVideoView, epoch: Int -> view.reset(epoch) }
      AsyncFunction("clearBrowserVideo") { view: PhoneBrowserVideoView, epoch: Int -> view.clear(epoch) }
      AsyncFunction("decodeBrowserVideo") { view: PhoneBrowserVideoView, bytes: ByteArray, metadata: BrowserVideoMetadata, promise: Promise ->
        if (bytes.size > 4_194_306) { view.lost(metadata.epoch); promise.resolve(false) }
        else view.decode(metadata, promise) { bytes }
      }
    }
    View(PhoneMediaSurfaceView::class) {
      Name("PhoneMediaSurface")
      Events("onMediaState")
      OnViewDestroys { view: PhoneMediaSurfaceView -> view.destroy() }
      Prop("endpointUrl") { view: PhoneMediaSurfaceView, value: String -> view.setEndpointUrl(value) }
      Prop("authHeader") { view: PhoneMediaSurfaceView, value: String -> view.setAuthHeader(value) }
      Prop("apiVersion") { view: PhoneMediaSurfaceView, value: String -> view.setApiVersion(value) }
      Prop("sessionId") { view: PhoneMediaSurfaceView, value: String -> view.setSessionId(value) }
      Prop("surfaceId") { view: PhoneMediaSurfaceView, value: String -> view.setSurfaceId(value) }
      Prop("mode") { view: PhoneMediaSurfaceView, value: String -> view.setMode(value) }
      Prop("active") { view: PhoneMediaSurfaceView, value: Boolean -> view.setActive(value) }
      Prop("preserve") { view: PhoneMediaSurfaceView, value: Boolean -> view.setPreserve(value) }
      Prop("upscale") { view: PhoneMediaSurfaceView, value: Boolean -> view.setUpscale(value) }
      Prop("cornerRadius") { view: PhoneMediaSurfaceView, value: Double -> view.setCornerRadius(value) }
    }
  }
}

class FramePacket : Record {
  @Field var epoch: String = ""
  @Field var data: String = ""
  @Field var width: Int = 0
  @Field var height: Int = 0
  @Field var pts: Double = 0.0
  @Field var key: Boolean = false
  @Field var replayed: Boolean = false
}

class FrameMetadata() : Record {
  @Field var epoch: String = ""
  @Field var width: Int = 0
  @Field var height: Int = 0
  @Field var pts: Double = 0.0
  @Field var key: Boolean = false
  @Field var replayed: Boolean = false
  constructor(packet: FramePacket) : this() {
    epoch = packet.epoch; width = packet.width; height = packet.height
    pts = packet.pts; key = packet.key; replayed = packet.replayed
  }
}

class PictureMetadata : Record {
  @Field var generation: Int = 0
  @Field var fence: String = ""
  @Field var width: Int = 0
  @Field var height: Int = 0
  @Field var regionWidth: Double = 0.0
  @Field var regionHeight: Double = 0.0
  @Field var upscale: Boolean = true
  @Field var cornerRadius: Double = 0.0
  fun request() = PictureRequest(generation, fence, width, height, regionWidth, regionHeight, upscale, cornerRadius)
}

class BrowserVideoMetadata : Record {
  @Field var epoch: Int = 0
  @Field var seq: Int = 0
  @Field var width: Int = 0
  @Field var height: Int = 0
  @Field var pts: Double = 0.0
  @Field var key: Boolean = false
  @Field var regionWidth: Double = 0.0
  @Field var regionHeight: Double = 0.0
  @Field var upscale: Boolean = true
  @Field var cornerRadius: Double = 0.0
  fun layoutRequest() = PictureRequest(epoch, epoch.toString(), width, height, regionWidth, regionHeight, upscale, cornerRadius)
}

class PhoneDisplayView(context: Context, appContext: AppContext) : ExpoView(context, appContext), SurfaceHolder.Callback {
  val onReady by EventDispatcher()
  val onNeedsKeyframe by EventDispatcher()
  private val surface = SurfaceView(context)
  private val cover = View(context).apply { setBackgroundColor(Color.BLACK) }
  private val thread = HandlerThread("opensteer-display-decoder").apply { start() }
  private val worker = Handler(thread.looper)
  private val pending = AtomicInteger()
  @Volatile private var epoch = ""
  @Volatile private var available = false
  @Volatile private var attached = true
  @Volatile private var visible = true
  @Volatile private var revision = 0L
  private var codec: MediaCodec? = null
  private val fence = KeyframeFence()
  private val output = HashMap<Long, java.util.ArrayDeque<Boolean>>()
  @Volatile private var pictureWidth = 0
  @Volatile private var pictureHeight = 0
  private var initialized = false
  private var announced = false
  private val drain = object : Runnable {
    override fun run() {
      val decoder = codec ?: return
      try { drainOutput(decoder) } catch (_: Exception) { recover() }
      if (codec != null) worker.postDelayed(this, 10)
    }
  }
  init {
    addView(surface); addView(cover)
    surface.holder.addCallback(this)
    initialized = true
  }
  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    layoutPicture()
  }
  private fun layoutPicture() {
    val scale = if (pictureWidth > 0 && pictureHeight > 0) minOf(width.toDouble() / pictureWidth, height.toDouble() / pictureHeight) else 1.0
    val fittedWidth = if (pictureWidth > 0) (pictureWidth * scale).toInt() else width
    val fittedHeight = if (pictureHeight > 0) (pictureHeight * scale).toInt() else height
    val x = (width - fittedWidth) / 2; val y = (height - fittedHeight) / 2
    surface.layout(x, y, x + fittedWidth, y + fittedHeight); cover.layout(0, 0, width, height)
  }
  fun reset(next: String, keepPicture: Boolean = false) {
    epoch = next
    revision++
    fence.lost()
    announced = false
    if (!keepPicture) {
      onNeedsKeyframe(mapOf("epoch" to next, "pictureGone" to true))
      cover.visibility = View.VISIBLE
    }
    worker.post {
      if (keepPicture) {
        try { codec?.flush(); output.clear() } catch (_: Exception) { recover() }
      } else release()
    }
  }
  fun lost(wanted: String) { if (wanted == epoch) fence.lost() }
  private fun recover() {
    val wanted = epoch
    revision++
    fence.lost()
    val stamp = revision
    release()
    post {
      if (wanted == epoch && stamp == revision) {
        announced = false
        cover.visibility = View.VISIBLE
        onNeedsKeyframe(mapOf("epoch" to wanted, "pictureGone" to true))
      }
    }
  }
  private fun release() {
    codec?.let { runCatching { it.stop() }; runCatching { it.release() } }
    codec = null
    output.clear()
    worker.removeCallbacks(drain)
  }
  /** [read] runs on the decoder thread, so base64 is decoded only for a frame the codec can take. */
  fun decode(frame: FrameMetadata, promise: Promise, read: () -> ByteArray) {
    val wanted = frame.epoch; val width = frame.width; val height = frame.height
    val pts = frame.pts.toLong(); val key = frame.key; val replayed = frame.replayed
    val number = fence.arrive()
    if (wanted != epoch || !available || !visible || !attached) {
      if (wanted == epoch) fence.lost(number); promise.resolve(false); return
    }
    if (pending.incrementAndGet() > 4) { pending.decrementAndGet(); fence.lost(number); promise.resolve(false); return }
    val stamp = revision
    worker.post {
      var admitted = false
      try {
        if (wanted != epoch || stamp != revision || !available || !visible || !attached) { promise.resolve(false); return@post }
        if (!fence.allows(key)) { promise.resolve(false); return@post }
        if (key && codec != null && (pictureWidth != width || pictureHeight != height)) release()
        if (codec == null) {
          if (!key) { promise.resolve(false); return@post }
          pictureWidth = width; pictureHeight = height
          // React Native owns the parent layout pass; requesting one does not
          // reliably relayout these Android children when codec geometry arrives.
          post { layoutPicture() }
          val format = MediaFormat.createVideoFormat("video/avc", width, height)
          // The first AVC decoder may not take this size (the emulator's starts at 96 × 96) and then never outputs.
          val decoder = MediaCodec.createByCodecName(requireNotNull(decoders.findDecoderForFormat(format)))
          try {
            format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 4 * 1_048_576)
            // A decoder that advertises low latency outputs each picture as soon as it is decoded.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
              decoder.codecInfo.getCapabilitiesForType("video/avc").isFeatureSupported(MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency))
              format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
            decoder.configure(format, surface.holder.surface, null, 0)
            decoder.start(); codec = decoder
            worker.post(drain)
          } catch (error: Exception) { decoder.release(); throw error }
        }
        val decoder = requireNotNull(codec)
        if (key) decoder.setOnFrameRenderedListener({ _, _, _ -> post {
          if (wanted == epoch && stamp == revision && available && visible && attached && !announced) { announced = true; cover.visibility = View.GONE; onReady(mapOf("epoch" to wanted, "width" to width, "height" to height)) }
        } }, worker)
        drainOutput(decoder)
        // Replay can arrive faster than output. Wait on this decoder worker before resetting it.
        if (output.values.sumOf { it.size } >= 4) drainOutput(decoder, 500_000)
        if (output.values.sumOf { it.size } >= 4) { recover(); promise.resolve(false); return@post }
        val index = decoder.dequeueInputBuffer(10_000)
        if (index < 0) { promise.resolve(false); return@post }
        val bytes = read()
        require(bytes.isNotEmpty())
        val buffer = requireNotNull(decoder.getInputBuffer(index))
        if (bytes.size > buffer.capacity()) { recover(); promise.resolve(false); return@post }
        buffer.clear(); buffer.put(bytes)
        output.getOrPut(pts) { java.util.ArrayDeque() }.addLast(!replayed)
        decoder.queueInputBuffer(index, 0, bytes.size, pts, 0)
        fence.enqueued(key, number)
        admitted = true
        drainOutput(decoder)
        promise.resolve(true)
      } catch (_: Exception) { recover(); promise.resolve(false) }
      finally { if (!admitted && wanted == epoch && stamp == revision) fence.lost(number); pending.decrementAndGet() }
    }
  }
  private fun drainOutput(decoder: MediaCodec, firstTimeoutUs: Long = 0) {
    var timeout = firstTimeoutUs
    val info = MediaCodec.BufferInfo()
    while (true) {
      val index = decoder.dequeueOutputBuffer(info, timeout)
      timeout = 0
      if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
      if (index < 0) return
      val pictures = output[info.presentationTimeUs]
      val render = pictures?.pollFirst() == true && available && visible && attached
      if (pictures?.isEmpty() == true) output.remove(info.presentationTimeUs)
      decoder.releaseOutputBuffer(index, render)
    }
  }
  override fun surfaceCreated(holder: SurfaceHolder) {
    available = true
    onNeedsKeyframe(mapOf("epoch" to epoch))
  }
  override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit
  override fun surfaceDestroyed(holder: SurfaceHolder) { available = false; reset(epoch) }
  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    visible = visibility == View.VISIBLE
    if (initialized && !visible) reset(epoch)
  }
  override fun onAttachedToWindow() { super.onAttachedToWindow(); attached = true }
  fun destroy() { attached = false; reset(""); worker.post { thread.quitSafely() } }
  override fun onDetachedFromWindow() {
    attached = false; reset(epoch)
    super.onDetachedFromWindow()
  }

  private companion object {
    val decoders by lazy { MediaCodecList(MediaCodecList.REGULAR_CODECS) }
  }
}

/**
 * A browser picture surface: deliveries decode off the main thread and only
 * the newest finished bitmap replaces the one shown. Pixels live only in this
 * view, and clear before anything else may aim input at them.
 */
class PhoneDisplayPictureView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  val onCleared by EventDispatcher()
  val onShown by EventDispatcher()
  private val thread = HandlerThread("opensteer-picture-decoder").apply { start() }
  private val worker = Handler(thread.looper)
  private val main = Handler(Looper.getMainLooper())
  private val queue = PictureQueue<ByteArray>()
  // A picture that never draws loses its pixels, so JavaScript stops aiming at them.
  private val picture = PictureSurface(context) { onCleared(mapOf("generation" to queue.generation)) }
  private var attached = false
  private var visible = true
  private var destroyed = false
  init { addView(picture) }
  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    picture.layout(0, 0, width, height)
  }
  private val showing get() = attached && visible && !destroyed
  fun clear(generation: Int) {
    // Stale: this view already took a newer generation from a picture. Its picture stays.
    if (generation < queue.generation) return
    queue.clear(generation)
    picture.show(null, null)
  }
  /** JavaScript may draw again what this view dropped while it could not show. */
  private fun shownAgain() {
    if (showing) onShown(mapOf("generation" to queue.generation))
  }
  /** Leaves the generation alone: the same deliveries may draw once the view is shown again. */
  private fun blank() {
    queue.clear(queue.generation)
    if (picture.show(null, null)) onCleared(mapOf("generation" to queue.generation))
  }
  fun present(bytes: ByteArray, request: PictureRequest, settle: (PictureOutcome) -> Unit) {
    val receipt = PictureReceipt(settle)
    if (!showing) { receipt(PictureOutcome.DROPPED); return }
    // A newer generation than the view was told: take it, pixels and all, as its clear would have.
    if (request.generation > queue.generation) clear(request.generation)
    queue.submit(request, bytes, receipt)?.let(::decode)
  }
  private fun decode(job: PictureQueue.Job<ByteArray>) {
    worker.post {
      val bitmap = runCatching { decodeBitmap(job.payload, job.request.width, job.request.height) }.getOrNull()
      main.post {
        val (shown, next) = queue.complete(bitmap != null)
        if (shown != null && bitmap != null) {
          if (showing) picture.show(bitmap, shown.request, shown.receipt)
          else shown.receipt(PictureOutcome.DROPPED)
        }
        next?.let(::decode)
      }
    }
  }
  override fun onAttachedToWindow() { super.onAttachedToWindow(); attached = true; shownAgain() }
  override fun onDetachedFromWindow() {
    attached = false; blank()
    super.onDetachedFromWindow()
  }
  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    visible = visibility == View.VISIBLE
    if (!visible) blank() else shownAgain()
  }
  fun destroy() {
    destroyed = true
    queue.clear(queue.generation)
    picture.show(null, null)
    thread.quitSafely()
  }

  private companion object {
    /** A raster other than the one declared is never shown: input geometry follows the declaration. */
    fun decodeBitmap(bytes: ByteArray, width: Int, height: Int): Bitmap? {
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
      if (bounds.outWidth != width || bounds.outHeight != height) return null
      return BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.takeIf { it.width == width && it.height == height }
    }
  }
}

/**
 * Draws the one shown bitmap into its aspect-fit rect. A picture settles as
 * presented only when it is actually drawn, so input never aims at one that
 * was replaced or cleared first. A view that does not draw it within a bounded
 * wait drops it and removes its pixels, so it can never appear later without
 * a receipt that describes it.
 */
private class PictureSurface(context: Context, private val abandoned: () -> Unit) : View(context) {
  private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
  private val clip = Path()
  private val target = RectF()
  private var bitmap: Bitmap? = null
  private var request: PictureRequest? = null
  private var undrawn: PictureReceipt? = null
  private val abandon = Runnable { if (show(null, null)) abandoned() }
  /** Returns whether a picture was on screen before. */
  fun show(next: Bitmap?, nextRequest: PictureRequest?, receipt: PictureReceipt? = null): Boolean {
    val had = bitmap != null
    settle(PictureOutcome.DROPPED)
    bitmap = next
    request = nextRequest
    undrawn = receipt
    if (receipt != null) postDelayed(abandon, 1_000)
    invalidate()
    return had
  }
  private fun settle(outcome: PictureOutcome) {
    removeCallbacks(abandon)
    undrawn?.invoke(outcome)
    undrawn = null
  }
  override fun onDraw(canvas: Canvas) {
    val shown = bitmap ?: return
    // Laid out in density-independent pixels, as React Native lays out the page around it.
    val density = resources.displayMetrics.density
    // An empty view leaves the receipt to the bounded wait: a later layout may still draw it.
    val shape = request ?: return
    val rect = shape.rect(width / density.toDouble(), height / density.toDouble()) ?: return
    target.set(rect[0].toFloat() * density, rect[1].toFloat() * density, rect[2].toFloat() * density, rect[3].toFloat() * density)
    val radius = shape.radius(width / density.toDouble(), height / density.toDouble()).toFloat() * density
    canvas.save()
    if (radius > 0) {
      clip.reset(); clip.addRoundRect(target, radius, radius, Path.Direction.CW)
      canvas.clipPath(clip)
    }
    canvas.drawBitmap(shown, null, target, paint)
    canvas.restore()
    settle(PictureOutcome.PRESENTED)
  }
}

/**
 * Hardware-accelerated H.264 browser video surface backed by a transparent
 * [TextureView] so it composites cleanly alongside [PhoneDisplayPictureView]
 * with identical aspect-fit placement and rounded-corner clipping.
 *
 * Decode errors release the codec and emit `onDecodeError` once so JavaScript
 * can request a keyframe or fall back to JPEG cleanly without an infinite
 * native recovery loop.
 */
class PhoneBrowserVideoView(context: Context, appContext: AppContext) :
  ExpoView(context, appContext),
  TextureView.SurfaceTextureListener {
  val onFrameEnqueued by EventDispatcher()
  val onDecodeError by EventDispatcher()
  val onShown by EventDispatcher()
  val onCleared by EventDispatcher()

  private var cornerRadiusPx = 0f
  private val texture = TextureView(context).apply {
    isOpaque = false
    visibility = View.VISIBLE
    clipToOutline = true
    outlineProvider = object : ViewOutlineProvider() {
      override fun getOutline(view: View, outline: Outline) {
        if (cornerRadiusPx > 0f) {
          outline.setRoundRect(0, 0, view.width, view.height, cornerRadiusPx)
        } else {
          outline.setRect(0, 0, view.width, view.height)
        }
      }
    }
  }
  private val thread = HandlerThread("opensteer-browser-video-decoder").apply { start() }
  private val worker = Handler(thread.looper)
  private val pending = AtomicInteger()
  @Volatile private var epoch = 0
  @Volatile private var available = false
  @Volatile private var attached = false
  @Volatile private var visible = true
  @Volatile private var destroyed = false
  @Volatile private var revision = 0L
  @Volatile private var surface: Surface? = null
  private var codec: MediaCodec? = null
  private data class PendingFrameMeta(
    val epoch: Int,
    val stamp: Long,
    val seq: Int,
    val width: Int,
    val height: Int,
    val layoutReq: PictureRequest,
  )

  private var videoWidth = 0
  private var videoHeight = 0
  private var queuedOutputs = 0
  private val pendingOutputs = java.util.ArrayDeque<PendingFrameMeta>()
  private val fence = KeyframeFence()
  @Volatile private var hasFrame = false
  @Volatile private var layoutRequest: PictureRequest? = null
  private var wasBlanked = false
  private var initialized = false

  private val drain = object : Runnable {
    override fun run() {
      val decoder = codec ?: return
      val wanted = epoch
      val stamp = revision
      try {
        drainOutput(decoder)
      } catch (error: Exception) {
        failDecode(wanted, stamp, error.message ?: error.javaClass.simpleName)
        return
      }
      // Only keep polling while decoded frames are actually pending output (zero idle CPU on static pages).
      if (codec != null && queuedOutputs > 0) worker.postDelayed(this, 10)
    }
  }

  init {
    setBackgroundColor(Color.TRANSPARENT)
    addView(texture)
    texture.surfaceTextureListener = this
    initialized = true
  }

  private val showing get() = available && attached && visible && !destroyed

  private fun runOnMain(action: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) action() else post(action)
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    layoutVideo()
  }

  private fun layoutVideo() {
    val req = layoutRequest
    if (!hasFrame || req == null || width <= 0 || height <= 0) {
      // Keep TextureView laid out and visible with non-zero alpha until its SurfaceTexture
      // is created, otherwise Android skips getHardwareLayer() and onSurfaceTextureAvailable never fires.
      if (width > 0 && height > 0) texture.layout(0, 0, width, height)
      texture.alpha = if (available) 0f else 1f
      return
    }
    val density = resources.displayMetrics.density.toDouble()
    if (density <= 0.0) {
      texture.alpha = if (available) 0f else 1f
      return
    }
    val rect = req.rect(width / density, height / density)
    if (rect == null) {
      texture.alpha = if (available) 0f else 1f
      return
    }
    val l = (rect[0] * density).toInt()
    val t = (rect[1] * density).toInt()
    val r = (rect[2] * density).toInt()
    val b = (rect[3] * density).toInt()
    cornerRadiusPx = (req.radius(width / density, height / density) * density).toFloat()
    texture.layout(l, t, r, b)
    texture.invalidateOutline()
    texture.alpha = 1f
  }

  fun reset(next: Int) {
    if (next < epoch) return
    epoch = next
    revision++
    fence.lost()
    worker.post {
      try {
        codec?.flush()
        queuedOutputs = 0
        pendingOutputs.clear()
        worker.removeCallbacks(drain)
      } catch (_: Exception) {
        releaseCodec()
      }
    }
  }

  fun clear(next: Int) {
    if (next < epoch) return
    epoch = next
    revision++
    fence.lost()
    hasFrame = false
    layoutRequest = null
    runOnMain { layoutVideo() }
    worker.post { releaseCodec() }
  }

  fun lost(wanted: Int) {
    if (wanted == epoch) fence.lost()
  }

  private fun blank(releaseSurface: Boolean, textureToRelease: SurfaceTexture? = null) {
    revision++
    fence.lost()
    val hadPixels = hasFrame
    hasFrame = false
    wasBlanked = true
    runOnMain { layoutVideo() }
    val surfaceToRelease = if (releaseSurface) surface.also { surface = null } else null
    worker.post {
      releaseCodec()
      surfaceToRelease?.let { runCatching { it.release() } }
      textureToRelease?.let { runCatching { it.release() } }
    }
    if (hadPixels) {
      onCleared(mapOf("epoch" to epoch))
    }
  }

  private fun shownAgain() {
    if (!showing) return
    val shouldNotify = wasBlanked
    wasBlanked = false
    if (shouldNotify) {
      onShown(mapOf("epoch" to epoch))
    }
  }

  private fun releaseCodec() {
    codec?.let {
      runCatching { it.stop() }
      runCatching { it.release() }
    }
    codec = null
    videoWidth = 0
    videoHeight = 0
    queuedOutputs = 0
    pendingOutputs.clear()
    worker.removeCallbacks(drain)
  }

  private fun failDecode(wanted: Int, stamp: Long, reason: String) {
    if (wanted != epoch || stamp != revision) return
    revision++
    fence.lost()
    releaseCodec()
    post {
      if (wanted == epoch && !destroyed) {
        hasFrame = false
        layoutVideo()
        onDecodeError(mapOf("epoch" to wanted, "reason" to reason))
      }
    }
  }

  /** [read] runs on the decoder thread, so bytes are copied only when the codec can accept them. */
  fun decode(frame: BrowserVideoMetadata, promise: Promise, read: () -> ByteArray) {
    val wanted = frame.epoch
    if (wanted < epoch) {
      promise.resolve(false)
      return
    }
    if (wanted > epoch) {
      // Adopt a newer epoch if an earlier reset/clear missed before the native view mounted.
      clear(wanted)
    }
    val width = frame.width
    val height = frame.height
    val pts = frame.pts.toLong()
    val key = frame.key
    val seq = frame.seq
    val layoutReq = frame.layoutRequest()
    val number = fence.arrive()
    if (wanted != epoch || !showing) {
      if (wanted == epoch) fence.lost(number)
      promise.resolve(false)
      return
    }
    if (pending.incrementAndGet() > 8) {
      pending.decrementAndGet()
      fence.lost(number)
      promise.resolve(false)
      return
    }
    val stamp = revision
    worker.post {
      var admitted = false
      try {
        val targetSurface = surface
        if (wanted != epoch || stamp != revision || !showing || targetSurface == null || !targetSurface.isValid) {
          promise.resolve(false)
          return@post
        }
        if (!fence.allows(key)) {
          promise.resolve(false)
          return@post
        }
        if (key && codec != null && (videoWidth != width || videoHeight != height)) {
          releaseCodec()
        }
        if (codec == null) {
          if (!key) {
            promise.resolve(false)
            return@post
          }
          val format = MediaFormat.createVideoFormat("video/avc", width, height)
          val codecName = decoders.findDecoderForFormat(format)
          if (codecName == null) {
            failDecode(wanted, stamp, "no-decoder-for-format")
            promise.resolve(false)
            return@post
          }
          val decoder = MediaCodec.createByCodecName(codecName)
          try {
            format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 4 * 1_048_576)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
              decoder.codecInfo.getCapabilitiesForType("video/avc").isFeatureSupported(MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency)) {
              format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
            }
            decoder.configure(format, targetSurface, null, 0)
            decoder.start()
            codec = decoder
            videoWidth = width
            videoHeight = height
            queuedOutputs = 0
            pendingOutputs.clear()
          } catch (error: Exception) {
            runCatching { decoder.release() }
            throw error
          }
        }
        val decoder = codec
        if (decoder == null) {
          promise.resolve(false)
          return@post
        }
        drainOutput(decoder)
        if (queuedOutputs >= 8) drainOutput(decoder, 250_000)
        // Clean backpressure: drop the rest of the GOP without reporting a fatal decode error.
        if (queuedOutputs >= 8) {
          promise.resolve(false)
          return@post
        }
        val index = decoder.dequeueInputBuffer(10_000)
        if (index < 0) {
          promise.resolve(false)
          return@post
        }
        val bytes = read()
        if (bytes.isEmpty()) {
          promise.resolve(false)
          return@post
        }
        val buffer = decoder.getInputBuffer(index)
        if (buffer == null || bytes.size > buffer.capacity()) {
          failDecode(wanted, stamp, "input-buffer-overflow")
          promise.resolve(false)
          return@post
        }
        buffer.clear()
        buffer.put(bytes)
        decoder.queueInputBuffer(index, 0, bytes.size, pts, 0)
        queuedOutputs++
        pendingOutputs.addLast(PendingFrameMeta(wanted, stamp, seq, width, height, layoutReq))
        fence.enqueued(key, number)
        admitted = true
        drainOutput(decoder)
        if (queuedOutputs > 0) {
          worker.removeCallbacks(drain)
          worker.postDelayed(drain, 10)
        }
        promise.resolve(true)
      } catch (error: Exception) {
        failDecode(wanted, stamp, error.message ?: error.javaClass.simpleName)
        promise.resolve(false)
      } finally {
        if (!admitted && wanted == epoch && stamp == revision) fence.lost(number)
        pending.decrementAndGet()
      }
    }
  }

  private fun drainOutput(decoder: MediaCodec, firstTimeoutUs: Long = 0) {
    var timeout = firstTimeoutUs
    val info = MediaCodec.BufferInfo()
    while (true) {
      val index = decoder.dequeueOutputBuffer(info, timeout)
      timeout = 0
      if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
      if (index < 0) return
      if (queuedOutputs > 0) queuedOutputs--
      val meta = pendingOutputs.pollFirst()
      val render = showing
      decoder.releaseOutputBuffer(index, render)
      if (render && meta != null) {
        post {
          if (meta.epoch == epoch && meta.stamp == revision && showing) {
            hasFrame = true
            layoutRequest = meta.layoutReq
            layoutVideo()
            onFrameEnqueued(
              mapOf(
                "epoch" to meta.epoch,
                "seq" to meta.seq,
                "width" to meta.width,
                "height" to meta.height,
              ),
            )
          }
        }
      }
    }
  }

  override fun onSurfaceTextureAvailable(surfaceTexture: SurfaceTexture, width: Int, height: Int) {
    val previousSurface = surface
    surface = Surface(surfaceTexture)
    available = true
    if (previousSurface != null) {
      worker.post {
        releaseCodec()
        runCatching { previousSurface.release() }
      }
    }
    layoutVideo()
    shownAgain()
  }

  override fun onSurfaceTextureSizeChanged(surfaceTexture: SurfaceTexture, width: Int, height: Int) = Unit

  override fun onSurfaceTextureDestroyed(surfaceTexture: SurfaceTexture): Boolean {
    available = false
    // Return false so Android keeps the SurfaceTexture alive until the decoder worker finishes
    // stopping/releasing MediaCodec and its Surface, preventing use-after-destroy crashes.
    blank(releaseSurface = true, textureToRelease = surfaceTexture)
    return false
  }

  override fun onSurfaceTextureUpdated(surfaceTexture: SurfaceTexture) = Unit

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    visible = visibility == View.VISIBLE
    if (!initialized) return
    if (!visible) blank(releaseSurface = false) else shownAgain()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached = true
    shownAgain()
  }

  override fun onDetachedFromWindow() {
    attached = false
    blank(releaseSurface = false)
    super.onDetachedFromWindow()
  }

  fun destroy() {
    destroyed = true
    attached = false
    available = false
    revision++
    fence.lost()
    hasFrame = false
    layoutRequest = null
    val surfaceToRelease = surface.also { surface = null }
    worker.post {
      releaseCodec()
      surfaceToRelease?.let { runCatching { it.release() } }
      thread.quitSafely()
    }
  }

  private companion object {
    val decoders by lazy { MediaCodecList(MediaCodecList.REGULAR_CODECS) }
  }
}
