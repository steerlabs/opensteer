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
import android.os.Process
import android.os.SystemClock
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.view.ViewOutlineProvider
import android.view.WindowManager
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

/**
 * Unified native `/v1/media` surface for Android: subscribes non-blockingly through the shared
 * `NativeMediaLinkPool`, decodes hardware H.264 into a `TextureView` via async `MediaCodec.Callback`
 * with strict four-generation fencing and zero-copy `MediaByteSlice` writes, bounds JPEG/poster
 * decodes to one active + one newest pending entry per surface, and emits ONLY lightweight state
 * events to React Native — zero frame bytes cross the JS bridge.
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
  private val mainHandler = Handler(Looper.getMainLooper())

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

  private sealed class PictureJob {
    abstract val subscriptionGen: Long
    abstract val pictureGen: Long

    data class Poster(
      override val subscriptionGen: Long,
      override val pictureGen: Long,
      val header: MediaPosterHeader,
      val payload: MediaByteSlice,
    ) : PictureJob()

    data class JpegFrame(
      override val subscriptionGen: Long,
      override val pictureGen: Long,
      val header: MediaFrameHeader,
      val payload: MediaByteSlice,
      val config: MediaConfigBody?,
      val token: MediaSubscriptionToken?,
    ) : PictureJob()
  }

  private var subscriptionKey: SubscriptionKey? = null
  @Volatile private var subscriptionGen: Long = 0L
  private val activePictureGen = AtomicLong(0L)
  private var mainPictureGen = 0L
  private val activeSurfaceGen = AtomicLong(0L)
  // Owned exclusively by the main thread; worker & picture jobs hold per-generation tokens via `onAttached`.
  private var token: MediaSubscriptionToken? = null

  /** What the media link last said about this view's subscription. */
  private var phase: String = MediaViewPhase.CONNECTING.value
  private var reason: String? = null
  private var stale: Boolean = true
  private var config: MediaConfigBody? = null
  /** The CONFIG of the decoded frame on screen, which input maps onto. */
  private var displayedConfig: MediaConfigBody? = null
  /** A decoded frame is on screen, from this subscription or (kept by `preserve`) an earlier one. */
  @Volatile private var hasFrame: Boolean = false
  @Volatile private var showingVideo: Boolean = false
  /** A JPEG frame or the poster. */
  private var stillBitmap: Bitmap? = null
  private var stillRect = RectF()
  private var stillRadiusPx = 0f
  private var laidOutRadiusPx = -1f
  private var laidOutAlpha = -1f
  private var published: Map<String, Any>? = null

  // Bounded latest-frame JPEG/poster decode gate (one active + one newest pending per surface).
  private val pictureGateLock = Any()
  private val pictureDecodeGate = LatestPictureDecodeGate<PictureJob>()

  // Worker-owned decoder state (except volatile cross-thread surface/lifecycle flags).
  @Volatile private var surface: Surface? = null
  private var workerGen: Long = 0L
  private var workerToken: MediaSubscriptionToken? = null
  private var workerConfig: MediaConfigBody? = null
  private var codec: MediaCodec? = null
  private var activeDecoderGen: Long = 0L
  private var codecSurfaceGen: Long = -1L
  private var codecWidth: Int = 0
  private var codecHeight: Int = 0
  private var codecMaxWidth: Int = 0
  private var codecMaxHeight: Int = 0
  private var codecAdaptive: Boolean = false
  private var waitingForKey: Boolean = true
  private val h264Queue = AsyncH264Queue<MediaByteSlice>(MAX_PENDING_H264_SAMPLES)
  private val inFlightFrames = LinkedHashMap<Long, FencedFrameMeta>()
  // Android 14 guarantees a callback for each rendered frame, including a lone keyframe.
  private val reportsPresentedFrames = Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
  private val presentingFrames = LinkedHashMap<Long, FencedFrameMeta>()
  private var nextDecodePtsUs: Long = 0L
  private var awaitingOutputMinPtsUs: Long = 0L
  private var stallWatchdogRunnable: Runnable? = null
  private val keyReqThrottle = KeyframeRequestThrottle(1_000L)
  private var keyReqRetryRunnable: Runnable? = null
  private var surfaceKeyframeExpiryRunnable: Runnable? = null
  private var surfaceKeyframeHadGap: Boolean = false
  private var workerPresentedSubGen: Long = -1L
  private var workerPresentedPicGen: Long = -1L
  private var workerPresentedSurfGen: Long = -1L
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
  fun setPreserve(value: Boolean) {
    preserve = value
    if (!value && subscriptionKey == null && stillBitmap != null) {
      clearPicture()
      publishState()
    }
  }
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
    val gen = ++subscriptionGen
    val initialPictureGen = activePictureGen.incrementAndGet()
    // A protected event can fence the picture on the link thread while its UI
    // callback is still queued. Changing subscriptions cancels that callback.
    if (initialPictureGen != mainPictureGen + 1L) clearPicture()
    mainPictureGen = initialPictureGen
    dropPendingPictureDecodes(postersOnly = false)
    worker.post {
      workerGen = gen
      workerToken = null
      workerConfig = null
      waitingForKey = true
      cancelKeyframeRetryOnWorker()
      keyReqThrottle.resetForNewGeneration()
      clearSurfaceKeyframeOnWorker()
    }
    // Nothing on screen is from a subscription that has not decoded a frame yet.
    phase = MediaViewPhase.CONNECTING.value
    reason = null
    stale = true

    if (nextKey == null) {
      val flags = (rootView.layoutParams as? WindowManager.LayoutParams)?.flags
      pauseMediaPicture(
        preserve = preserve && flags != null && (flags and WindowManager.LayoutParams.FLAG_SECURE) == 0,
        showingVideo = showingVideo,
        copyVideo = ::copyVideoForPause,
        showStill = { bitmap ->
          stillBitmap = bitmap
          showingVideo = false
          placeLayers()
        },
        clearPicture = ::clearPicture,
        // FIFO: release before any CONFIG or initial IDR from a quick resume.
        queueRelease = { worker.post { releaseCodec() } },
      )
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

    // Callbacks run serially on the link thread. CAS advances pictureGen only while this
    // subscription is still current, preventing stale callbacks from perturbing a newer one.
    var currentPictureGen = initialPictureGen
    val callbacks = object : MediaSubscriptionCallbacks {
      override fun onAttached(token: MediaSubscriptionToken) {
        worker.post {
          if (destroyed || workerGen != gen) return@post
          workerToken = token
        }
      }

      override fun onState(state: MediaViewState) {
        if (state.phase == MediaViewPhase.PROTECTED) {
          val nextPicGen = currentPictureGen + 1L
          if (subscriptionGen == gen && activePictureGen.compareAndSet(currentPictureGen, nextPicGen)) {
            currentPictureGen = nextPicGen
            dropPendingPictureDecodes(postersOnly = false)
            worker.post {
              if (destroyed || workerGen != gen || subscriptionGen != gen) return@post
              waitingForKey = true
              cancelKeyframeRetryOnWorker()
              keyReqThrottle.resetForNewGeneration()
              clearSurfaceKeyframeOnWorker()
              releaseCodec()
            }
          }
        }
        mainHandler.post {
          if (destroyed || subscriptionGen != gen) return@post
          phase = state.phase.value
          reason = state.reason
          stale = state.stale
          if (state.phase == MediaViewPhase.PROTECTED) {
            mainPictureGen = activePictureGen.get()
            clearPicture()
          }
          publishState()
        }
      }

      override fun onConfig(config: MediaConfigBody) {
        // Post CONFIG directly to worker so `waitingForKey = true` is ordered strictly BEFORE
        // the keyframe that immediately follows on the same worker FIFO queue.
        worker.post { handleConfigOnWorker(gen, config) }
        mainHandler.post {
          if (destroyed || subscriptionGen != gen) return@post
          this@PhoneMediaSurfaceView.config = config
          // A poster takes the page's shape until a frame brings its own CONFIG.
          if (!hasFrame) placeLayers()
        }
      }

      override fun onFrame(header: MediaFrameHeader, payload: MediaByteSlice) {
        val picGen = currentPictureGen
        worker.post { handleFrameOnWorker(gen, picGen, header, payload) }
      }

      override fun onPoster(header: MediaPosterHeader, payload: MediaByteSlice) {
        val picGen = currentPictureGen
        worker.post {
          if (destroyed || workerGen != gen || subscriptionGen != gen || activePictureGen.get() != picGen || hasFrame || showingVideo) {
            return@post
          }
          submitPictureJob(PictureJob.Poster(gen, picGen, header, payload))
        }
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

  private fun copyVideoForPause(): Bitmap? {
    if (!textureView.isAvailable || surface?.isValid != true) return null
    // Read back once, in memory only. Never enlarge a small stream to the size of
    // a zoomed view or copy a high-resolution decoder buffer for a small view.
    val w = min(textureView.width, displayedConfig?.captureWidth?.toInt() ?: textureView.width)
    val h = min(textureView.height, displayedConfig?.captureHeight?.toInt() ?: textureView.height)
    if (w <= 0 || h <= 0) return null
    return try {
      textureView.getBitmap(w, h)
    } catch (_: IllegalStateException) {
      null // The surface has already gone away.
    } catch (_: OutOfMemoryError) {
      null // Let the caller reveal the existing cached still.
    }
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
    if (destroyed || workerGen != gen || subscriptionGen != gen) return
    val prev = workerConfig
    workerConfig = cfg
    // Require a keyframe when codec/epoch/dimensions are absent or changed; because CONFIG runs
    // strictly before the next keyframe on `worker`, a fresh SPS/PPS IDR satisfies `waitingForKey`
    // immediately and reuses an adaptive codec in place.
    if (codec == null || prev == null || prev.epoch != cfg.epoch ||
      codecWidth != cfg.captureWidth.toInt() || codecHeight != cfg.captureHeight.toInt() ||
      cfg.codec != MediaCodecId.H264_ANNEX_B
    ) {
      waitingForKey = true
    }
  }

  /** Rate-limits KEYREQ to 1 Hz and schedules a trailing retry whenever throttled. */
  private fun requestKeyframeOnWorker(force: Boolean = false) {
    val activeToken = workerToken ?: return
    val now = SystemClock.elapsedRealtime()
    if (force) {
      cancelKeyframeRetryOnWorker()
      keyReqThrottle.resetForNewGeneration()
    }
    when (val action = keyReqThrottle.request(now)) {
      is KeyframeRequestThrottle.Action.SendNow -> {
        cancelKeyframeRetryOnWorker()
        activeToken.requestKeyframe()
      }
      is KeyframeRequestThrottle.Action.ScheduleTrailing -> {
        scheduleKeyframeRetryOnWorker(action.delayMs)
      }
      is KeyframeRequestThrottle.Action.AlreadyScheduled -> Unit
    }
  }

  private fun scheduleKeyframeRetryOnWorker(delayMs: Long) {
    cancelKeyframeRetryOnWorker()
    val expectedSubGen = workerGen
    val expectedToken = workerToken ?: return
    val runnable = Runnable {
      keyReqRetryRunnable = null
      if (destroyed || workerGen != expectedSubGen || subscriptionGen != expectedSubGen) return@Runnable
      val stillWaiting = waitingForKey && visible && attached && surface?.isValid == true
      if (keyReqThrottle.fireTrailing(SystemClock.elapsedRealtime(), stillWaiting)) {
        expectedToken.requestKeyframe()
      }
    }
    keyReqRetryRunnable = runnable
    worker.postDelayed(runnable, delayMs)
  }

  private fun cancelKeyframeRetryOnWorker() {
    keyReqRetryRunnable?.let { worker.removeCallbacks(it) }
    keyReqRetryRunnable = null
  }

  private fun markKeyframeSatisfiedOnWorker() {
    keyReqThrottle.markSatisfied()
    cancelKeyframeRetryOnWorker()
  }

  private fun handleFrameOnWorker(
    gen: Long,
    picGen: Long,
    header: MediaFrameHeader,
    payload: MediaByteSlice,
  ) {
    if (destroyed || workerGen != gen || subscriptionGen != gen || activePictureGen.get() != picGen) return
    val frameToken = workerToken
    if (header.codec == MediaCodecId.JPEG) {
      workerPresentedSubGen = -1L
      val frameConfig = workerConfig?.takeIf { it.epoch == header.epoch }
      submitPictureJob(PictureJob.JpegFrame(gen, picGen, header, payload, frameConfig, frameToken))
      return
    }

    if (!visible || !attached) {
      waitingForKey = true
      releaseFrame(frameToken, header)
      return
    }

    val currentSurface = surface
    val currentSurfaceGen = activeSurfaceGen.get()
    if (currentSurface == null || !currentSurface.isValid) {
      waitingForKey = true
      if (header.isKey && payload.length in 1..MAX_H264_ACCESS_UNIT_BYTES) {
        val frameConfig = workerConfig?.takeIf { it.epoch == header.epoch }
        stashSurfaceKeyframeOnWorker(
          AsyncH264Queue.PendingEntry(gen, picGen, header, frameConfig, payload, frameToken),
        )
      } else {
        if (h264Queue.hasPendingSurfaceKey) surfaceKeyframeHadGap = true
        releaseFrame(frameToken, header)
      }
      return
    }

    val frameConfig = workerConfig?.takeIf { it.epoch == header.epoch }
    feedH264OnWorker(gen, picGen, header, payload, frameConfig, frameToken, currentSurface, currentSurfaceGen)
  }

  private fun stashSurfaceKeyframeOnWorker(entry: AsyncH264Queue.PendingEntry<MediaByteSlice>) {
    surfaceKeyframeHadGap = false
    val superseded = h264Queue.stashSurfaceKeyframe(entry)
    if (superseded != null) releaseFrame(superseded.token, superseded.header)
    surfaceKeyframeExpiryRunnable?.let { worker.removeCallbacks(it) }
    val expiry = Runnable {
      surfaceKeyframeExpiryRunnable = null
      surfaceKeyframeHadGap = false
      val expired = h264Queue.clearSurfaceKeyframe()
      if (expired != null) releaseFrame(expired.token, expired.header)
    }
    surfaceKeyframeExpiryRunnable = expiry
    worker.postDelayed(expiry, SURFACE_KEYFRAME_TTL_MS)
  }

  private fun takeSurfaceKeyframeOnWorker(): Pair<AsyncH264Queue.PendingEntry<MediaByteSlice>?, Boolean> {
    surfaceKeyframeExpiryRunnable?.let { worker.removeCallbacks(it) }
    surfaceKeyframeExpiryRunnable = null
    val hadGap = surfaceKeyframeHadGap
    surfaceKeyframeHadGap = false
    return Pair(h264Queue.takeSurfaceKeyframe(), hadGap)
  }

  private fun clearSurfaceKeyframeOnWorker() {
    val (dropped, _) = takeSurfaceKeyframeOnWorker()
    if (dropped != null) releaseFrame(dropped.token, dropped.header)
  }

  private fun feedH264OnWorker(
    gen: Long,
    picGen: Long,
    header: MediaFrameHeader,
    payload: MediaByteSlice,
    frameConfig: MediaConfigBody?,
    frameToken: MediaSubscriptionToken?,
    targetSurface: Surface,
    surfaceGen: Long,
  ) {
    if (waitingForKey && !header.isKey) {
      releaseFrame(frameToken, header)
      requestKeyframeOnWorker()
      return
    }

    if (payload.length <= 0 || payload.length > MAX_H264_ACCESS_UNIT_BYTES) {
      releaseFrame(frameToken, header)
      waitingForKey = true
      requestKeyframeOnWorker()
      return
    }

    val decoder = ensureCodecOnWorker(header, payload, targetSurface, surfaceGen)
    if (decoder == null) {
      releaseFrame(frameToken, header)
      waitingForKey = true
      requestKeyframeOnWorker()
      return
    }

    val entry = AsyncH264Queue.PendingEntry(gen, picGen, header, frameConfig, payload, frameToken)
    when (val outcome = h264Queue.enqueueSample(entry)) {
      is AsyncH264Queue.EnqueueOutcome.Queued -> {
        for (superseded in outcome.superseded) {
          releaseFrame(superseded.token, superseded.header)
        }
        waitingForKey = false
        if (header.isKey) markKeyframeSatisfiedOnWorker()
        pumpH264InputsOnWorker()
      }
      is AsyncH264Queue.EnqueueOutcome.Overflow -> {
        // Never destroy the codec merely because input buffers are transiently busy: drop the
        // backed-up P-frames cleanly, preserve cumulative credit, and ask for a fresh IDR while
        // keeping the single stall watchdog armed.
        for (dropped in outcome.dropped) {
          releaseFrame(dropped.token, dropped.header)
        }
        waitingForKey = true
        requestKeyframeOnWorker()
        refreshStallWatchdogOnWorker(reset = false)
      }
    }
  }

  private fun ensureCodecOnWorker(
    header: MediaFrameHeader,
    payload: MediaByteSlice,
    targetSurface: Surface,
    surfaceGen: Long,
    minInputBytes: Int = 0,
  ): MediaCodec? {
    val action = decideCodecAction(
      hasCodec = codec != null,
      codecSurfaceGen = codecSurfaceGen,
      currentSurfaceGen = surfaceGen,
      codecWidth = codecWidth,
      codecHeight = codecHeight,
      codecAdaptive = codecAdaptive,
      codecMaxWidth = codecMaxWidth,
      codecMaxHeight = codecMaxHeight,
      frameWidth = header.width,
      frameHeight = header.height,
      isKey = header.isKey,
      hasSpsAndPps = if (header.isKey) {
        hasH264SpsAndPps(payload.bytes, payload.offset, payload.length)
      } else false,
    )
    when (action) {
      CodecReuseAction.REUSE_SAME_SIZE -> return codec
      CodecReuseAction.REUSE_ADAPTIVE -> {
        codecWidth = header.width
        codecHeight = header.height
        return codec
      }
      CodecReuseAction.RECREATE -> {
        if (!header.isKey) return null
      }
    }

    // Deliberate single recreation on a valid IDR, retaining the last valid picture on screen.
    releaseCodec()
    val decoderGen = ++activeDecoderGen
    val baseProbe = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, header.width, header.height)
    val next = try {
      val name = decoders.findDecoderForFormat(baseProbe)
      if (name != null) MediaCodec.createByCodecName(name)
      else MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
    } catch (_: Throwable) {
      return null
    }

    val caps = runCatching {
      next.codecInfo.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC)
    }.getOrNull()
    val videoCaps = caps?.videoCapabilities
    val supportsAdaptive =
      caps?.isFeatureSupported(MediaCodecInfo.CodecCapabilities.FEATURE_AdaptivePlayback) == true
    val supportsLowLatency = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
      caps?.isFeatureSupported(MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency) == true

    var maxW = max(header.width, 1920)
    var maxH = max(header.height, 1080)
    if (videoCaps != null) {
      maxW = maxW.coerceIn(videoCaps.supportedWidths.lower, videoCaps.supportedWidths.upper)
      maxH = maxH.coerceIn(videoCaps.supportedHeights.lower, videoCaps.supportedHeights.upper)
      if (!videoCaps.isSizeSupported(maxW, maxH)) {
        maxW = header.width
        maxH = header.height
      }
    }

    val requiredInput = coherentMaxInputSize(maxW, maxH, max(minInputBytes, payload.length))
    val preferredFormat = MediaFormat.createVideoFormat(
      MediaFormat.MIMETYPE_VIDEO_AVC,
      header.width,
      header.height,
    ).apply {
      setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, requiredInput)
      setInteger(MediaFormat.KEY_PRIORITY, 0)
      if (supportsAdaptive) {
        setInteger(MediaFormat.KEY_MAX_WIDTH, maxW)
        setInteger(MediaFormat.KEY_MAX_HEIGHT, maxH)
      }
      if (supportsLowLatency && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
      }
    }

    val callback = createCodecCallback(decoderGen)
    var configuredAdaptive = supportsAdaptive
    try {
      // Async callback MUST be installed before configure() on the decoder HandlerThread.
      next.setCallback(callback, worker)
      try {
        next.configure(preferredFormat, targetSurface, null, 0)
      } catch (_: Exception) {
        // Retry cleanly without optional low-latency or adaptive hints if a vendor codec rejects them.
        configuredAdaptive = false
        next.reset()
        next.setCallback(callback, worker)
        val fallbackFormat = MediaFormat.createVideoFormat(
          MediaFormat.MIMETYPE_VIDEO_AVC,
          header.width,
          header.height,
        ).apply {
          setInteger(
            MediaFormat.KEY_MAX_INPUT_SIZE,
            coherentMaxInputSize(header.width, header.height, max(minInputBytes, payload.length)),
          )
        }
        next.configure(fallbackFormat, targetSurface, null, 0)
      }

      if (reportsPresentedFrames) {
        next.setOnFrameRenderedListener({ decoder, ptsUs, _ ->
          if (destroyed || codec !== decoder || activeDecoderGen != decoderGen) return@setOnFrameRenderedListener
          val frame = presentingFrames[ptsUs]
          presentingFrames.keys.removeAll { it <= ptsUs }
          if (
            frame != null &&
            shouldRenderFencedOutput(
              meta = frame,
              callbackDecoderGen = decoderGen,
              activeDecoderGen = activeDecoderGen,
              activeSubscriptionGen = subscriptionGen,
              activePictureGen = activePictureGen.get(),
              activeSurfaceGen = activeSurfaceGen.get(),
              visible = visible,
              attached = attached,
              destroyed = destroyed,
              surfaceValid = surface?.isValid == true,
            )
          ) {
            presentVideoOnWorker(frame)
          }
        }, worker)
      }
      next.start()
    } catch (_: Throwable) {
      runCatching { next.release() }
      return null
    }

    codec = next
    codecSurfaceGen = surfaceGen
    codecWidth = header.width
    codecHeight = header.height
    codecAdaptive = configuredAdaptive
    codecMaxWidth = if (configuredAdaptive) maxW else header.width
    codecMaxHeight = if (configuredAdaptive) maxH else header.height
    awaitingOutputMinPtsUs = nextDecodePtsUs + 1L
    return next
  }

  private fun createCodecCallback(decoderGen: Long): MediaCodec.Callback =
    object : MediaCodec.Callback() {
      override fun onInputBufferAvailable(mc: MediaCodec, index: Int) {
        if (destroyed || codec !== mc || activeDecoderGen != decoderGen) return
        h264Queue.addAvailableInputBuffer(index)
        pumpH264InputsOnWorker()
      }

      override fun onOutputBufferAvailable(mc: MediaCodec, index: Int, info: MediaCodec.BufferInfo) {
        if (destroyed || codec !== mc || activeDecoderGen != decoderGen) {
          runCatching { mc.releaseOutputBuffer(index, false) }
          return
        }
        if ((info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
          val releasedOk = runCatching { mc.releaseOutputBuffer(index, false) }.isSuccess
          if (!releasedOk) recoverCodecOnWorker()
          return
        }
        val (meta, skipped) = takeInFlightFrameAndSweepSkipped(inFlightFrames, info.presentationTimeUs)
        for (dropped in skipped) {
          releaseFrame(dropped.token, dropped.header)
        }
        val shouldRender = shouldRenderFencedOutput(
          meta = meta,
          callbackDecoderGen = decoderGen,
          activeDecoderGen = activeDecoderGen,
          activeSubscriptionGen = subscriptionGen,
          activePictureGen = activePictureGen.get(),
          activeSurfaceGen = activeSurfaceGen.get(),
          visible = visible,
          attached = attached,
          destroyed = destroyed,
          surfaceValid = surface?.isValid == true,
        )
        if (shouldRender && meta != null && reportsPresentedFrames && meta.config?.displayWindow == true) {
          if (presentingFrames.size >= MAX_QUEUED_FRAME_META) {
            val oldest = presentingFrames.keys.iterator()
            if (oldest.hasNext()) {
              oldest.next()
              oldest.remove()
            }
          }
          presentingFrames[info.presentationTimeUs] = meta
        }
        val releasedOk = runCatching { mc.releaseOutputBuffer(index, shouldRender) }.isSuccess
        if (!releasedOk) {
          if (meta != null) releaseFrame(meta.token, meta.header)
          recoverCodecOnWorker()
          return
        }

        if (awaitingOutputMinPtsUs > 0L && info.presentationTimeUs >= awaitingOutputMinPtsUs) {
          awaitingOutputMinPtsUs = 0L
        }
        // Output arrived: reset or disarm the single decoder-progress stall watchdog.
        refreshStallWatchdogOnWorker(reset = true)

        if (shouldRender && meta != null) {
          meta.token?.decoded(meta.header)
          if (!reportsPresentedFrames || meta.config?.displayWindow != true) {
            presentVideoOnWorker(meta)
          }
        } else if (meta != null) {
          releaseFrame(meta.token, meta.header)
        }
      }

      override fun onError(mc: MediaCodec, e: MediaCodec.CodecException) {
        if (destroyed || codec !== mc || activeDecoderGen != decoderGen) return
        recoverCodecOnWorker()
      }

      override fun onOutputFormatChanged(mc: MediaCodec, format: MediaFormat) = Unit
    }

  private fun pumpH264InputsOnWorker() {
    val mc = codec ?: return
    val decoderGen = activeDecoderGen
    val surfGen = codecSurfaceGen
    while (h264Queue.hasPairReady()) {
      val (inputIndex, entry) = h264Queue.pollPair() ?: break
      if (
        destroyed ||
        entry.subscriptionGen != workerGen ||
        entry.subscriptionGen != subscriptionGen ||
        entry.pictureGen != activePictureGen.get() ||
        surfGen != activeSurfaceGen.get()
      ) {
        releaseFrame(entry.token, entry.header)
        h264Queue.addAvailableInputBuffer(inputIndex)
        continue
      }
      val payload = entry.sample
      if (payload.length <= 0 || payload.length > MAX_H264_ACCESS_UNIT_BYTES) {
        releaseFrame(entry.token, entry.header)
        h264Queue.addAvailableInputBuffer(inputIndex)
        waitingForKey = true
        requestKeyframeOnWorker()
        continue
      }
      try {
        val inputBuffer = mc.getInputBuffer(inputIndex)
        if (inputBuffer == null) {
          releaseFrame(entry.token, entry.header)
          recoverCodecOnWorker()
          return
        }
        if (payload.length > inputBuffer.capacity()) {
          releaseFrame(entry.token, entry.header)
          recoverCodecOnWorker()
          return
        }
        inputBuffer.clear()
        // Zero-copy write directly from the immutable backing ByteArray slice.
        inputBuffer.put(payload.bytes, payload.offset, payload.length)
        val flags = if (entry.header.isKey) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
        val ptsUs = ++nextDecodePtsUs
        mc.queueInputBuffer(inputIndex, 0, payload.length, ptsUs, flags)
        if (entry.header.isKey) {
          awaitingOutputMinPtsUs = ptsUs
        }
        if (inFlightFrames.size >= MAX_QUEUED_FRAME_META) {
          val oldest = inFlightFrames.entries.iterator()
          if (oldest.hasNext()) {
            val dropped = oldest.next().value
            oldest.remove()
            releaseFrame(dropped.token, dropped.header)
          }
        }
        inFlightFrames[ptsUs] = FencedFrameMeta(
          decoderGen = decoderGen,
          subscriptionGen = entry.subscriptionGen,
          pictureGen = entry.pictureGen,
          surfaceGen = surfGen,
          header = entry.header,
          config = entry.config,
          token = entry.token,
        )
        refreshStallWatchdogOnWorker(reset = false)
      } catch (_: Throwable) {
        releaseFrame(entry.token, entry.header)
        recoverCodecOnWorker()
        return
      }
    }
    refreshStallWatchdogOnWorker(reset = false)
  }

  private fun refreshStallWatchdogOnWorker(reset: Boolean) {
    val blocked = shouldArmDecoderStallWatchdog(
      hasCodec = codec != null,
      pendingSampleCount = h264Queue.pendingSampleCount,
      inFlightCount = inFlightFrames.size,
      awaitingFirstOutput = awaitingOutputMinPtsUs > 0L,
    )
    if (!blocked) {
      cancelStallWatchdogOnWorker()
      return
    }
    if (reset) cancelStallWatchdogOnWorker()
    if (stallWatchdogRunnable != null) return
    val expectedDecoderGen = activeDecoderGen
    val runnable = Runnable {
      stallWatchdogRunnable = null
      if (destroyed || codec == null || activeDecoderGen != expectedDecoderGen) return@Runnable
      if (
        shouldArmDecoderStallWatchdog(
          hasCodec = true,
          pendingSampleCount = h264Queue.pendingSampleCount,
          inFlightCount = inFlightFrames.size,
          awaitingFirstOutput = awaitingOutputMinPtsUs > 0L,
        )
      ) {
        recoverCodecOnWorker()
      }
    }
    stallWatchdogRunnable = runnable
    worker.postDelayed(runnable, DECODER_STALL_WATCHDOG_MS)
  }

  private fun cancelStallWatchdogOnWorker() {
    stallWatchdogRunnable?.let { worker.removeCallbacks(it) }
    stallWatchdogRunnable = null
  }

  private fun recoverCodecOnWorker() {
    waitingForKey = true
    releaseCodec()
    if (!destroyed && visible && attached && surface?.isValid == true) {
      requestKeyframeOnWorker(force = true)
    }
  }

  private fun releaseCodec() {
    activeDecoderGen += 1
    cancelStallWatchdogOnWorker()
    awaitingOutputMinPtsUs = 0L
    workerPresentedSubGen = -1L
    workerPresentedPicGen = -1L
    workerPresentedSurfGen = -1L
    workerPresentedConfig = null
    // Frames still queued or inside the decoder never reach its output.
    for (dropped in h264Queue.clearCodecQueues()) {
      releaseFrame(dropped.token, dropped.header)
    }
    for (meta in inFlightFrames.values) releaseFrame(meta.token, meta.header)
    inFlightFrames.clear()
    presentingFrames.clear()
    val current = codec ?: return
    codec = null
    codecSurfaceGen = -1L
    codecWidth = 0
    codecHeight = 0
    codecMaxWidth = 0
    codecMaxHeight = 0
    codecAdaptive = false
    runCatching { current.stop() }
    runCatching { current.release() }
  }

  private fun presentVideoOnWorker(frame: FencedFrameMeta) {
    if (
      frame.subscriptionGen == workerPresentedSubGen &&
      frame.pictureGen == workerPresentedPicGen &&
      frame.surfaceGen == workerPresentedSurfGen &&
      frame.config == workerPresentedConfig
    ) {
      return
    }
    workerPresentedSubGen = frame.subscriptionGen
    workerPresentedPicGen = frame.pictureGen
    workerPresentedSurfGen = frame.surfaceGen
    workerPresentedConfig = frame.config
    dropPendingPictureDecodes(postersOnly = true)
    mainHandler.post {
      if (
        destroyed ||
        subscriptionGen != frame.subscriptionGen ||
        activePictureGen.get() != frame.pictureGen ||
        activeSurfaceGen.get() != frame.surfaceGen ||
        surface?.isValid != true
      ) {
        return@post
      }
      showFrame(frame.config, video = true)
    }
  }

  // ---- Bounded latest-frame JPEG/poster decode (1 active + 1 newest pending per surface) ----

  private fun submitPictureJob(job: PictureJob) {
    val isPoster = job is PictureJob.Poster
    val outcome = synchronized(pictureGateLock) {
      pictureDecodeGate.submit(job, isPoster = isPoster, hasLiveVideo = hasFrame || showingVideo)
    }
    when (outcome) {
      is LatestPictureDecodeGate.SubmitResult.StartNow -> dispatchPictureJob(job)
      is LatestPictureDecodeGate.SubmitResult.Queued -> retirePictureJob(outcome.superseded)
      is LatestPictureDecodeGate.SubmitResult.Dropped -> retirePictureJob(job)
    }
  }

  private fun dispatchPictureJob(job: PictureJob) {
    pictureDecodeExecutor.execute {
      try {
        executePictureJob(job)
      } finally {
        val next = synchronized(pictureGateLock) { pictureDecodeGate.finishActive() }
        if (next != null) {
          if (destroyed) {
            retirePictureJob(next)
          } else {
            dispatchPictureJob(next)
          }
        }
      }
    }
  }

  private fun executePictureJob(job: PictureJob) {
    if (destroyed || subscriptionGen != job.subscriptionGen || activePictureGen.get() != job.pictureGen) {
      retirePictureJob(job)
      return
    }
    when (job) {
      is PictureJob.Poster -> {
        if (hasFrame || showingVideo) return
        val bmp = BitmapFactory.decodeByteArray(
          job.payload.bytes,
          job.payload.offset,
          job.payload.length,
        ) ?: return
        if (bmp.width != job.header.width || bmp.height != job.header.height) {
          bmp.recycle()
          return
        }
        if (destroyed || subscriptionGen != job.subscriptionGen || activePictureGen.get() != job.pictureGen || hasFrame || showingVideo) {
          bmp.recycle()
          return
        }
        mainHandler.post {
          if (
            destroyed ||
            subscriptionGen != job.subscriptionGen ||
            activePictureGen.get() != job.pictureGen ||
            hasFrame ||
            showingVideo
          ) {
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
      is PictureJob.JpegFrame -> {
        val bmp = BitmapFactory.decodeByteArray(
          job.payload.bytes,
          job.payload.offset,
          job.payload.length,
        )
        if (bmp == null || bmp.width != job.header.width || bmp.height != job.header.height) {
          bmp?.recycle()
          releaseFrame(job.token, job.header)
          return
        }
        if (destroyed || subscriptionGen != job.subscriptionGen || activePictureGen.get() != job.pictureGen) {
          bmp.recycle()
          releaseFrame(job.token, job.header)
          return
        }
        mainHandler.post {
          if (
            destroyed ||
            subscriptionGen != job.subscriptionGen ||
            activePictureGen.get() != job.pictureGen
          ) {
            bmp.recycle()
            releaseFrame(job.token, job.header)
            return@post
          }
          job.token?.decoded(job.header)
          val nextAlpha = if (surface == null) 0.01f else 0f
          if (laidOutAlpha != nextAlpha) {
            textureView.alpha = nextAlpha
            laidOutAlpha = nextAlpha
          }
          clearStillBitmap()
          stillBitmap = bmp
          showFrame(job.config, video = false)
          invalidate()
        }
      }
    }
  }

  private fun dropPendingPictureDecodes(postersOnly: Boolean) {
    val dropped = synchronized(pictureGateLock) { pictureDecodeGate.dropPending(postersOnly) }
    retirePictureJob(dropped)
  }

  private fun retirePictureJob(job: PictureJob?) {
    if (job is PictureJob.JpegFrame) {
      releaseFrame(job.token, job.header)
    }
  }

  /**
   * A frame delivered to this subscription that this view will not draw: its acknowledgement goes
   * on, so it never holds back other views of the same picture.
   */
  private fun releaseFrame(frameToken: MediaSubscriptionToken?, header: MediaFrameHeader) {
    frameToken?.released(header)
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
    if (video) {
      dropPendingPictureDecodes(postersOnly = true)
      clearStillBitmap()
    }
    placeLayers()
    publishState()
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
    val cropped = crop != null &&
      (crop.width != activeConfig.viewportWidth || crop.height != activeConfig.viewportHeight)
    if (cropped) {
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
    // Keep the page and its poster at the same top edge through a viewport change.
    val browserPage = target is MediaSubscribeTarget.Browser && mode == "control"
    val top = if (browserPage && !cropped) 0f else ((viewH - fittedH) / 2.0).toFloat()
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
    if (!hasFrame) stillBitmap?.takeIf { !it.isRecycled }?.let {
      payload["posterWidth"] = it.width
      payload["posterHeight"] = it.height
    }
    val cfg = displayedConfig
    if (hasFrame && cfg != null) {
      if (cfg.displayWindow == true) payload["displayWindow"] = true
      payload["geometryRevision"] = cfg.geometryRevision
      payload["viewportWidth"] = cfg.viewportWidth
      payload["viewportHeight"] = cfg.viewportHeight
      // Browser page layout and touch mapping use viewport/crop geometry rather than adaptive
      // raster pixels, so omit captureWidth/Height to avoid redundant JS-bridge events.
      if (cfg.displayWindow == true || cfg.viewportWidth <= 0.0 || cfg.viewportHeight <= 0.0) {
        payload["captureWidth"] = cfg.captureWidth
        payload["captureHeight"] = cfg.captureHeight
      }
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
    val nextSurface = Surface(st)
    val surfGen = activeSurfaceGen.incrementAndGet()
    surface = nextSurface
    worker.post {
      if (prev != null) {
        releaseCodec()
        runCatching { prev.release() }
      } else if (codec != null) {
        releaseCodec()
      }
      if (destroyed || !visible || !attached || surface !== nextSurface || activeSurfaceGen.get() != surfGen) {
        clearSurfaceKeyframeOnWorker()
        return@post
      }
      val (stashed, hadGap) = takeSurfaceKeyframeOnWorker()
      if (
        stashed != null &&
        stashed.subscriptionGen == workerGen &&
        canReplayStashedSurfaceKeyframe(
          stashedSubscriptionGen = stashed.subscriptionGen,
          activeSubscriptionGen = subscriptionGen,
          stashedPictureGen = stashed.pictureGen,
          activePictureGen = activePictureGen.get(),
          stashedEpoch = stashed.header.epoch,
          workerConfigEpoch = workerConfig?.epoch,
        )
      ) {
        waitingForKey = true
        feedH264OnWorker(
          gen = stashed.subscriptionGen,
          picGen = stashed.pictureGen,
          header = stashed.header,
          payload = stashed.sample,
          frameConfig = stashed.config ?: workerConfig?.takeIf { it.epoch == stashed.header.epoch },
          frameToken = stashed.token,
          targetSurface = nextSurface,
          surfaceGen = surfGen,
        )
        if (hadGap) {
          // A subsequent P-frame was dropped while the Surface was pending: display the stashed
          // IDR immediately, but wait for a fresh IDR before feeding later P-frames.
          waitingForKey = true
          requestKeyframeOnWorker(force = true)
        }
      } else {
        if (stashed != null) releaseFrame(stashed.token, stashed.header)
        waitingForKey = true
        if (workerToken != null) requestKeyframeOnWorker(force = true)
      }
    }
    placeLayers()
  }

  override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) = Unit

  override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
    activeSurfaceGen.incrementAndGet()
    val oldSurface = surface.also { surface = null }
    // Synchronously invalidate video input geometry when the Surface disappears.
    if (showingVideo) {
      showingVideo = false
      hasFrame = false
      displayedConfig = null
      textureView.alpha = 0.01f
      laidOutAlpha = 0.01f
      invalidate()
      if (!destroyed) publishState()
    } else if (laidOutAlpha != 0.01f) {
      textureView.alpha = 0.01f
      laidOutAlpha = 0.01f
    }
    return resolveSurfaceTextureDestroyed(
      destroyed = destroyed,
      postToWorker = { task -> worker.post(task) },
      onWorkerTeardown = {
        waitingForKey = true
        cancelKeyframeRetryOnWorker()
        clearSurfaceKeyframeOnWorker()
        releaseCodec()
        oldSurface?.let { runCatching { it.release() } }
        runCatching { st.release() }
      },
      releaseOldSurfaceSync = {
        oldSurface?.let { runCatching { it.release() } }
      },
    )
  }

  override fun onSurfaceTextureUpdated(st: SurfaceTexture) = Unit

  override fun onVisibilityAggregated(isVisible: Boolean) {
    super.onVisibilityAggregated(isVisible)
    visible = isVisible
    syncSubscription()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    visible = isShown && windowVisibility == View.VISIBLE
    attached = true
    syncSubscription()
  }

  override fun onDetachedFromWindow() {
    attached = false
    syncSubscription()
    super.onDetachedFromWindow()
  }

  fun destroy() {
    if (destroyed) return
    destroyed = true
    attached = false
    val nextGen = ++subscriptionGen
    activePictureGen.incrementAndGet()
    activeSurfaceGen.incrementAndGet()
    token?.unsubscribe()
    token = null
    dropPendingPictureDecodes(postersOnly = false)
    clearStillBitmap()
    val oldSurface = surface.also { surface = null }
    worker.post {
      workerGen = nextGen
      workerToken = null
      cancelKeyframeRetryOnWorker()
      clearSurfaceKeyframeOnWorker()
      releaseCodec()
      oldSurface?.let { runCatching { it.release() } }
      decodeThread.quitSafely()
    }
  }

  private companion object {
    const val MAX_QUEUED_FRAME_META = 128
    val decoders by lazy { MediaCodecList(MediaCodecList.REGULAR_CODECS) }
    val pictureDecodeExecutor: ExecutorService = Executors.newFixedThreadPool(2) { runnable ->
      Thread(runnable, "opensteer-picture-decode").apply { isDaemon = true }
    }
  }
}
