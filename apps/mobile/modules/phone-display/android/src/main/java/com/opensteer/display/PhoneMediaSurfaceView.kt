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
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.view.ViewOutlineProvider
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

/**
 * Unified native `/v1/media` surface for Android: subscribes through the shared
 * `NativeMediaLinkPool`, decodes hardware H.264 into a `TextureView` via `MediaCodec` (and JPEG
 * frames and posters via `BitmapFactory` on a background thread), tells the link each frame at
 * decoder output, drains delayed hardware outputs for still pages, and emits ONLY lightweight
 * state events to React Native — zero frame bytes cross the JS bridge.
 */
class PhoneMediaSurfaceView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext), TextureView.SurfaceTextureListener {
  val onMediaState by EventDispatcher()

  private val roundedOutlineProvider = object : ViewOutlineProvider() {
    override fun getOutline(view: View, outline: Outline) {
      outline.setRoundRect(0, 0, view.width, view.height, stillRadiusPx)
    }
  }
  private val textureView = TextureView(context).apply {
    isOpaque = false
    visibility = View.VISIBLE
    alpha = 0.01f
    outlineProvider = roundedOutlineProvider
    surfaceTextureListener = this@PhoneMediaSurfaceView
  }
  private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
  private val clipPath = Path()
  private val decodeThread =
    HandlerThread("opensteer-media-surface", Process.THREAD_PRIORITY_FOREGROUND).apply { start() }
  private val worker = Handler(decodeThread.looper)

  private var endpointUrl: String = ""
  private var authHeader: String = ""
  private var apiVersion: String = ""
  private var target: MediaSubscribeTarget? = null
  private var mode: String = "control"
  private var active: Boolean = false
  private var preserve: Boolean = false
  private var upscale: Boolean = true
  private var zoomScale: Double = 1.0
  private var cornerRadiusDp: Double = 0.0

  private data class SubscriptionKey(
    val endpoint: String,
    val apiVersion: String,
    val target: MediaSubscribeTarget,
    val mode: String,
  )

  private var subscriptionKey: SubscriptionKey? = null
  private var pictureFence: Long = 0L
  @Volatile private var subscriptionGen: Long = 0L
  @Volatile private var token: MediaSubscriptionToken? = null
  /** What the media link last said about this view's subscription. */
  private var phase: String = MediaViewPhase.CONNECTING.value
  private var reason: String? = null
  private var stale: Boolean = true
  private var config: MediaConfigBody? = null
  /** The CONFIG of the decoded frame on screen, which input maps onto. */
  private var displayedConfig: MediaConfigBody? = null
  /** A decoded frame is on screen, from this subscription or (kept by `preserve`) an earlier one. */
  @Volatile private var hasFrame: Boolean = false
  private var showingVideo: Boolean = false
  /** A JPEG frame or the poster. */
  private var stillBitmap: Bitmap? = null
  private var stillRect = RectF()
  private var stillRadiusPx = 0f
  private var laidOutRadiusPx = -1f
  private var laidOutAlpha = -1f
  private var published: Map<String, Any>? = null

  private data class QueuedFrameMeta(
    val gen: Long,
    val fence: Long,
    val header: MediaFrameHeader,
    val config: MediaConfigBody?,
  )

  // Worker-owned decoder state (except volatile cross-thread surface/lifecycle flags).
  @Volatile private var surface: Surface? = null
  private var workerConfig: MediaConfigBody? = null
  private var codec: MediaCodec? = null
  private var codecWidth: Int = 0
  private var codecHeight: Int = 0
  private var waitingForKey: Boolean = true
  private var lastKeyReqAtMs: Long = 0L
  private var pendingOutputs: Int = 0
  private val queuedFrames = LinkedHashMap<Long, QueuedFrameMeta>()
  // Android 14 guarantees a callback for each rendered frame, including a lone keyframe.
  private val reportsPresentedFrames = Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
  private val presentingFrames = LinkedHashMap<Long, QueuedFrameMeta>()
  private var nextDecodePtsUs: Long = 0L
  private var drainAttempts: Int = 0
  private var drainRunnable: Runnable? = null
  private val outputBufferInfo = MediaCodec.BufferInfo()
  private var workerPresentedGen: Long = -1L
  private var workerPresentedFence: Long = -1L
  private var workerPresentedConfig: MediaConfigBody? = null

  @Volatile private var attached: Boolean = false
  @Volatile private var visible: Boolean = true
  @Volatile private var destroyed: Boolean = false

  init {
    setWillNotDraw(false)
    setBackgroundColor(Color.TRANSPARENT)
    addView(textureView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
  }

  fun setEndpointUrl(value: String) { endpointUrl = value; syncSubscription() }
  fun setAuthHeader(value: String) {
    authHeader = value
    if (endpointUrl.isNotEmpty()) {
      NativeMediaLinkPool.updateAuthHeader(endpointUrl, apiVersion, value)
    }
    syncSubscription()
  }
  fun setApiVersion(value: String) { apiVersion = value; syncSubscription() }
  fun setTarget(value: Map<String, Any?>?) {
    target = value?.let { runCatching { MediaWire.decodeTarget(it) }.getOrNull() }
    syncSubscription()
  }
  fun setMode(value: String) { mode = value; syncSubscription() }
  fun setActive(value: Boolean) { active = value; syncSubscription() }
  fun setPreserve(value: Boolean) { preserve = value }
  fun setUpscale(value: Boolean) { upscale = value; placeLayers() }
  fun setZoomScale(value: Double) {
    if (zoomScale == value) return
    zoomScale = value
    token?.setViewLongSide(viewLongSide())
  }
  fun setCornerRadius(value: Double) { cornerRadiusDp = value; placeLayers() }

  /** The magnified long side in pixels; before the first layout, use the screen's long side. */
  private fun viewLongSide(): Int {
    val viewSide = max(width, height)
    val screen = resources.displayMetrics
    val side = if (viewSide > 0) viewSide else max(screen.widthPixels, screen.heightPixels)
    return zoomedViewLongSide(side, zoomScale)
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    placeLayers()
    if (width > 0 && height > 0) token?.setViewLongSide(viewLongSide())
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val bmp = stillBitmap ?: return
    if (showingVideo || bmp.isRecycled || stillRect.isEmpty) return
    if (stillRadiusPx > 0f) {
      clipPath.reset()
      clipPath.addRoundRect(stillRect, stillRadiusPx, stillRadiusPx, Path.Direction.CW)
      val saved = canvas.save()
      canvas.clipPath(clipPath)
      canvas.drawBitmap(bmp, null, stillRect, paint)
      canvas.restoreToCount(saved)
    } else {
      canvas.drawBitmap(bmp, null, stillRect, paint)
    }
  }

  private fun syncSubscription() {
    if (destroyed) return
    // Auth header rotates in-place on the pooled link without tearing down the subscription.
    val nextKey = if (active && attached && visible && endpointUrl.isNotEmpty()) {
      target?.let { SubscriptionKey(endpointUrl, apiVersion, it, mode) }
    } else null
    if (nextKey == subscriptionKey) return

    // A Retry is this too: the old subscription goes, then a new one starts.
    token?.unsubscribe()
    token = null
    subscriptionKey = nextKey
    pictureFence = 0L
    val gen = ++subscriptionGen
    worker.post {
      workerConfig = null
      waitingForKey = true
      cancelPendingDrainOnWorker()
    }
    // Nothing on screen is from a subscription that has not decoded a frame yet.
    phase = MediaViewPhase.CONNECTING.value
    reason = null
    stale = true

    if (nextKey == null) {
      publishState()
      return
    }

    val hasVisual = showingVideo || (stillBitmap != null && stillBitmap?.isRecycled == false)
    if (!preserve || !hasVisual) {
      config = null
      clearPicture()
      worker.post { releaseCodec() }
    }
    publishState()

    // Callbacks run in order on the link thread. Async decode results carry this fence back to UI.
    var receivedPictureFence = 0L
    val callbacks = object : MediaSubscriptionCallbacks {
      override fun onState(state: MediaViewState) {
        if (state.phase == MediaViewPhase.PROTECTED) {
          receivedPictureFence += 1
          worker.post {
            if (destroyed || subscriptionGen != gen) return@post
            waitingForKey = true
            releaseCodec()
          }
        }
        val fence = receivedPictureFence
        post {
          if (destroyed || subscriptionGen != gen) return@post
          phase = state.phase.value
          reason = state.reason
          stale = state.stale
          if (state.phase == MediaViewPhase.PROTECTED) {
            pictureFence = fence
            clearPicture()
          }
          publishState()
        }
      }

      override fun onConfig(config: MediaConfigBody) {
        // Post CONFIG directly to worker so `waitingForKey = true` is ordered strictly BEFORE
        // the keyframe that immediately follows on the same worker FIFO queue.
        worker.post { handleConfigOnWorker(gen, config) }
        post {
          if (destroyed || subscriptionGen != gen) return@post
          this@PhoneMediaSurfaceView.config = config
          // A poster takes the page's shape until a frame brings its own CONFIG.
          if (!hasFrame) placeLayers()
        }
      }

      override fun onFrame(header: MediaFrameHeader, payload: ByteArray) {
        val fence = receivedPictureFence
        worker.post { handleFrameOnWorker(gen, fence, header, payload) }
      }

      override fun onPoster(header: MediaPosterHeader, payload: ByteArray) {
        val fence = receivedPictureFence
        worker.post { handlePosterOnWorker(gen, fence, header, payload) }
      }
    }

    token = NativeMediaLinkPool.subscribe(
      endpointUrl = endpointUrl,
      authHeader = authHeader,
      apiVersion = apiVersion,
      target = nextKey.target,
      mode = mode,
      viewLongSide = viewLongSide(),
      callbacks = callbacks,
    )
  }

  private fun clearPicture() {
    displayedConfig = null
    hasFrame = false
    showingVideo = false
    clearStillBitmap()
    val nextAlpha = if (surface == null) 0.01f else 0f
    textureView.alpha = nextAlpha
    laidOutAlpha = nextAlpha
    invalidate()
  }

  private fun handleConfigOnWorker(gen: Long, cfg: MediaConfigBody) {
    if (destroyed || subscriptionGen != gen) return
    val prev = workerConfig
    workerConfig = cfg
    // Only require a keyframe when codec/epoch/dimensions are absent or changed;
    // because CONFIG runs strictly before the next keyframe on `worker`, a fresh IDR
    // immediately satisfies `waitingForKey` without ever racing ahead.
    if (codec == null || prev == null || prev.epoch != cfg.epoch ||
      codecWidth != cfg.captureWidth.toInt() || codecHeight != cfg.captureHeight.toInt() ||
      cfg.codec != MediaCodecId.H264_ANNEX_B
    ) {
      waitingForKey = true
    }
  }

  private fun handlePosterOnWorker(gen: Long, fence: Long, header: MediaPosterHeader, payload: ByteArray) {
    if (destroyed || subscriptionGen != gen || hasFrame) return
    val bmp = BitmapFactory.decodeByteArray(payload, 0, payload.size) ?: return
    if (bmp.width != header.width || bmp.height != header.height) {
      bmp.recycle()
      return
    }
    post {
      if (destroyed || subscriptionGen != gen || pictureFence != fence || hasFrame) {
        bmp.recycle()
        return@post
      }
      clearStillBitmap()
      stillBitmap = bmp
      placeLayers()
      invalidate()
      publishState()
    }
  }

  /** Asks for a keyframe at most once a second while the decoder waits for one. */
  private fun requestKeyframeOnWorker() {
    val now = android.os.SystemClock.elapsedRealtime()
    if (now - lastKeyReqAtMs < 1_000L) return
    lastKeyReqAtMs = now
    token?.requestKeyframe()
  }

  private fun handleFrameOnWorker(gen: Long, fence: Long, header: MediaFrameHeader, payload: ByteArray) {
    if (destroyed || subscriptionGen != gen) return
    if (header.codec == MediaCodecId.JPEG) {
      handleJpegOnWorker(gen, fence, header, payload)
      return
    }

    val currentSurface = surface
    if (!visible || !attached || currentSurface == null || !currentSurface.isValid) {
      waitingForKey = true
      releaseFrame(gen, header)
      return
    }

    if (waitingForKey && !header.isKey) {
      releaseFrame(gen, header)
      requestKeyframeOnWorker()
      return
    }

    if (!decodeH264OnWorker(gen, fence, header, payload, currentSurface)) {
      releaseFrame(gen, header)
      waitingForKey = true
      releaseCodec()
      lastKeyReqAtMs = android.os.SystemClock.elapsedRealtime()
      token?.requestKeyframe()
      return
    }

    waitingForKey = false
  }

  private fun handleJpegOnWorker(gen: Long, fence: Long, header: MediaFrameHeader, payload: ByteArray) {
    workerPresentedGen = -1L
    val frameConfig = workerConfig?.takeIf { it.epoch == header.epoch }
    val bmp = BitmapFactory.decodeByteArray(payload, 0, payload.size)
    if (bmp == null || bmp.width != header.width || bmp.height != header.height) {
      bmp?.recycle()
      releaseFrame(gen, header)
      return
    }
    post {
      if (destroyed || subscriptionGen != gen || pictureFence != fence) {
        bmp.recycle()
        releaseFrame(gen, header)
        return@post
      }
      token?.decoded(header)
      val nextAlpha = if (surface == null) 0.01f else 0f
      if (laidOutAlpha != nextAlpha) {
        textureView.alpha = nextAlpha
        laidOutAlpha = nextAlpha
      }
      clearStillBitmap()
      stillBitmap = bmp
      showFrame(frameConfig, video = false)
      invalidate()
    }
  }

  /**
   * A frame delivered to this subscription that this view will not draw: its acknowledgement goes
   * on, so it never holds back other views of the same picture.
   */
  private fun releaseFrame(gen: Long, header: MediaFrameHeader) {
    if (!destroyed && gen == subscriptionGen) token?.released(header)
  }

  /** A decoded frame is on screen, on the `TextureView` or (JPEG) as the still bitmap. */
  private fun showFrame(frameConfig: MediaConfigBody?, video: Boolean) {
    if (
      video &&
      hasFrame &&
      showingVideo &&
      displayedConfig == frameConfig &&
      stillBitmap == null
    ) {
      return
    }
    hasFrame = true
    displayedConfig = frameConfig
    showingVideo = video
    if (video) clearStillBitmap()
    placeLayers()
    publishState()
  }

  private fun decodeH264OnWorker(
    gen: Long,
    fence: Long,
    header: MediaFrameHeader,
    payload: ByteArray,
    targetSurface: Surface,
  ): Boolean {
    return try {
      val decoder = ensureCodec(header.width, header.height, targetSurface) ?: return false
      val inputIndex = decoder.dequeueInputBuffer(10_000L)
      if (inputIndex < 0) return false
      val inputBuffer = decoder.getInputBuffer(inputIndex) ?: return false
      inputBuffer.clear()
      inputBuffer.put(payload)
      val flags = if (header.isKey) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
      val ptsUs = ++nextDecodePtsUs
      decoder.queueInputBuffer(inputIndex, 0, payload.size, ptsUs, flags)

      pendingOutputs += 1
      if (queuedFrames.size >= MAX_QUEUED_FRAME_META) {
        val oldest = queuedFrames.entries.iterator()
        if (oldest.hasNext()) {
          val dropped = oldest.next().value
          oldest.remove()
          releaseFrame(dropped.gen, dropped.header)
        }
      }
      queuedFrames[ptsUs] = QueuedFrameMeta(gen, fence, header, workerConfig?.takeIf { it.epoch == header.epoch })
      drainAttempts = 0

      drainCodecOutputsOnWorker(decoder, initialTimeoutUs = 4_000L)
      true
    } catch (_: Throwable) {
      false
    }
  }

  private fun drainCodecOutputsOnWorker(decoder: MediaCodec, initialTimeoutUs: Long) {
    val info = outputBufferInfo
    var timeout = initialTimeoutUs
    var rendered: QueuedFrameMeta? = null
    while (true) {
      val outIndex = decoder.dequeueOutputBuffer(info, timeout)
      if (outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
      timeout = 0L
      if (outIndex < 0) break
      val meta = queuedFrames.remove(info.presentationTimeUs)
      val shouldRender = visible && attached
      if (reportsPresentedFrames && shouldRender && meta?.config?.displayWindow == true) {
        if (presentingFrames.size >= MAX_QUEUED_FRAME_META) {
          val oldest = presentingFrames.keys.iterator()
          oldest.next()
          oldest.remove()
        }
        presentingFrames[info.presentationTimeUs] = meta
      }
      decoder.releaseOutputBuffer(outIndex, shouldRender)
      pendingOutputs = max(0, pendingOutputs - 1)
      if (shouldRender && meta != null) {
        // Return credit at decoder output. Window geometry waits for the Surface callback.
        if (meta.gen == subscriptionGen) token?.decoded(meta.header)
        rendered = meta
      } else if (meta != null) {
        releaseFrame(meta.gen, meta.header)
      }
    }

    val shown = rendered
    if (shown != null) {
      cancelPendingDrainOnWorker()
      if (!reportsPresentedFrames || shown.config?.displayWindow != true) presentVideo(shown)
    }
    if (pendingOutputs > 0 && !destroyed && codec === decoder && drainAttempts < MAX_DRAIN_ATTEMPTS) {
      schedulePendingDrainOnWorker()
    }
  }

  private fun presentVideo(frame: QueuedFrameMeta) {
    if (
      frame.gen == workerPresentedGen &&
      frame.fence == workerPresentedFence &&
      frame.config == workerPresentedConfig
    ) {
      return
    }
    workerPresentedGen = frame.gen
    workerPresentedFence = frame.fence
    workerPresentedConfig = frame.config
    post {
      if (destroyed || subscriptionGen != frame.gen || pictureFence != frame.fence) return@post
      showFrame(frame.config, video = true)
    }
  }

  private fun schedulePendingDrainOnWorker() {
    if (drainRunnable != null) return
    drainAttempts += 1
    val runnable = Runnable {
      drainRunnable = null
      val decoder = codec ?: return@Runnable
      if (destroyed || pendingOutputs <= 0) return@Runnable
      runCatching { drainCodecOutputsOnWorker(decoder, initialTimeoutUs = 0L) }
    }
    drainRunnable = runnable
    worker.postDelayed(runnable, DRAIN_RETRY_DELAY_MS)
  }

  private fun cancelPendingDrainOnWorker() {
    drainRunnable?.let { worker.removeCallbacks(it) }
    drainRunnable = null
    drainAttempts = 0
  }

  private fun ensureCodec(width: Int, height: Int, targetSurface: Surface): MediaCodec? {
    if (codec != null && codecWidth == width && codecHeight == height) return codec
    releaseCodec()
    val maxW = max(width, 1920)
    val maxH = max(height, 1080)
    val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height)
    format.setInteger(MediaFormat.KEY_MAX_WIDTH, maxW)
    format.setInteger(MediaFormat.KEY_MAX_HEIGHT, maxH)
    format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, max(2 * 1024 * 1024, maxW * maxH))
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
    }
    val name = decoders.findDecoderForFormat(format)
    val next = if (name != null) MediaCodec.createByCodecName(name) else MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
    try {
      next.configure(format, targetSurface, null, 0)
      if (reportsPresentedFrames) {
        next.setOnFrameRenderedListener({ decoder, ptsUs, _ ->
          if (codec === decoder) {
            val frame = presentingFrames[ptsUs]
            presentingFrames.keys.removeAll { it <= ptsUs }
            if (frame != null) presentVideo(frame)
          }
        }, worker)
      }
      next.start()
    } catch (error: Exception) {
      runCatching { next.release() }
      throw error
    }
    codec = next
    codecWidth = width
    codecHeight = height
    return next
  }

  private fun releaseCodec() {
    cancelPendingDrainOnWorker()
    workerPresentedGen = -1L
    workerPresentedFence = -1L
    workerPresentedConfig = null
    pendingOutputs = 0
    // Frames still inside the decoder never reach its output.
    for (meta in queuedFrames.values) releaseFrame(meta.gen, meta.header)
    queuedFrames.clear()
    presentingFrames.clear()
    val current = codec ?: return
    codec = null
    codecWidth = 0
    codecHeight = 0
    runCatching { current.stop() }
    runCatching { current.release() }
  }

  private fun clearStillBitmap() {
    val prev = stillBitmap
    stillBitmap = null
    if (prev != null && !prev.isRecycled) prev.recycle()
  }

  private fun placeLayers() {
    val viewW = width.toDouble()
    val viewH = height.toDouble()
    if (viewW <= 0.0 || viewH <= 0.0) {
      stillRect.setEmpty()
      return
    }
    val activeConfig = displayedConfig ?: config
    val bmp = stillBitmap?.takeIf { !it.isRecycled }
    val density = resources.displayMetrics.density.toDouble()
    val crop = activeConfig?.crop
    val regionPxW: Double
    val regionPxH: Double
    val allowUpscale: Boolean
    if (crop != null &&
      (crop.width != activeConfig.viewportWidth || crop.height != activeConfig.viewportHeight)
    ) {
      regionPxW = crop.width * density
      regionPxH = crop.height * density
      allowUpscale = false
    } else if (activeConfig != null && activeConfig.displayWindow != true &&
      activeConfig.viewportWidth.isFinite() && activeConfig.viewportWidth > 0 &&
      activeConfig.viewportHeight.isFinite() && activeConfig.viewportHeight > 0
    ) {
      regionPxW = activeConfig.viewportWidth * density
      regionPxH = activeConfig.viewportHeight * density
      allowUpscale = upscale
    } else {
      regionPxW = activeConfig?.captureWidth?.toDouble() ?: bmp?.width?.toDouble() ?: viewW
      regionPxH = activeConfig?.captureHeight?.toDouble() ?: bmp?.height?.toDouble() ?: viewH
      allowUpscale = upscale
    }
    val scale = min(if (allowUpscale) Double.POSITIVE_INFINITY else 1.0, min(viewW / regionPxW, viewH / regionPxH))
    val fittedW = (regionPxW * scale).toFloat()
    val fittedH = (regionPxH * scale).toFloat()
    val left = ((viewW - fittedW) / 2.0).toFloat()
    val top = ((viewH - fittedH) / 2.0).toFloat()
    stillRect.set(left, top, left + fittedW, top + fittedH)
    stillRadiusPx = if (left >= density && top >= density) (cornerRadiusDp * density).toFloat() else 0f

    val leftInt = left.toInt()
    val topInt = top.toInt()
    val rightInt = ceil((left + fittedW).toDouble()).toInt().coerceAtLeast(leftInt + 1)
    val bottomInt = ceil((top + fittedH).toDouble()).toInt().coerceAtLeast(topInt + 1)
    val boundsChanged =
      textureView.left != leftInt ||
        textureView.top != topInt ||
        textureView.right != rightInt ||
        textureView.bottom != bottomInt
    val radiusChanged = stillRadiusPx != laidOutRadiusPx

    // Always keep TextureView VISIBLE and laid out with non-zero bounds so Android creates
    // its SurfaceTexture before the first H.264 keyframe arrives.
    if (textureView.visibility != View.VISIBLE) textureView.visibility = View.VISIBLE
    if (boundsChanged) {
      textureView.layout(leftInt, topInt, rightInt, bottomInt)
    }
    if (radiusChanged || boundsChanged) {
      val nextClip = stillRadiusPx > 0f
      if (textureView.clipToOutline != nextClip) textureView.clipToOutline = nextClip
      textureView.invalidateOutline()
      laidOutRadiusPx = stillRadiusPx
    }
    val nextAlpha = if (showingVideo) 1f else if (surface == null) 0.01f else 0f
    val alphaChanged = nextAlpha != laidOutAlpha
    if (alphaChanged) {
      textureView.alpha = nextAlpha
      laidOutAlpha = nextAlpha
    }
    // `onDraw` only paints `stillBitmap` when not showing video; avoid per-frame invalidation.
    if (!showingVideo || alphaChanged) {
      invalidate()
    }
  }

  /**
   * Reports what the browser view rules read (`media-picture.ts`), the same keys as iOS: the
   * subscription's phase and reason, whether no frame of it is decoded yet, whether a poster or
   * frame is on screen, and the geometry of the decoded frame on screen.
   */
  private fun publishState() {
    val payload = HashMap<String, Any>()
    payload["phase"] = phase
    payload["stale"] = stale
    payload["hasPicture"] = showingVideo || stillBitmap?.isRecycled == false
    reason?.let { payload["reason"] = it }
    if (!hasFrame) stillBitmap?.let {
      payload["posterWidth"] = it.width
      payload["posterHeight"] = it.height
    }
    val cfg = displayedConfig
    if (hasFrame && cfg != null) {
      if (cfg.displayWindow == true) payload["displayWindow"] = true
      payload["geometryRevision"] = cfg.geometryRevision
      payload["viewportWidth"] = cfg.viewportWidth
      payload["viewportHeight"] = cfg.viewportHeight
      payload["captureWidth"] = cfg.captureWidth
      payload["captureHeight"] = cfg.captureHeight
      cfg.crop?.let { crop ->
        payload["cropWidth"] = crop.width
        payload["cropHeight"] = crop.height
      }
      cfg.captureRevision?.let { payload["captureRevision"] = it }
    }
    if (payload == published) return
    published = payload
    onMediaState(payload)
  }

  override fun onSurfaceTextureAvailable(st: SurfaceTexture, width: Int, height: Int) {
    val prev = surface
    surface = Surface(st)
    if (prev != null) {
      worker.post {
        releaseCodec()
        runCatching { prev.release() }
      }
    }
    worker.post { waitingForKey = true }
    token?.requestKeyframe()
    placeLayers()
  }

  override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) = Unit

  override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
    val oldSurface = surface.also { surface = null }
    worker.post {
      waitingForKey = true
      releaseCodec()
      oldSurface?.let { runCatching { it.release() } }
      runCatching { st.release() }
    }
    return false
  }

  override fun onSurfaceTextureUpdated(st: SurfaceTexture) = Unit

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    visible = visibility == View.VISIBLE
    if (!visible) {
      worker.post {
        waitingForKey = true
        workerConfig = null
      }
    }
    // A hidden view unsubscribes; shown again, it subscribes afresh.
    syncSubscription()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached = true
    syncSubscription()
  }

  override fun onDetachedFromWindow() {
    attached = false
    subscriptionGen += 1
    token?.unsubscribe()
    token = null
    subscriptionKey = null
    super.onDetachedFromWindow()
  }

  fun destroy() {
    if (destroyed) return
    destroyed = true
    attached = false
    subscriptionGen += 1
    token?.unsubscribe()
    token = null
    clearStillBitmap()
    val oldSurface = surface.also { surface = null }
    worker.post {
      releaseCodec()
      oldSurface?.let { runCatching { it.release() } }
      decodeThread.quitSafely()
    }
  }

  private companion object {
    const val DRAIN_RETRY_DELAY_MS = 8L
    const val MAX_DRAIN_ATTEMPTS = 30
    const val MAX_QUEUED_FRAME_META = 128
    val decoders by lazy { MediaCodecList(MediaCodecList.REGULAR_CODECS) }
  }
}

internal fun zoomedViewLongSide(pixels: Int, zoomScale: Double): Int {
  val zoom = if (zoomScale.isFinite()) max(1.0, zoomScale) else 1.0
  return ceil(min(4096.0, pixels * zoom)).toInt()
}
