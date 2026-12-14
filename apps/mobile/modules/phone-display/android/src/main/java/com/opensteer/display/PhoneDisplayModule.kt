package com.opensteer.display

import android.content.Context
import android.graphics.Color
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.util.Base64
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.types.OptimizedRecord
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView
import expo.modules.kotlin.viewevent.EventDispatcher

class PhoneDisplayModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("PhoneDisplay")
    // JavaScript reads this before using decodeBytes: an older binary keeps the base64 path.
    Constant("binaryPresentationVersion") { 1 }
    OnActivityEntersBackground { NativeMediaLinkPool.closeIdleClients() }
    AsyncFunction("preconnectMediaLink") { endpointUrl: String, authHeader: String, apiVersion: String? ->
      NativeMediaLinkPool.preconnect(endpointUrl, authHeader, apiVersion ?: "")
    }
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
    View(PhoneMediaSurfaceView::class) {
      Name("PhoneMediaSurface")
      Events("onMediaState")
      OnViewDestroys { view: PhoneMediaSurfaceView -> view.destroy() }
      Prop("endpointUrl") { view: PhoneMediaSurfaceView, value: String -> view.setEndpointUrl(value) }
      Prop("authHeader") { view: PhoneMediaSurfaceView, value: String -> view.setAuthHeader(value) }
      Prop("apiVersion") { view: PhoneMediaSurfaceView, value: String -> view.setApiVersion(value) }
      Prop("target") { view: PhoneMediaSurfaceView, value: Map<String, Any?>? -> view.setTarget(value) }
      Prop("mode") { view: PhoneMediaSurfaceView, value: String -> view.setMode(value) }
      Prop("active") { view: PhoneMediaSurfaceView, value: Boolean -> view.setActive(value) }
      Prop("preserve") { view: PhoneMediaSurfaceView, value: Boolean -> view.setPreserve(value) }
      Prop("upscale") { view: PhoneMediaSurfaceView, value: Boolean -> view.setUpscale(value) }
      Prop("zoomScale") { view: PhoneMediaSurfaceView, value: Double? -> view.setZoomScale(value ?: 1.0) }
      Prop("cornerRadius") { view: PhoneMediaSurfaceView, value: Double -> view.setCornerRadius(value) }
    }
  }
}

@OptimizedRecord
class FramePacket : Record {
  @Field var epoch: String = ""
  @Field var data: String = ""
  @Field var width: Int = 0
  @Field var height: Int = 0
  @Field var pts: Double = 0.0
  @Field var key: Boolean = false
  @Field var replayed: Boolean = false
}

@OptimizedRecord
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

class PhoneDisplayView(context: Context, appContext: AppContext) : ExpoView(context, appContext), SurfaceHolder.Callback {
  val onReady by EventDispatcher()
  val onNeedsKeyframe by EventDispatcher()
  private val surface = SurfaceView(context)
  private val cover = View(context).apply { setBackgroundColor(Color.BLACK) }
  private val thread = HandlerThread("opensteer-display-decoder", Process.THREAD_PRIORITY_FOREGROUND).apply { start() }
  private val worker = Handler(thread.looper)
  @Volatile private var epoch = ""
  @Volatile private var available = false
  @Volatile private var attached = true
  @Volatile private var visible = true
  @Volatile private var revision = 0L
  private var codec: MediaCodec? = null
  private val fence = KeyframeFence()
  private val output = HashMap<Long, java.util.ArrayDeque<Boolean>>()
  private var outputCount = 0
  private val bufferInfo = MediaCodec.BufferInfo()
  @Volatile private var pictureWidth = 0
  @Volatile private var pictureHeight = 0
  private var initialized = false
  @Volatile private var announced = false
  private var drainScheduled = false
  private val drain = object : Runnable {
    override fun run() {
      drainScheduled = false
      if (destroyed) return
      val decoder = codec ?: return
      if (outputCount == 0) return
      try { drainOutput(decoder); scheduleDrain() } catch (_: Exception) { recover() }
    }
  }
  private val lifecycle = DisplayDecodeLifecycle(
    maxPending = 4,
    postToWorker = worker::post,
    removeDrainCallback = { worker.removeCallbacks(drain) },
  )
  private val destroyed: Boolean get() = lifecycle.destroyed
  private fun scheduleDrain() {
    if (!destroyed && outputCount > 0 && !drainScheduled) drainScheduled = worker.postDelayed(drain, 10)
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
    if (destroyed) return
    epoch = next
    revision++
    fence.lost()
    announced = false
    if (!keepPicture) {
      onNeedsKeyframe(mapOf("epoch" to next, "pictureGone" to true))
      cover.visibility = View.VISIBLE
    }
    worker.post {
      if (destroyed) return@post
      if (keepPicture) {
        try { codec?.flush(); output.clear(); outputCount = 0 } catch (_: Exception) { recover() }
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
    if (destroyed) return
    post {
      if (!destroyed && wanted == epoch && stamp == revision) {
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
    outputCount = 0
    worker.removeCallbacks(drain)
    drainScheduled = false
  }
  /** [read] runs on the decoder thread, so base64 is decoded only for a frame the codec can take. */
  fun decode(frame: FrameMetadata, promise: Promise, read: () -> ByteArray) {
    val wanted = frame.epoch; val width = frame.width; val height = frame.height
    val pts = frame.pts.toLong(); val key = frame.key; val replayed = frame.replayed
    val number = fence.arrive()
    if (destroyed || wanted != epoch || !available || !visible || !attached) {
      if (!destroyed && wanted == epoch) fence.lost(number)
      promise.resolve(false)
      return
    }
    val stamp = revision
    lifecycle.submit(
      onRejectedBeforeWorker = { if (!destroyed && wanted == epoch && stamp == revision) fence.lost(number) },
      settle = promise::resolve,
    ) {
      var admitted = false
      try {
        if (destroyed || wanted != epoch || stamp != revision || !available || !visible || !attached) return@submit false
        if (!fence.allows(key)) return@submit false
        if (key && codec != null && (pictureWidth != width || pictureHeight != height)) release()
        if (codec == null) {
          if (!key) return@submit false
          pictureWidth = width; pictureHeight = height
          // React Native owns the parent layout pass; requesting one does not
          // reliably relayout these Android children when codec geometry arrives.
          post { if (!destroyed) layoutPicture() }
          val format = MediaFormat.createVideoFormat("video/avc", width, height)
          // The first AVC decoder may not take this size (the emulator's starts at 96 × 96) and then never outputs.
          val decoder = MediaCodec.createByCodecName(requireNotNull(decoders.findDecoderForFormat(format)))
          try {
            format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 4 * 1_048_576)
            format.setInteger(MediaFormat.KEY_PRIORITY, 0)
            // A decoder that advertises low latency outputs each picture as soon as it is decoded.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
              decoder.codecInfo.getCapabilitiesForType("video/avc").isFeatureSupported(MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency))
              format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
            try {
              decoder.configure(format, surface.holder.surface, null, 0)
            } catch (_: Exception) {
              decoder.reset()
              val fallback = MediaFormat.createVideoFormat("video/avc", width, height).apply {
                setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 4 * 1_048_576)
              }
              decoder.configure(fallback, surface.holder.surface, null, 0)
            }
            decoder.start(); codec = decoder
          } catch (error: Exception) { decoder.release(); throw error }
        }
        val decoder = requireNotNull(codec)
        if (key && !announced) decoder.setOnFrameRenderedListener({ _, _, _ -> post {
          if (!destroyed && wanted == epoch && stamp == revision && available && visible && attached && !announced) { announced = true; cover.visibility = View.GONE; onReady(mapOf("epoch" to wanted, "width" to width, "height" to height)) }
        } }, worker)
        drainOutput(decoder)
        // Replay can arrive faster than output. Wait on this decoder worker before resetting it.
        if (outputCount >= 4) drainOutput(decoder, 500_000)
        if (outputCount >= 4) { recover(); return@submit false }
        val index = decoder.dequeueInputBuffer(10_000)
        if (index < 0) return@submit false
        val bytes = read()
        require(bytes.isNotEmpty())
        val buffer = requireNotNull(decoder.getInputBuffer(index))
        if (bytes.size > buffer.capacity()) { recover(); return@submit false }
        buffer.clear(); buffer.put(bytes)
        output.getOrPut(pts) { java.util.ArrayDeque() }.addLast(!replayed)
        outputCount++
        decoder.queueInputBuffer(index, 0, bytes.size, pts, 0)
        fence.enqueued(key, number)
        admitted = true
        drainOutput(decoder)
        scheduleDrain()
        true
      } catch (_: Exception) {
        recover()
        false
      } finally {
        if (!admitted && !destroyed && wanted == epoch && stamp == revision) fence.lost(number)
      }
    }
  }
  private fun drainOutput(decoder: MediaCodec, firstTimeoutUs: Long = 0) {
    var timeout = firstTimeoutUs
    while (!destroyed) {
      val index = decoder.dequeueOutputBuffer(bufferInfo, timeout)
      if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
      timeout = 0
      if (index < 0) return
      val pictures = output[bufferInfo.presentationTimeUs]
      val polled = pictures?.pollFirst()
      if (polled != null) outputCount = (outputCount - 1).coerceAtLeast(0)
      val render = polled == true && !destroyed && available && visible && attached
      if (pictures?.isEmpty() == true) output.remove(bufferInfo.presentationTimeUs)
      decoder.releaseOutputBuffer(index, render)
    }
  }
  override fun surfaceCreated(holder: SurfaceHolder) {
    available = true
    if (!destroyed) onNeedsKeyframe(mapOf("epoch" to epoch))
  }
  override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit
  override fun surfaceDestroyed(holder: SurfaceHolder) { available = false; reset(epoch) }
  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    visible = visibility == View.VISIBLE
    if (initialized && !visible) reset(epoch)
  }
  override fun onAttachedToWindow() { super.onAttachedToWindow(); attached = true }
  fun destroy() {
    lifecycle.destroy(
      onStateInvalidated = {
        attached = false
        epoch = ""
        revision++
        fence.lost()
      },
      onCleanup = {
        release()
        thread.quitSafely()
      },
    )
  }
  override fun onDetachedFromWindow() {
    attached = false; reset(epoch)
    super.onDetachedFromWindow()
  }

  private companion object {
    val decoders by lazy { MediaCodecList(MediaCodecList.REGULAR_CODECS) }
  }
}
