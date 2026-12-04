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
 * Unified native `/v1/media` surface for Android: connects directly to `/v1/media`
 * over OkHttp WebSocket, decodes hardware H.264 into a `TextureView` via `MediaCodec`
 * (and JPEG / `POSTER` stills via `BitmapFactory` on a background thread), suppresses
 * catch-up frames below `REPLAY_THROUGH`, drains delayed hardware outputs for still
 * pages, and emits ONLY lightweight state/config events to React Native — zero frame
 * bytes cross the JS bridge.
 */
class PhoneMediaSurfaceView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext), TextureView.SurfaceTextureListener {
  val onMediaState by EventDispatcher()

  private val textureView = TextureView(context).apply {
    isOpaque = false
    visibility = View.VISIBLE
    alpha = 0.01f
    surfaceTextureListener = this@PhoneMediaSurfaceView
  }
  private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
  private val clipPath = Path()
  private val decodeThread = HandlerThread("opensteer-media-surface").apply { start() }
  private val worker = Handler(decodeThread.looper)

  private var endpointUrl: String = ""
  private var authHeader: String = ""
  private var apiVersion: String = ""
  private var sessionId: String = ""
  private var surfaceId: String = ""
  private var mode: String = "control"
  private var active: Boolean = false
  private var preserve: Boolean = false
  private var upscale: Boolean = true
  private var cornerRadiusDp: Double = 0.0

  private var subscriptionKey: String = ""
  @Volatile private var subscriptionGen: Long = 0L
  @Volatile private var token: MediaSubscriptionToken? = null
  private var status: String = "connecting"
  private var reason: String? = null
  private var config: MediaConfigBody? = null
  private var displayedConfig: MediaConfigBody? = null
  private var displayedEpoch: Long? = null
  private var displayedGeometryRevision: Int? = null
  @Volatile private var hasLiveFrame: Boolean = false
  private var stale: Boolean = false
  private var showingVideo: Boolean = false
  private var stillBitmap: Bitmap? = null
  private var stillRect = RectF()
  private var stillRadiusPx = 0f

  private data class QueuedFrameMeta(
    val gen: Long,
    val epoch: Long,
    val suppress: Boolean,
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
  private var replayThrough: MediaReplayThroughBody? = null
  private var pendingOutputs: Int = 0
  private var lastQueuedEpoch: Long = 0L
  private var lastQueuedGen: Long = 0L
  private var lastQueuedConfig: MediaConfigBody? = null
  private val queuedFrames = LinkedHashMap<Long, QueuedFrameMeta>()
  private var nextDecodePtsUs: Long = 0L
  private var drainAttempts: Int = 0
  private var drainRunnable: Runnable? = null

  @Volatile private var jpegGeneration: Long = 0L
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
  fun setSessionId(value: String) { sessionId = value; syncSubscription() }
  fun setSurfaceId(value: String) { surfaceId = value; syncSubscription() }
  fun setMode(value: String) { mode = value; syncSubscription() }
  fun setActive(value: Boolean) { active = value; syncSubscription() }
  fun setPreserve(value: Boolean) { preserve = value }
  fun setUpscale(value: Boolean) { upscale = value; placeLayers() }
  fun setCornerRadius(value: Double) { cornerRadiusDp = value; placeLayers() }

  private fun currentMaxLongSide(): Int {
    val side = max(width, height)
    return if (side > 0) max(256, min(4096, side)) else 1280
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    placeLayers()
    val side = currentMaxLongSide()
    if (side > 0) token?.setMaxLongSide(side)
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
    val want = active && attached && endpointUrl.isNotEmpty() && sessionId.isNotEmpty() && surfaceId.isNotEmpty()
    // Auth header rotates in-place on the pooled link without tearing down the subscription.
    val nextKey = if (want) "$endpointUrl|$apiVersion|$sessionId|$surfaceId|$mode" else ""
    if (nextKey == subscriptionKey) return

    token?.unsubscribe()
    token = null
    subscriptionKey = nextKey
    val gen = ++subscriptionGen
    jpegGeneration += 1
    worker.post {
      workerConfig = null
      lastQueuedConfig = null
      waitingForKey = true
      replayThrough = null
      cancelPendingDrainOnWorker()
    }

    if (!want) {
      if (hasLiveFrame) {
        stale = true
        publishState()
      }
      return
    }

    status = "connecting"
    reason = null
    val hasVisual = showingVideo || (stillBitmap != null && stillBitmap?.isRecycled == false)
    if (preserve && hasVisual) {
      stale = hasLiveFrame
    } else {
      config = null
      displayedConfig = null
      displayedEpoch = null
      displayedGeometryRevision = null
      hasLiveFrame = false
      stale = false
      showingVideo = false
      clearStillBitmap()
      textureView.alpha = if (surface == null) 0.01f else 0f
      worker.post { releaseCodec() }
    }
    publishState()

    val callbacks = object : MediaSubscriptionCallbacks {
      override fun onStatus(status: String, reason: String?) {
        // Post status decoder state straight to worker in FIFO order before following frames,
        // and emit UI state update on main thread.
        worker.post { handleStatusOnWorker(gen, status) }
        post {
          if (destroyed || subscriptionGen != gen) return@post
          handleStatusOnUi(status, reason)
        }
      }

      override fun onCaughtUp(epoch: Long) {
        worker.post {
          if (destroyed || subscriptionGen != gen) return@post
          val isJpeg = workerConfig?.codec == MediaCodecId.JPEG
          val currentSurface = surface
          val workerReady = visible && attached && workerConfig?.epoch == epoch && (
            isJpeg || (!waitingForKey && codec != null && currentSurface != null && currentSurface.isValid)
          )
          if (!workerReady) return@post
          post {
            if (destroyed || subscriptionGen != gen) return@post
            val pictureReady = if (showingVideo) true else (stillBitmap != null && stillBitmap?.isRecycled == false)
            if (status == "live" && hasLiveFrame && stale && pictureReady && displayedEpoch == epoch) {
              stale = false
              publishState()
            }
          }
        }
      }

      override fun onConfig(config: MediaConfigBody) {
        // Post CONFIG directly to worker so `waitingForKey = true` is ordered strictly BEFORE
        // the keyframe that immediately follows on the same worker FIFO queue.
        worker.post { handleConfigOnWorker(gen, config) }
        post {
          if (destroyed || subscriptionGen != gen) return@post
          handleConfigOnUi(config)
        }
      }

      override fun onReplayThrough(replay: MediaReplayThroughBody) {
        worker.post {
          if (destroyed || subscriptionGen != gen) return@post
          replayThrough = replay
        }
      }

      override fun onFrame(header: MediaFrameHeader, payload: ByteArray) {
        worker.post { handleFrameOnWorker(gen, header, payload) }
      }

      override fun onPoster(header: MediaPosterHeader, payload: ByteArray) {
        worker.post { handlePosterOnWorker(gen, header, payload) }
      }

      override fun onStreamReset() {
        worker.post {
          if (destroyed || subscriptionGen != gen) return@post
          workerConfig = null
          lastQueuedConfig = null
          waitingForKey = true
          replayThrough = null
          releaseCodec()
        }
      }
    }

    token = NativeMediaLinkPool.subscribe(
      endpointUrl = endpointUrl,
      authHeader = authHeader,
      apiVersion = apiVersion,
      sessionId = sessionId,
      surfaceId = surfaceId,
      mode = mode,
      maxLongSide = currentMaxLongSide(),
      callbacks = callbacks,
    )
  }

  private fun handleStatusOnWorker(gen: Long, nextStatus: String) {
    if (destroyed || subscriptionGen != gen) return
    if (nextStatus == "connecting" || nextStatus == "starting" || nextStatus == "auth-expired") {
      replayThrough = null
      // Preserve configured MediaCodec (and intact JPEG still) across transient reconnects
      // & token rotation so delta resume from the Host GOP ring succeeds without a keyframe round-trip.
      val isJpeg = workerConfig?.codec == MediaCodecId.JPEG
      if (!isJpeg && codec == null) waitingForKey = true
    } else if (nextStatus == "asleep" || nextStatus == "paused" ||
      nextStatus == "unavailable" || nextStatus == "update-required"
    ) {
      replayThrough = null
      waitingForKey = true
      token?.clearHave()
    }
  }

  private fun handleStatusOnUi(nextStatus: String, nextReason: String?) {
    if (destroyed) return
    status = nextStatus
    reason = nextReason
    if (nextStatus == "connecting" || nextStatus == "starting" || nextStatus == "auth-expired" ||
      nextStatus == "asleep" || nextStatus == "paused" || nextStatus == "unavailable" ||
      nextStatus == "update-required"
    ) {
      stale = hasLiveFrame
    }
    publishState()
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

  private fun handleConfigOnUi(cfg: MediaConfigBody) {
    if (destroyed) return
    config = cfg
    if (!hasLiveFrame) publishState()
  }

  private fun handlePosterOnWorker(gen: Long, header: MediaPosterHeader, payload: ByteArray) {
    if (destroyed || subscriptionGen != gen || hasLiveFrame) return
    val jpegGen = jpegGeneration
    val bmp = BitmapFactory.decodeByteArray(payload, 0, payload.size) ?: return
    if (bmp.width != header.width || bmp.height != header.height) {
      bmp.recycle()
      return
    }
    post {
      if (destroyed || subscriptionGen != gen || hasLiveFrame || jpegGeneration != jpegGen) {
        bmp.recycle()
        return@post
      }
      clearStillBitmap()
      stillBitmap = bmp
      placeLayers()
      invalidate()
    }
  }

  private fun handleFrameOnWorker(gen: Long, header: MediaFrameHeader, payload: ByteArray) {
    if (destroyed || subscriptionGen != gen) return
    if (header.codec == MediaCodecId.JPEG) {
      handleJpegOnWorker(gen, header, payload)
      return
    }

    val currentSurface = surface
    if (!visible || !attached || currentSurface == null || !currentSurface.isValid) {
      token?.sendAck(header.epoch, header.sequence)
      waitingForKey = true
      return
    }

    if (waitingForKey && !header.isKey) {
      token?.sendAck(header.epoch, header.sequence)
      val now = android.os.SystemClock.elapsedRealtime()
      if (now - lastKeyReqAtMs >= 1_000L) {
        lastKeyReqAtMs = now
        token?.requestKeyframe(header.epoch)
      }
      return
    }

    var suppressDisplay = false
    val replay = replayThrough
    if (replay != null) {
      if (header.epoch == replay.epoch && header.sequence < replay.sequence) {
        suppressDisplay = true
      } else if (header.epoch > replay.epoch || header.sequence >= replay.sequence) {
        replayThrough = null
      }
    }

    val ok = decodeH264OnWorker(gen, header, payload, currentSurface, suppressDisplay)
    token?.sendAck(header.epoch, header.sequence)
    if (!ok) {
      replayThrough = null
      waitingForKey = true
      token?.clearHave()
      releaseCodec()
      lastKeyReqAtMs = android.os.SystemClock.elapsedRealtime()
      token?.requestKeyframe(header.epoch)
      return
    }

    waitingForKey = false
  }

  private fun handleJpegOnWorker(gen: Long, header: MediaFrameHeader, payload: ByteArray) {
    val jpegGen = ++jpegGeneration
    val frameConfig = workerConfig
    val bmp = BitmapFactory.decodeByteArray(payload, 0, payload.size)
    token?.sendAck(header.epoch, header.sequence)
    if (bmp == null) return
    if (bmp.width != header.width || bmp.height != header.height) {
      bmp.recycle()
      return
    }
    post {
      if (destroyed || subscriptionGen != gen || jpegGeneration != jpegGen) {
        bmp.recycle()
        return@post
      }
      val nextConfig = frameConfig ?: displayedConfig ?: config
      val nextGeom = nextConfig?.geometryRevision ?: displayedGeometryRevision ?: 0
      val changed = !hasLiveFrame || stale || displayedConfig != nextConfig ||
        displayedEpoch != header.epoch || displayedGeometryRevision != nextGeom
      hasLiveFrame = true
      stale = false
      displayedConfig = nextConfig
      displayedEpoch = header.epoch
      displayedGeometryRevision = nextGeom
      showingVideo = false
      textureView.alpha = if (surface == null) 0.01f else 0f
      clearStillBitmap()
      stillBitmap = bmp
      placeLayers()
      invalidate()
      if (changed) publishState()
    }
  }

  private fun decodeH264OnWorker(
    gen: Long,
    header: MediaFrameHeader,
    payload: ByteArray,
    targetSurface: Surface,
    suppressDisplay: Boolean,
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
      lastQueuedEpoch = header.epoch
      lastQueuedGen = gen
      lastQueuedConfig = workerConfig
      if (queuedFrames.size >= MAX_QUEUED_FRAME_META) {
        val oldest = queuedFrames.keys.iterator()
        if (oldest.hasNext()) {
          oldest.next()
          oldest.remove()
        }
      }
      queuedFrames[ptsUs] = QueuedFrameMeta(
        gen = gen,
        epoch = header.epoch,
        suppress = suppressDisplay,
        config = workerConfig,
      )
      drainAttempts = 0

      drainCodecOutputsOnWorker(decoder, initialTimeoutUs = 4_000L)
      true
    } catch (_: Throwable) {
      false
    }
  }

  private fun drainCodecOutputsOnWorker(decoder: MediaCodec, initialTimeoutUs: Long) {
    val info = MediaCodec.BufferInfo()
    var timeout = initialTimeoutUs
    var renderedAny = false
    var renderedMeta: QueuedFrameMeta? = null
    while (true) {
      val outIndex = decoder.dequeueOutputBuffer(info, timeout)
      timeout = 0L
      if (outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
      if (outIndex < 0) break
      val meta = queuedFrames.remove(info.presentationTimeUs)
      val suppressed = meta?.suppress == true
      val shouldRender = !suppressed && visible && attached
      decoder.releaseOutputBuffer(outIndex, shouldRender)
      pendingOutputs = max(0, pendingOutputs - 1)
      if (shouldRender) {
        renderedAny = true
        if (meta != null) renderedMeta = meta
      }
    }

    if (renderedAny) {
      cancelPendingDrainOnWorker()
      val gen = renderedMeta?.gen ?: lastQueuedGen
      val epoch = renderedMeta?.epoch ?: lastQueuedEpoch
      val frameConfig = renderedMeta?.config ?: lastQueuedConfig
      post {
        if (destroyed || subscriptionGen != gen) return@post
        val nextConfig = frameConfig ?: displayedConfig ?: config
        val nextGeom = nextConfig?.geometryRevision ?: displayedGeometryRevision ?: 0
        val changed = !hasLiveFrame || stale || displayedConfig != nextConfig ||
          displayedEpoch != epoch || displayedGeometryRevision != nextGeom
        hasLiveFrame = true
        stale = false
        displayedConfig = nextConfig
        displayedEpoch = epoch
        displayedGeometryRevision = nextGeom
        showingVideo = true
        clearStillBitmap()
        placeLayers()
        if (changed) publishState()
      }
    } else if (pendingOutputs > 0 && !destroyed && codec === decoder && drainAttempts < MAX_DRAIN_ATTEMPTS) {
      schedulePendingDrainOnWorker()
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
    next.configure(format, targetSurface, null, 0)
    next.start()
    codec = next
    codecWidth = width
    codecHeight = height
    return next
  }

  private fun releaseCodec() {
    cancelPendingDrainOnWorker()
    pendingOutputs = 0
    queuedFrames.clear()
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
    val density = resources.displayMetrics.density.toDouble().coerceAtLeast(1.0)
    val crop = activeConfig?.crop
    val regionPxW: Double
    val regionPxH: Double
    val allowUpscale: Boolean
    if (crop != null) {
      regionPxW = crop.width * density
      regionPxH = crop.height * density
      allowUpscale = false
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
    stillRadiusPx = if (left >= 1f && top >= 1f) (cornerRadiusDp * density).toFloat() else 0f

    // Always keep TextureView VISIBLE and laid out with non-zero bounds so Android creates
    // its SurfaceTexture before the first H.264 keyframe arrives.
    textureView.visibility = View.VISIBLE
    textureView.layout(
      left.toInt(),
      top.toInt(),
      ceil((left + fittedW).toDouble()).toInt().coerceAtLeast(left.toInt() + 1),
      ceil((top + fittedH).toDouble()).toInt().coerceAtLeast(top.toInt() + 1),
    )
    textureView.clipToOutline = stillRadiusPx > 0f
    textureView.outlineProvider = object : ViewOutlineProvider() {
      override fun getOutline(view: View, outline: Outline) {
        outline.setRoundRect(0, 0, view.width, view.height, stillRadiusPx)
      }
    }
    textureView.alpha = if (showingVideo) 1f else if (surface == null) 0.01f else 0f
    invalidate()
  }

  private fun publishState() {
    val payload = HashMap<String, Any>()
    payload["status"] = status
    payload["hasLiveFrame"] = hasLiveFrame
    payload["stale"] = stale
    reason?.let { payload["reason"] = it }
    displayedEpoch?.let { payload["epoch"] = it.toDouble() }
    displayedGeometryRevision?.let { payload["geometryRevision"] = it }
    val activeConfig = displayedConfig ?: config
    activeConfig?.let { cfg ->
      payload["codec"] = cfg.codec
      payload["viewportWidth"] = cfg.viewportWidth
      payload["viewportHeight"] = cfg.viewportHeight
      payload["captureWidth"] = cfg.captureWidth
      payload["captureHeight"] = cfg.captureHeight
      cfg.crop?.let { crop ->
        payload["cropWidth"] = crop.width
        payload["cropHeight"] = crop.height
      }
      payload["configEpoch"] = cfg.epoch.toDouble()
      cfg.captureRevision?.let { payload["captureRevision"] = it }
    }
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
    token?.requestKeyframe(config?.epoch ?: 0L)
    placeLayers()
  }

  override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) = Unit

  override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
    val oldSurface = surface.also { surface = null }
    token?.clearHave()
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
      token?.clearHave()
      worker.post {
        waitingForKey = true
        workerConfig = null
      }
      if (hasLiveFrame && !stale) {
        stale = true
        publishState()
      }
    } else if (active && attached) {
      token?.clearHave()
      token?.requestKeyframe(config?.epoch ?: 0L)
    }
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
    subscriptionKey = ""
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
