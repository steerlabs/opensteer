package com.opensteer.display

import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.net.InetAddress
import java.net.Socket
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.SocketFactory
import kotlin.math.max
import kotlin.math.min

enum class MediaViewPhase(val value: String) {
  CONNECTING("connecting"),
  LIVE("live"),
  PROTECTED("protected"),
  FAILED("failed"),
}

/**
 * Everything a view needs to say about its subscription. `stale`: no frame received on this
 * subscription has been decoded yet, so what the view shows is an earlier picture (or the poster);
 * CONFIG, STATE and posters never end it. `reason` says why it failed: `no-picture`, `asleep`,
 * `update-required`, `auth-expired`, or the Host's CLOSE reason.
 */
data class MediaViewState(val phase: MediaViewPhase, val reason: String?, val stale: Boolean)

interface MediaSubscriptionCallbacks {
  fun onAttached(token: MediaSubscriptionToken) = Unit
  fun onState(state: MediaViewState)
  fun onConfig(config: MediaConfigBody)
  fun onFrame(header: MediaFrameHeader, payload: MediaByteSlice)
  fun onPoster(header: MediaPosterHeader, payload: MediaByteSlice)
}

internal interface MediaLinkScheduler {
  fun post(runnable: Runnable)
  fun postDelayed(runnable: Runnable, delayMs: Long)
  fun removeCallbacks(runnable: Runnable)
}

private class HandlerMediaLinkScheduler(private val handler: Handler) : MediaLinkScheduler {
  override fun post(runnable: Runnable) {
    handler.post(runnable)
  }

  override fun postDelayed(runnable: Runnable, delayMs: Long) {
    handler.postDelayed(runnable, delayMs)
  }

  override fun removeCallbacks(runnable: Runnable) {
    handler.removeCallbacks(runnable)
  }
}

interface MediaSubscriptionToken {
  /** Call at decoder output for a frame `onFrame` delivered: acknowledges it and ends staleness. */
  fun decoded(header: MediaFrameHeader)
  /**
   * Call for a frame `onFrame` delivered that this view will not decode (no surface, waiting for a
   * keyframe, not drawn): it stops holding the acknowledgement for every other view of the same
   * picture. It neither ends staleness nor says a picture was drawn.
   */
  fun released(header: MediaFrameHeader)
  /** The decoder lost its reference picture. */
  fun requestKeyframe()
  fun setViewLongSide(longSide: Int)
  /** A hidden view unsubscribes; subscribing again is also a failed view's Retry. */
  fun unsubscribe()
}

/**
 * The largest long side every picture this device's AVC decoders take, whatever its aspect:
 * a square is the worst case for a long-side limit, area limits included.
 */
internal val maxDecodableLongSide: Int by lazy {
  var best = 0
  for (info in MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos) {
    if (info.isEncoder || info.supportedTypes.none { it.equals(MediaFormat.MIMETYPE_VIDEO_AVC, ignoreCase = true) }) continue
    val video = info.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC).videoCapabilities ?: continue
    var side = min(video.supportedWidths.upper, video.supportedHeights.upper) / 16 * 16
    while (side > best && !video.isSizeSupported(side, side)) side -= 16
    if (side > best) best = side
  }
  if (best > 0) best.coerceIn(256, 4096) else 1920
}

/**
 * Shared multiplexed `/v1/media` OkHttp WebSocket pool on Android.
 * Zero video/JPEG bytes ever cross the React Native JS bridge.
 *
 * Keyed by `(endpointUrl, apiVersion)` (NOT `authHeader`) so rotating a
 * short-lived Bearer access token updates the pooled link in place.
 */
object NativeMediaLinkPool {
  private class NoDelaySocketFactory(
    private val delegate: SocketFactory = getDefault(),
  ) : SocketFactory() {
    override fun createSocket(): Socket = delegate.createSocket().noDelay()

    override fun createSocket(host: String, port: Int): Socket =
      delegate.createSocket(host, port).noDelay()

    override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
      delegate.createSocket(host, port, localHost, localPort).noDelay()

    override fun createSocket(host: InetAddress, port: Int): Socket =
      delegate.createSocket(host, port).noDelay()

    override fun createSocket(
      address: InetAddress,
      port: Int,
      localAddress: InetAddress,
      localPort: Int,
    ): Socket = delegate.createSocket(address, port, localAddress, localPort).noDelay()

    private fun Socket.noDelay(): Socket = apply { tcpNoDelay = true }
  }

  private val initialized = AtomicBoolean(false)
  private val thread by lazy {
    HandlerThread("opensteer-media-link", Process.THREAD_PRIORITY_FOREGROUND).apply { start() }
  }
  private val handler by lazy { Handler(thread.looper) }
  private val httpClient by lazy {
    OkHttpClient.Builder()
      .socketFactory(NoDelaySocketFactory())
      .pingInterval(20, TimeUnit.SECONDS)
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .build()
  }

  private val core by lazy {
    initialized.set(true)
    NativeMediaLinkPoolCore(
      httpClient = httpClient,
      scheduler = HandlerMediaLinkScheduler(handler),
      maxLongSide = { maxDecodableLongSide },
    )
  }

  fun preconnect(endpointUrl: String, authHeader: String, apiVersion: String = "") {
    core.preconnect(endpointUrl, authHeader, apiVersion)
  }

  fun closeIdleClients() {
    if (!initialized.get()) return
    core.closeIdleClients()
  }

  fun updateAuthHeader(endpointUrl: String, apiVersion: String, authHeader: String) {
    if (!initialized.get()) return
    core.updateAuthHeader(endpointUrl, apiVersion, authHeader)
  }

  fun subscribe(
    endpointUrl: String,
    authHeader: String,
    apiVersion: String,
    target: MediaSubscribeTarget,
    mode: String,
    viewLongSide: Int,
    callbacks: MediaSubscriptionCallbacks,
  ): MediaSubscriptionToken =
    core.subscribe(endpointUrl, authHeader, apiVersion, target, mode, viewLongSide, callbacks)
}

/**
 * Pure JVM-testable pool coordinator backing [NativeMediaLinkPool].
 * Never blocks the calling thread: `subscribe` returns a lightweight cancellable handle immediately
 * and performs pool acquisition, client creation, and SUBSCRIBE asynchronously on `scheduler`.
 */
internal class NativeMediaLinkPoolCore(
  private val httpClient: WebSocket.Factory?,
  private val scheduler: MediaLinkScheduler,
  private val maxLongSide: () -> Int,
  private val clientFactory: (
    endpointUrl: String,
    initialAuthHeader: String,
    apiVersion: String,
    onEmpty: (NativeMediaLinkClient) -> Unit,
  ) -> NativeMediaLinkClient = { endpointUrl, initialAuthHeader, apiVersion, onEmpty ->
    NativeMediaLinkClient(
      httpClient = httpClient,
      scheduler = scheduler,
      endpointUrl = endpointUrl,
      initialAuthHeader = initialAuthHeader,
      apiVersion = apiVersion,
      maxLongSide = maxLongSide(),
      onEmpty = onEmpty,
    )
  },
) {
  private data class PoolKey(val url: String, val apiVersion: String)

  private val clients = HashMap<PoolKey, NativeMediaLinkClient>()

  internal val pooledClientCount: Int get() = clients.size

  private fun isWebSocketUrl(url: String): Boolean {
    val lower = url.lowercase()
    return lower.startsWith("wss://") || lower.startsWith("ws://")
  }

  fun preconnect(endpointUrl: String, authHeader: String, apiVersion: String = "") {
    if (endpointUrl.isEmpty() || !isWebSocketUrl(endpointUrl)) return
    val key = PoolKey(endpointUrl, apiVersion)
    if (authHeader.isEmpty()) {
      scheduler.post(Runnable { clients[key]?.updateAuthHeaderLocked("") })
      return
    }
    scheduler.post(Runnable { preconnectLocked(key, authHeader) })
  }

  fun closeIdleClients() {
    scheduler.post(Runnable {
      val snapshot = clients.entries.toList()
      for ((key, client) in snapshot) {
        if (client.closeIfIdleLocked() && clients[key] === client) {
          clients.remove(key)
        }
      }
    })
  }

  fun updateAuthHeader(endpointUrl: String, apiVersion: String, authHeader: String) {
    val key = PoolKey(endpointUrl, apiVersion)
    scheduler.post(Runnable { clients[key]?.updateAuthHeaderLocked(authHeader) })
  }

  fun subscribe(
    endpointUrl: String,
    authHeader: String,
    apiVersion: String,
    target: MediaSubscribeTarget,
    mode: String,
    viewLongSide: Int,
    callbacks: MediaSubscriptionCallbacks,
  ): MediaSubscriptionToken {
    val key = PoolKey(endpointUrl, apiVersion)
    val handle = AsyncSubscriptionHandle(scheduler)
    scheduler.post(Runnable {
      if (handle.isCancelled()) return@Runnable
      val client = getOrCreateClientLocked(key, authHeader)
      client.subscribeLocked(
        authHeader = authHeader,
        target = target,
        mode = mode,
        viewLongSide = viewLongSide,
        callbacks = callbacks,
        outerToken = handle,
      )
    })
    return handle
  }

  private fun preconnectLocked(key: PoolKey, authHeader: String) {
    val existing = clients[key]
    if (existing != null) {
      existing.preconnectLocked(authHeader)
      return
    }
    val idleEntries = clients.entries.filter { it.value.isIdleLocked }
    if (idleEntries.size >= MAX_IDLE_PRECONNECT_CLIENTS) {
      for ((idleKey, idleClient) in idleEntries) {
        if (idleClient.closeIfIdleLocked() && clients[idleKey] === idleClient) {
          clients.remove(idleKey)
        }
      }
    }
    val client = getOrCreateClientLocked(key, authHeader)
    client.preconnectLocked(authHeader)
  }

  private fun getOrCreateClientLocked(key: PoolKey, authHeader: String): NativeMediaLinkClient =
    clients.getOrPut(key) {
      clientFactory(key.url, authHeader, key.apiVersion) { empty ->
        if (clients[key] === empty) clients.remove(key)
      }
    }

  private companion object {
    const val MAX_IDLE_PRECONNECT_CLIENTS = 2
  }
}

/**
 * Lock-protected per-stream coalescer for `decoded`/`released` completions.
 * Tracks at most [MAX_STREAMS] distinct streams so a late callback from an older
 * stream can never overwrite progress for the current stream before drain.
 */
internal class PendingProgressCoalescer {
  private val lock = Any()
  private val decodedByStream = ArrayList<Pair<Long, MediaFrameHeader>>(MAX_STREAMS)
  private val releasedByStream = ArrayList<Pair<Long, MediaFrameHeader>>(MAX_STREAMS)
  private var drainScheduled = false

  private fun isNewerSameStream(candidate: MediaFrameHeader, existing: MediaFrameHeader): Boolean =
    existing.epoch < candidate.epoch ||
      (existing.epoch == candidate.epoch && existing.sequence <= candidate.sequence)

  private fun upsert(header: MediaFrameHeader, list: ArrayList<Pair<Long, MediaFrameHeader>>) {
    for (i in 0 until list.size) {
      val (stream, existing) = list[i]
      if (stream == header.stream) {
        if (isNewerSameStream(header, existing)) {
          list[i] = Pair(header.stream, header)
        }
        return
      }
    }
    if (list.size >= MAX_STREAMS) {
      list.removeAt(0)
    }
    list.add(Pair(header.stream, header))
  }

  fun enqueue(header: MediaFrameHeader, decoded: Boolean): Boolean =
    synchronized(lock) {
      if (decoded) upsert(header, decodedByStream) else upsert(header, releasedByStream)
      val first = !drainScheduled
      if (first) drainScheduled = true
      first
    }

  fun take(): Pair<List<MediaFrameHeader>, List<MediaFrameHeader>> =
    synchronized(lock) {
      val decoded = if (decodedByStream.isEmpty()) emptyList() else decodedByStream.map { it.second }
      val released = if (releasedByStream.isEmpty()) emptyList() else releasedByStream.map { it.second }
      decodedByStream.clear()
      releasedByStream.clear()
      drainScheduled = false
      Pair(decoded, released)
    }

  fun clear() {
    synchronized(lock) {
      decodedByStream.clear()
      releasedByStream.clear()
      drainScheduled = false
    }
  }

  private companion object {
    const val MAX_STREAMS = 4
  }
}

/**
 * Lightweight cancellable handle returned immediately by [NativeMediaLinkPoolCore.subscribe] so
 * the UI thread never blocks on `CountDownLatch.await()`.
 */
internal class AsyncSubscriptionHandle(
  private val scheduler: MediaLinkScheduler,
) : MediaSubscriptionToken {
  private val lock = Any()
  @Volatile private var cancelled = false
  private val progress = PendingProgressCoalescer()

  // Accessed only on `scheduler` thread:
  private var owner: NativeMediaLinkClient? = null
  private var inner: NativeMediaLinkClient.ListenerHandle? = null
  private var pendingViewLongSide: Int? = null
  private var pendingKeyframeRequest = false

  fun isCancelled(): Boolean = cancelled

  fun bindLocked(owner: NativeMediaLinkClient, inner: NativeMediaLinkClient.ListenerHandle): Boolean {
    synchronized(lock) {
      if (cancelled) return false
    }
    this.owner = owner
    this.inner = inner
    return true
  }

  fun flushPendingPreAttachLocked() {
    if (cancelled) return
    val currentOwner = owner ?: return
    val currentInner = inner ?: return
    val side = pendingViewLongSide
    if (side != null) {
      pendingViewLongSide = null
      currentOwner.setViewLongSideLocked(currentInner, side)
    }
    if (pendingKeyframeRequest) {
      pendingKeyframeRequest = false
      currentOwner.requestKeyframeLocked(currentInner)
    }
  }

  override fun decoded(header: MediaFrameHeader) {
    if (cancelled) return
    if (progress.enqueue(header, decoded = true)) {
      scheduler.post(Runnable { drainPendingProgressLocked() })
    }
  }

  override fun released(header: MediaFrameHeader) {
    if (cancelled) return
    if (progress.enqueue(header, decoded = false)) {
      scheduler.post(Runnable { drainPendingProgressLocked() })
    }
  }

  private fun drainPendingProgressLocked() {
    val (decodedHeaders, releasedHeaders) = progress.take()
    if (cancelled) return
    val currentOwner = owner ?: return
    val currentInner = inner ?: return
    currentOwner.applyCoalescedProgressLocked(currentInner, decodedHeaders, releasedHeaders)
  }

  override fun requestKeyframe() {
    if (cancelled) return
    scheduler.post(Runnable {
      if (cancelled) return@Runnable
      val currentOwner = owner
      val currentInner = inner
      if (currentOwner != null && currentInner != null) {
        currentOwner.requestKeyframeLocked(currentInner)
      } else {
        pendingKeyframeRequest = true
      }
    })
  }

  override fun setViewLongSide(longSide: Int) {
    if (cancelled) return
    scheduler.post(Runnable {
      if (cancelled) return@Runnable
      val currentOwner = owner
      val currentInner = inner
      if (currentOwner != null && currentInner != null) {
        currentOwner.setViewLongSideLocked(currentInner, longSide)
      } else {
        pendingViewLongSide = longSide
      }
    })
  }

  override fun unsubscribe() {
    val already = synchronized(lock) {
      val prev = cancelled
      cancelled = true
      prev
    }
    if (already) return
    progress.clear()
    scheduler.post(Runnable {
      val currentOwner = owner
      val currentInner = inner
      owner = null
      inner = null
      pendingViewLongSide = null
      pendingKeyframeRequest = false
      if (currentOwner != null && currentInner != null) {
        currentOwner.unsubscribeTokenLocked(currentInner)
      }
    })
  }
}

internal class NativeMediaLinkClient(
  private val httpClient: WebSocket.Factory?,
  private val scheduler: MediaLinkScheduler,
  private val endpointUrl: String,
  initialAuthHeader: String,
  private val apiVersion: String,
  /** The largest picture this device decodes, sent as `SUBSCRIBE.maxLongSide`. */
  private val maxLongSide: Int,
  private val onEmpty: (NativeMediaLinkClient) -> Unit,
) {
  internal data class FramePosition(val stream: Long, val epoch: Long, val sequence: Long) {
    fun precedes(epoch: Long, sequence: Long): Boolean =
      this.epoch < epoch || (this.epoch == epoch && this.sequence <= sequence)
  }

  internal class ListenerHandle(
    val owner: NativeMediaLinkClient,
    val channel: SharedChannel,
    val mode: String,
    var targetLongSide: Int,
    val callbacks: MediaSubscriptionCallbacks,
  ) : MediaSubscriptionToken {
    var closed: Boolean = false
    /** The first frame handed to this view on the channel's current Host subscription. */
    var firstFrame: FramePosition? = null
    var stale: Boolean = true
    /** The 6 s watchdog fired without the Host saying anything. */
    var noPicture: Boolean = false
    var watchdog: List<Runnable> = emptyList()
    var lastAck: FramePosition? = null
    var emitted: MediaViewState? = null

    // Coalesces burst decoded/released completions per stream into a single queue hop and single highest ACK.
    private val progress = PendingProgressCoalescer()

    fun enqueueProgress(header: MediaFrameHeader, decoded: Boolean) {
      if (progress.enqueue(header, decoded)) owner.scheduleProgressDrain(this)
    }

    fun takePendingProgress(): Pair<List<MediaFrameHeader>, List<MediaFrameHeader>> = progress.take()

    override fun decoded(header: MediaFrameHeader) = enqueueProgress(header, decoded = true)
    override fun released(header: MediaFrameHeader) = enqueueProgress(header, decoded = false)
    override fun requestKeyframe() = owner.requestKeyframe(this)
    override fun setViewLongSide(longSide: Int) = owner.setViewLongSide(this, longSide)
    override fun unsubscribe() = owner.unsubscribe(this)
  }

  internal class StreamHandle(val stream: Long, var sentViewLongSide: Int) {
    val channels = ArrayList<SharedChannel>()
    var config: MediaConfigBody? = null
    var poster: Pair<MediaPosterHeader, MediaByteSlice>? = null
    var state: MediaStateBody? = null
    var acknowledged: FramePosition? = null
  }

  internal class SharedChannel(
    val target: MediaSubscribeTarget,
    var requestId: String,
    var mode: String,
    var viewLongSide: Int,
  ) {
    var handle: StreamHandle? = null
    var subscribedViewLongSide: Int? = null
    val stream: Long? get() = handle?.stream
    var phase: MediaViewPhase = MediaViewPhase.CONNECTING
    var reason: String? = null
    var resubscribeRunnable: Runnable? = null
    var resubscribeAttempts: Int = 0
    val listeners = ArrayList<ListenerHandle>()
    var closed: Boolean = false
    /** True while handing off a live channel onto a rotated socket without a stale flash. */
    var rotating: Boolean = false
    var rotationDeadlineRunnable: Runnable? = null

    fun recomputeDemand(): Pair<Boolean, Boolean> {
      var hasControl = false
      var maxControlSide = 0
      var maxAnySide = 0
      for (listener in listeners) {
        if (listener.closed) continue
        if (listener.mode == "control") {
          hasControl = true
          if (listener.targetLongSide > maxControlSide) maxControlSide = listener.targetLongSide
        }
        if (listener.targetLongSide > maxAnySide) maxAnySide = listener.targetLongSide
      }
      val nextMode = if (hasControl) "control" else "watch"
      val nextView = max(256, if (hasControl) maxControlSide else maxAnySide)
      val modeChanged = nextMode != mode
      mode = nextMode
      val viewChanged = nextView != viewLongSide
      viewLongSide = nextView
      return Pair(modeChanged, viewChanged)
    }
  }

  private var authHeader: String = initialAuthHeader
  private var openedAuthHeader: String = ""
  private var socket: WebSocket? = null
  private var rotatingSocket: WebSocket? = null
  private var rotatingAuthHeader: String = ""
  private var rotationRetryRunnable: Runnable? = null
  private var rotationRetryAttempts = 0
  internal var socketOpen = false
  internal var sendOverrideForTesting: ((ByteArray) -> Unit)? = null
  internal var authRotationOverrideForTesting: ((String) -> Unit)? = null
  internal var beforeBindOverrideForTesting: (() -> Unit)? = null
  private var updateRequired = false
  private var nextRequestId = 1L
  private var reconnectAttempts = 0
  private var reconnectRunnable: Runnable? = null
  private var idleCloseRunnable: Runnable? = null
  private val channelsByTarget = HashMap<MediaSubscribeTarget, SharedChannel>()
  private val channelsByRequest = HashMap<String, SharedChannel>()
  private val handles = HashMap<Long, StreamHandle>()

  internal val isIdleLocked: Boolean get() = channelsByTarget.isEmpty()

  /** Opens or refreshes an authenticated WebSocket while idle without subscribing to any target. */
  internal fun preconnectLocked(nextHeader: String) {
    if (nextHeader.isEmpty() || updateRequired) return
    if (channelsByTarget.isNotEmpty()) {
      updateAuthHeaderLocked(nextHeader)
      return
    }
    if (socket != null) {
      if (authHeader == nextHeader && openedAuthHeader == nextHeader) {
        scheduleIdleCloseLocked()
        return
      }
      cancelIdleCloseLocked()
      closeSocketLocked(1000, "Auth changed while preconnecting")
    }
    authHeader = nextHeader
    reconnectAttempts = 0
    ensureConnectedLocked()
    if (socket != null) {
      scheduleIdleCloseLocked()
    }
  }

  /** Closes and reports eviction if this client currently has no active subscriptions. */
  internal fun closeIfIdleLocked(): Boolean {
    if (channelsByTarget.isNotEmpty()) return false
    cancelIdleCloseLocked()
    closeSocketLocked(1000, "Backgrounded while idle")
    return true
  }

  fun updateAuthHeaderLocked(nextHeader: String, subscribing: Boolean = false) {
    val changed = nextHeader != authHeader
    authHeader = nextHeader
    if (changed) rotationRetryAttempts = 0
    val needsRetry = socketOpen && nextHeader.isNotEmpty() && nextHeader != openedAuthHeader &&
      rotatingSocket == null && rotatingAuthHeader.isEmpty()
    if (channelsByTarget.isEmpty()) {
      if (changed && socket != null && (nextHeader.isEmpty() || nextHeader != openedAuthHeader)) {
        cancelIdleCloseLocked()
        closeSocketLocked(1000, "Auth changed while idle")
        if (!subscribing) onEmpty(this)
      }
      return
    }
    if ((!changed && !needsRetry) || updateRequired) return
    if (socket == null && !socketOpen) {
      // Disconnected/waiting after auth expiry: reconnect right away with the fresh token.
      cancelRotatingSocketLocked()
      reconnectRunnable?.let { scheduler.removeCallbacks(it) }
      reconnectRunnable = null
      reconnectAttempts = 0
      ensureConnectedLocked()
    } else if (nextHeader.isEmpty() || nextHeader == openedAuthHeader) {
      // Token cleared or reverted to the live socket's token: drop any in-flight rotation.
      cancelRotatingSocketLocked()
    } else {
      if (!socketOpen) {
        // Primary socket has not opened yet: restart it directly with the fresh token.
        closeSocketLocked(1000, "Auth rotated")
        for (channel in channelsByTarget.values) {
          if (channel.closed) continue
          endHostSubscriptionLocked(channel)
          setPhaseLocked(channel, MediaViewPhase.CONNECTING)
        }
        reconnectAttempts = 0
        ensureConnectedLocked()
      } else {
        // Connect-then-swap: keep the live socket streaming while the successor opens.
        startAuthRotationLocked(nextHeader)
      }
    }
  }

  private fun buildRequest(auth: String): Request {
    val reqBuilder = Request.Builder().url(endpointUrl)
    if (auth.isNotEmpty()) reqBuilder.header("Authorization", auth)
    if (apiVersion.isNotEmpty()) {
      reqBuilder.header("x-opensteer-api-version", apiVersion)
      reqBuilder.header("x-opensteer-api-current", apiVersion)
    }
    return reqBuilder.build()
  }

  private fun startAuthRotationLocked(nextHeader: String) {
    cancelRotatingSocketLocked()
    if (channelsByTarget.isEmpty()) return
    val override = authRotationOverrideForTesting
    if (override != null) {
      rotatingAuthHeader = nextHeader
      override(nextHeader)
      return
    }
    val client = httpClient ?: return
    if (endpointUrl.isEmpty()) return
    rotatingAuthHeader = nextHeader
    rotatingSocket = client.newWebSocket(
      buildRequest(nextHeader),
      object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          scheduler.post(Runnable { promoteRotatingSocketLocked(webSocket) })
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
          val raw = bytes.toByteArray()
          scheduler.post(Runnable {
            if (socket !== webSocket) return@Runnable
            handleRecordLocked(raw)
          })
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          scheduler.post(Runnable {
            if (rotatingSocket === webSocket) {
              handleRotatingCloseLocked(webSocket, code, authRejected = code == 1008)
            } else {
              handleCloseLocked(webSocket, code, authRejected = code == 1008)
            }
          })
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          val httpCode = response?.code
          val authRejected = httpCode == 401 || httpCode == 403
          val code = if (authRejected) 1008 else 1006
          scheduler.post(Runnable {
            if (rotatingSocket === webSocket) {
              handleRotatingCloseLocked(webSocket, code, authRejected)
            } else {
              handleCloseLocked(webSocket, code, authRejected)
            }
          })
        }
      },
    )
  }

  private fun cancelRotationRetryLocked() {
    rotationRetryRunnable?.let { scheduler.removeCallbacks(it) }
    rotationRetryRunnable = null
  }

  private fun scheduleAuthRotationRetryLocked() {
    if (rotationRetryRunnable != null || updateRequired || !socketOpen || channelsByTarget.isEmpty() ||
      authHeader.isEmpty() || authHeader == openedAuthHeader || rotatingSocket != null
    ) {
      return
    }
    val delayMs = min(15_000L, 1_000L * (1L shl min(rotationRetryAttempts, 4)))
    rotationRetryAttempts += 1
    val r = Runnable {
      rotationRetryRunnable = null
      if (updateRequired || !socketOpen || channelsByTarget.isEmpty() ||
        authHeader.isEmpty() || authHeader == openedAuthHeader || rotatingSocket != null
      ) {
        return@Runnable
      }
      startAuthRotationLocked(authHeader)
    }
    rotationRetryRunnable = r
    scheduler.postDelayed(r, delayMs)
  }

  private fun cancelRotatingSocketLocked() {
    cancelRotationRetryLocked()
    rotatingSocket?.cancel()
    rotatingSocket = null
    rotatingAuthHeader = ""
  }

  private fun clearRotationLocked(channel: SharedChannel) {
    channel.rotating = false
    channel.rotationDeadlineRunnable?.let { scheduler.removeCallbacks(it) }
    channel.rotationDeadlineRunnable = null
  }

  private fun armRotationDeadlineLocked(channel: SharedChannel) {
    channel.rotationDeadlineRunnable?.let { scheduler.removeCallbacks(it) }
    val r = Runnable {
      channel.rotationDeadlineRunnable = null
      if (channel.closed || !channel.rotating) return@Runnable
      channel.rotating = false
      // No frame landed on the rotated socket in time: fall back to normal stale + watchdog recovery.
      markStaleLocked(channel)
      sendKeyRequestLocked(channel)
    }
    channel.rotationDeadlineRunnable = r
    scheduler.postDelayed(r, KEYFRAME_AFTER_MS)
  }

  /** Promotes an opened successor socket onto the live link without flashing `connecting`/`stale`. */
  internal fun promoteRotatedSubscriptionsLocked(nextAuthHeader: String) {
    if (channelsByTarget.isEmpty()) return
    cancelRotationRetryLocked()
    rotationRetryAttempts = 0
    openedAuthHeader = nextAuthHeader
    socketOpen = true
    reconnectAttempts = 0
    handles.clear()
    for (channel in channelsByTarget.values) {
      if (channel.closed) continue
      channel.resubscribeRunnable?.let { scheduler.removeCallbacks(it) }
      channel.resubscribeRunnable = null
      val keepLive = channel.phase == MediaViewPhase.LIVE &&
        channel.listeners.any { !it.closed && !it.stale }
      channel.handle = null
      channel.subscribedViewLongSide = null
      if (channelsByRequest[channel.requestId] === channel) {
        channelsByRequest.remove(channel.requestId)
      }
      channel.requestId = "and_sub_${nextRequestId++}"
      channelsByRequest[channel.requestId] = channel
      if (keepLive) {
        channel.rotating = true
        for (listener in channel.listeners) {
          if (listener.closed) continue
          listener.firstFrame = null
          listener.lastAck = null
        }
        armRotationDeadlineLocked(channel)
      } else {
        clearRotationLocked(channel)
        markStaleLocked(channel)
      }
      sendSubscribeLocked(channel)
    }
  }

  private fun promoteRotatingSocketLocked(ws: WebSocket) {
    if (rotatingSocket !== ws) return
    if (channelsByTarget.isEmpty()) return cancelRotatingSocketLocked()
    val newAuth = rotatingAuthHeader
    rotatingSocket = null
    rotatingAuthHeader = ""
    val oldSocket = socket
    socket = ws
    // Send SUBSCRIBE before closing the predecessor; Host's warm linger covers any TCP reorder.
    promoteRotatedSubscriptionsLocked(newAuth)
    oldSocket?.close(1000, "Auth rotated")
  }

  internal fun failAuthRotationLocked(failedAuth: String, code: Int, authRejected: Boolean) {
    if (code == MediaWireConstants.UPDATE_REQUIRED_CLOSE_CODE) {
      closeSocketLocked(MediaWireConstants.UPDATE_REQUIRED_CLOSE_CODE, "Update required")
      requireUpdateLocked()
      return
    }
    val isAuthExpired = authRejected || code == 1008
    if (isAuthExpired) {
      val hasNewerToken = authHeader.isNotEmpty() && authHeader != failedAuth
      closeSocketLocked(1008, "Auth rejected")
      for (channel in channelsByTarget.values) {
        if (channel.closed) continue
        channel.rotating = false
        endHostSubscriptionLocked(channel)
        if (hasNewerToken) {
          setPhaseLocked(channel, MediaViewPhase.CONNECTING)
        } else {
          setPhaseLocked(channel, MediaViewPhase.FAILED, "auth-expired")
        }
      }
      if (channelsByTarget.isNotEmpty()) {
        if (hasNewerToken) {
          reconnectAttempts = 0
          ensureConnectedLocked()
        } else {
          scheduleReconnectLocked(minDelayMs = 4_000L)
        }
      }
      return
    }
    rotatingAuthHeader = ""
    if (socket == null && !socketOpen && channelsByTarget.isNotEmpty()) {
      scheduleReconnectLocked()
    } else if (socketOpen && channelsByTarget.isNotEmpty() && authHeader.isNotEmpty() && authHeader != openedAuthHeader) {
      scheduleAuthRotationRetryLocked()
    }
  }

  private fun handleRotatingCloseLocked(ws: WebSocket, code: Int, authRejected: Boolean) {
    if (rotatingSocket !== ws) return
    val failedAuth = rotatingAuthHeader
    rotatingSocket = null
    rotatingAuthHeader = ""
    failAuthRotationLocked(failedAuth, code, authRejected)
  }

  fun subscribeLocked(
    authHeader: String,
    target: MediaSubscribeTarget,
    mode: String,
    viewLongSide: Int,
    callbacks: MediaSubscriptionCallbacks,
    outerToken: AsyncSubscriptionHandle? = null,
  ): MediaSubscriptionToken {
    if (outerToken != null && outerToken.isCancelled()) {
      reconcileIdleLocked()
      return outerToken
    }
    cancelIdleCloseLocked()
    updateAuthHeaderLocked(authHeader, subscribing = true)
    val clamped = max(128, min(4096, viewLongSide))

    val existing = channelsByTarget[target]
    if (existing != null && !existing.closed) {
      val handle = ListenerHandle(this, existing, mode, clamped, callbacks)
      beforeBindOverrideForTesting?.invoke()
      if (outerToken != null && !outerToken.bindLocked(this, handle)) {
        reconcileIdleLocked()
        return outerToken
      }
      val exposedToken: MediaSubscriptionToken = outerToken ?: handle
      callbacks.onAttached(exposedToken)
      existing.listeners.add(handle)
      val (modeChanged, _) = existing.recomputeDemand()
      publishLocked(handle)
      syncWatchdogLocked(handle)
      existing.handle?.config?.let { callbacks.onConfig(it) }
      existing.handle?.poster?.let { (header, payload) -> callbacks.onPoster(header, payload) }

      if (existing.phase == MediaViewPhase.FAILED && !updateRequired) {
        // A view joining a failed subscription is a Retry: ask the Host again.
        retryLocked(existing)
      } else if (socketOpen) {
        if (modeChanged) {
          resubscribeInPlaceLocked(existing)
        } else {
          syncRateLocked(existing.handle)
          // The joining view has no reference picture: one keyframe paints it.
          if (existing.phase == MediaViewPhase.LIVE) sendKeyRequestLocked(existing)
        }
      } else if (!updateRequired) {
        ensureConnectedLocked()
      }
      outerToken?.flushPendingPreAttachLocked()
      return exposedToken
    }

    val requestId = "and_sub_${nextRequestId++}"
    val channel = SharedChannel(target, requestId, mode, clamped)
    if (updateRequired) {
      channel.phase = MediaViewPhase.FAILED
      channel.reason = UPDATE_REQUIRED_REASON
    }
    val handle = ListenerHandle(this, channel, mode, clamped, callbacks)
    beforeBindOverrideForTesting?.invoke()
    if (outerToken != null && !outerToken.bindLocked(this, handle)) {
      reconcileIdleLocked()
      return outerToken
    }
    val exposedToken: MediaSubscriptionToken = outerToken ?: handle
    callbacks.onAttached(exposedToken)
    channel.listeners.add(handle)
    channelsByTarget[target] = channel
    channelsByRequest[requestId] = channel
    publishLocked(handle)
    syncWatchdogLocked(handle)

    if (!updateRequired) {
      ensureConnectedLocked()
      if (socketOpen) sendSubscribeLocked(channel)
    }
    outerToken?.flushPendingPreAttachLocked()
    return exposedToken
  }

  private fun scheduleProgressDrain(handle: ListenerHandle) {
    scheduler.post(Runnable { drainPendingProgressLocked(handle) })
  }

  /** Drains coalesced decoded/released progress for one listener and emits at most one cumulative ACK. */
  private fun drainPendingProgressLocked(handle: ListenerHandle) {
    val (decodedHeaders, releasedHeaders) = handle.takePendingProgress()
    applyCoalescedProgressLocked(handle, decodedHeaders, releasedHeaders)
  }

  internal fun applyCoalescedProgressLocked(
    handle: ListenerHandle,
    decoded: List<MediaFrameHeader>,
    released: List<MediaFrameHeader>,
  ) {
    if (decoded.isEmpty() && released.isEmpty()) return
    var changed = false
    for (header in decoded) {
      if (applyProgressLocked(handle, header, decoded = true)) changed = true
    }
    for (header in released) {
      if (applyProgressLocked(handle, header, decoded = false)) changed = true
    }
    if (changed) flushAckLocked(handle.channel.handle)
  }

  /** Records a view's progress on a delivered frame; returns true if cumulative ACK may advance. */
  private fun applyProgressLocked(handle: ListenerHandle, header: MediaFrameHeader, decoded: Boolean): Boolean {
    val channel = handle.channel
    val first = handle.firstFrame ?: return false
    if (handle.closed || channel.closed || header.stream != first.stream || header.stream != channel.stream ||
      !first.precedes(header.epoch, header.sequence)
    ) {
      return false
    }
    if (decoded) {
      clearRotationLocked(channel)
      if (handle.stale) {
        handle.stale = false
        handle.noPicture = false
        syncWatchdogLocked(handle)
        publishLocked(handle)
      }
    }
    if (handle.lastAck?.precedes(header.epoch, header.sequence) != false) {
      handle.lastAck = FramePosition(header.stream, header.epoch, header.sequence)
      return true
    }
    return false
  }

  /** Acknowledge the common decoder progress once, including across distinct requests. */
  private fun flushAckLocked(handle: StreamHandle?) {
    if (!socketOpen || handle == null) return
    var earliest: FramePosition? = null
    for (channel in handle.channels) {
      for (listener in channel.listeners) {
        if (listener.firstFrame == null) continue
        val ack = listener.lastAck ?: return
        if (earliest?.precedes(ack.epoch, ack.sequence) != true) earliest = ack
      }
    }
    val ack = earliest ?: return
    val acknowledged = handle.acknowledged
    if (acknowledged != null && ack.precedes(acknowledged.epoch, acknowledged.sequence)) return
    handle.acknowledged = ack
    sendBinaryLocked(MediaWire.encodeAck(handle.stream, ack.epoch, ack.sequence))
  }

  private fun syncRateLocked(handle: StreamHandle?) {
    if (!socketOpen || handle == null) return
    val consumers = handle.channels.flatMap { it.listeners }
    val controls = consumers.filter { it.mode == "control" }
    val largest = (controls.ifEmpty { consumers }).maxOfOrNull { it.targetLongSide } ?: return
    val next = max(256, largest)
    if (next == handle.sentViewLongSide) return
    handle.sentViewLongSide = next
    sendBinaryLocked(MediaWire.encodeRate(handle.stream, 0L, 0L, next))
  }

  private fun requestKeyframe(handle: ListenerHandle) {
    scheduler.post(Runnable { requestKeyframeLocked(handle) })
  }

  internal fun requestKeyframeLocked(handle: ListenerHandle) {
    if (!handle.closed && !handle.channel.closed) sendKeyRequestLocked(handle.channel)
  }

  private fun sendKeyRequestLocked(channel: SharedChannel) {
    val handle = channel.handle ?: return
    if (socketOpen && channel.phase != MediaViewPhase.PROTECTED) {
      sendBinaryLocked(MediaWire.encodeKeyReq(handle.stream, handle.config?.epoch ?: 0L))
    }
  }

  private fun setViewLongSide(handle: ListenerHandle, longSide: Int) {
    scheduler.post(Runnable { setViewLongSideLocked(handle, longSide) })
  }

  internal fun setViewLongSideLocked(handle: ListenerHandle, longSide: Int) {
    val clamped = max(128, min(4096, longSide))
    if (handle.closed || handle.channel.closed || handle.targetLongSide == clamped) return
    handle.targetLongSide = clamped
    handle.channel.recomputeDemand()
    syncRateLocked(handle.channel.handle)
  }

  internal fun unsubscribeTokenLocked(token: MediaSubscriptionToken) {
    val handle = token as? ListenerHandle ?: return
    unsubscribeLocked(handle)
  }

  private fun unsubscribe(handle: ListenerHandle) {
    scheduler.post(Runnable { unsubscribeLocked(handle) })
  }

  private fun unsubscribeLocked(handle: ListenerHandle) {
    if (handle.closed) return
    handle.closed = true
    disarmWatchdogLocked(handle)
    val channel = handle.channel
    if (channel.closed) return
    channel.listeners.removeAll { it === handle || it.closed }

    if (channel.listeners.isNotEmpty()) {
      val (modeChanged, _) = channel.recomputeDemand()
      if (modeChanged && !updateRequired && socketOpen) {
        resubscribeInPlaceLocked(channel)
      } else {
        syncRateLocked(channel.handle)
        flushAckLocked(channel.handle)
      }
      return
    }

    // Last listener left: tear down this shared server subscription safely.
    channel.closed = true
    channel.resubscribeRunnable?.let { scheduler.removeCallbacks(it) }
    channel.resubscribeRunnable = null
    if (channelsByTarget[channel.target] === channel) {
      channelsByTarget.remove(channel.target)
    }
    if (channelsByRequest[channel.requestId] === channel) {
      channelsByRequest.remove(channel.requestId)
    }
    sendUnsubscribeLocked(channel)
    endHostSubscriptionLocked(channel)
    reconcileIdleLocked()
  }

  private fun reconcileIdleLocked() {
    if (channelsByTarget.isNotEmpty()) return
    // Only a primary authenticated with the current token may linger.
    if (socket != null && !updateRequired && authHeader == openedAuthHeader) {
      cancelRotatingSocketLocked()
      scheduleIdleCloseLocked()
    } else {
      cancelIdleCloseLocked()
      closeSocketLocked(1000, "Idle")
      onEmpty(this)
    }
  }

  private fun cancelIdleCloseLocked() {
    idleCloseRunnable?.let { scheduler.removeCallbacks(it) }
    idleCloseRunnable = null
  }

  private fun scheduleIdleCloseLocked() {
    cancelIdleCloseLocked()
    val r = Runnable {
      idleCloseRunnable = null
      if (channelsByTarget.isEmpty()) {
        closeSocketLocked(1000, "Idle")
        onEmpty(this)
      }
    }
    idleCloseRunnable = r
    scheduler.postDelayed(r, IDLE_DISCONNECT_MS)
  }

  private fun ensureConnectedLocked() {
    val client = httpClient ?: return
    if (updateRequired || socket != null || endpointUrl.isEmpty()) return
    reconnectRunnable?.let { scheduler.removeCallbacks(it) }
    reconnectRunnable = null

    openedAuthHeader = authHeader
    lateinit var ws: WebSocket
    ws = client.newWebSocket(
      buildRequest(authHeader),
      object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          scheduler.post(Runnable {
            if (socket !== webSocket) return@Runnable
            socketOpen = true
            reconnectAttempts = 0
            for (channel in channelsByTarget.values) {
              if (!channel.closed) {
                channel.resubscribeRunnable?.let { scheduler.removeCallbacks(it) }
                channel.resubscribeRunnable = null
                sendSubscribeLocked(channel)
              }
            }
          })
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
          val raw = bytes.toByteArray()
          scheduler.post(Runnable {
            if (socket !== webSocket) return@Runnable
            handleRecordLocked(raw)
          })
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          scheduler.post(Runnable { handleCloseLocked(webSocket, code, authRejected = code == 1008) })
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          val httpCode = response?.code
          val authRejected = httpCode == 401 || httpCode == 403
          scheduler.post(Runnable {
            handleCloseLocked(webSocket, if (authRejected) 1008 else 1006, authRejected)
          })
        }
      },
    )
    socket = ws
    socketOpen = false
  }

  private fun handleCloseLocked(ws: WebSocket, code: Int, authRejected: Boolean) {
    if (socket !== ws) return
    cancelRotationRetryLocked()
    socket = null
    socketOpen = false
    handles.clear()

    if (channelsByTarget.isEmpty()) {
      cancelRotatingSocketLocked()
      cancelIdleCloseLocked()
      onEmpty(this)
      return
    }
    if (code == MediaWireConstants.UPDATE_REQUIRED_CLOSE_CODE) {
      cancelRotatingSocketLocked()
      requireUpdateLocked()
      return
    }

    val rotationInFlight = rotatingSocket != null && rotatingAuthHeader == authHeader
    val isAuthExpired = authRejected || code == 1008
    val hasFreshToken = isAuthExpired && authHeader.isNotEmpty() && authHeader != openedAuthHeader
    for (channel in channelsByTarget.values) {
      if (channel.closed) continue
      channel.rotating = false
      endHostSubscriptionLocked(channel)
      if (isAuthExpired && !hasFreshToken && !rotationInFlight) {
        setPhaseLocked(channel, MediaViewPhase.FAILED, "auth-expired")
      } else {
        setPhaseLocked(channel, MediaViewPhase.CONNECTING)
      }
    }

    if (!rotationInFlight) {
      if (hasFreshToken) {
        reconnectAttempts = 0
        ensureConnectedLocked()
      } else {
        scheduleReconnectLocked(minDelayMs = if (isAuthExpired) 4_000L else 0L)
      }
    }
  }

  private fun requireUpdateLocked() {
    updateRequired = true
    for (channel in channelsByTarget.values) {
      if (channel.closed) continue
      channel.resubscribeRunnable?.let { scheduler.removeCallbacks(it) }
      channel.resubscribeRunnable = null
      endHostSubscriptionLocked(channel)
      setPhaseLocked(channel, MediaViewPhase.FAILED, UPDATE_REQUIRED_REASON)
    }
  }

  private fun scheduleReconnectLocked(minDelayMs: Long = 0L) {
    if (reconnectRunnable != null || updateRequired || channelsByTarget.isEmpty()) return
    val backoffMs = min(4_000L, 250L * (1 shl min(reconnectAttempts, 4)))
    val delayMs = max(minDelayMs, backoffMs)
    reconnectAttempts += 1
    val r = Runnable {
      reconnectRunnable = null
      if (channelsByTarget.isNotEmpty()) ensureConnectedLocked()
    }
    reconnectRunnable = r
    scheduler.postDelayed(r, delayMs)
  }

  private fun closeSocketLocked(code: Int, reason: String) {
    cancelRotatingSocketLocked()
    reconnectRunnable?.let { scheduler.removeCallbacks(it) }
    reconnectRunnable = null
    socketOpen = false
    socket?.close(code, reason)
    socket = null
    handles.clear()
  }

  /** Asks the Host again for a subscription it reported failed. */
  private fun retryLocked(channel: SharedChannel) {
    for (listener in channel.listeners) listener.noPicture = false
    setPhaseLocked(channel, MediaViewPhase.CONNECTING)
    if (socketOpen) resubscribeInPlaceLocked(channel) else ensureConnectedLocked()
  }

  private fun resubscribeInPlaceLocked(channel: SharedChannel) {
    channel.resubscribeRunnable?.let { scheduler.removeCallbacks(it) }
    channel.resubscribeRunnable = null
    if (channelsByRequest[channel.requestId] === channel) {
      channelsByRequest.remove(channel.requestId)
    }
    sendUnsubscribeLocked(channel)
    endHostSubscriptionLocked(channel)
    channel.requestId = "and_sub_${nextRequestId++}"
    channelsByRequest[channel.requestId] = channel
    sendSubscribeLocked(channel)
  }

  private fun sendSubscribeLocked(channel: SharedChannel) {
    channel.subscribedViewLongSide = channel.viewLongSide
    sendBinaryLocked(
      MediaWire.encodeSubscribe(
        MediaSubscribeBody(
          requestId = channel.requestId,
          target = channel.target,
          mode = channel.mode,
          maxLongSide = maxLongSide,
          viewLongSide = channel.viewLongSide,
        ),
      ),
    )
  }

  private fun sendBinaryLocked(bytes: ByteArray) {
    val override = sendOverrideForTesting
    if (override != null) {
      if (socketOpen) override(bytes)
      return
    }
    val ws = socket
    if (socketOpen && ws != null) {
      ws.send(bytes.toByteString())
    }
  }

  private fun scheduleResubscribeLocked(channel: SharedChannel) {
    if (channel.resubscribeRunnable != null || channel.closed || updateRequired) return
    val delayMs = min(4_000L, 250L * (1 shl min(channel.resubscribeAttempts, 4)))
    channel.resubscribeAttempts += 1
    val r = Runnable {
      channel.resubscribeRunnable = null
      if (channel.closed || updateRequired) return@Runnable
      if (socketOpen) resubscribeInPlaceLocked(channel) else ensureConnectedLocked()
    }
    channel.resubscribeRunnable = r
    scheduler.postDelayed(r, delayMs)
  }

  private fun sendUnsubscribeLocked(channel: SharedChannel) {
    if (socketOpen && channel.subscribedViewLongSide != null) {
      sendBinaryLocked(MediaWire.encodeUnsubscribe(channel.stream, channel.requestId))
    }
  }

  private fun detachLocked(channel: SharedChannel) {
    val handle = channel.handle ?: return
    channel.handle = null
    handle.channels.remove(channel)
    if (handles[handle.stream] !== handle) return
    if (handle.channels.isEmpty()) {
      handles.remove(handle.stream)
    } else {
      flushAckLocked(handle)
      syncRateLocked(handle)
    }
  }

  /** The channel's Host subscription ended: it subscribes again before it shows anything new. */
  private fun endHostSubscriptionLocked(channel: SharedChannel) {
    clearRotationLocked(channel)
    detachLocked(channel)
    channel.subscribedViewLongSide = null
    markStaleLocked(channel)
  }

  /** A Host subscription began or ended: every view is stale until it decodes one of its frames. */
  private fun markStaleLocked(channel: SharedChannel, publish: Boolean = true) {
    for (listener in channel.listeners) {
      if (listener.closed) continue
      listener.firstFrame = null
      listener.lastAck = null
      if (!listener.stale) {
        listener.stale = true
        if (publish) {
          syncWatchdogLocked(listener)
          publishLocked(listener)
        }
      }
    }
  }

  private fun setPhaseLocked(channel: SharedChannel, phase: MediaViewPhase, reason: String? = null) {
    val recovered = phase == MediaViewPhase.PROTECTED || (channel.phase == MediaViewPhase.FAILED && phase != MediaViewPhase.FAILED)
    channel.phase = phase
    channel.reason = if (phase == MediaViewPhase.FAILED || phase == MediaViewPhase.PROTECTED) reason else null
    for (listener in channel.listeners) {
      if (listener.closed) continue
      // Once the Host has spoken again after a failure, the 6 s watchdog starts afresh.
      if (recovered) listener.noPicture = false
      syncWatchdogLocked(listener)
      publishLocked(listener)
    }
  }

  private fun publishLocked(handle: ListenerHandle) {
    if (handle.closed) return
    val channel = handle.channel
    val next = when {
      channel.phase == MediaViewPhase.PROTECTED -> MediaViewState(MediaViewPhase.PROTECTED, channel.reason, true)
      channel.phase == MediaViewPhase.FAILED ->
        MediaViewState(MediaViewPhase.FAILED, channel.reason ?: "failed", handle.stale)
      handle.noPicture -> MediaViewState(MediaViewPhase.FAILED, "no-picture", handle.stale)
      else -> MediaViewState(channel.phase, null, handle.stale)
    }
    if (next == handle.emitted) return
    handle.emitted = next
    handle.callbacks.onState(next)
  }

  /** Runs the first-picture watchdog only while a view is stale and the Host has not said it failed. */
  private fun syncWatchdogLocked(handle: ListenerHandle) {
    val wanted = !handle.closed && handle.stale && !handle.noPicture && handle.channel.phase != MediaViewPhase.FAILED &&
      handle.channel.phase != MediaViewPhase.PROTECTED
    if (!wanted) {
      disarmWatchdogLocked(handle)
      return
    }
    if (handle.watchdog.isNotEmpty()) return
    val keyframe = Runnable { sendKeyRequestLocked(handle.channel) }
    val fail = Runnable {
      handle.watchdog = emptyList()
      handle.noPicture = true
      publishLocked(handle)
    }
    handle.watchdog = listOf(keyframe, fail)
    scheduler.postDelayed(keyframe, KEYFRAME_AFTER_MS)
    scheduler.postDelayed(fail, NO_PICTURE_AFTER_MS)
  }

  private fun disarmWatchdogLocked(handle: ListenerHandle) {
    for (runnable in handle.watchdog) scheduler.removeCallbacks(runnable)
    handle.watchdog = emptyList()
  }

  internal fun handleRecordLocked(raw: ByteArray) {
    val record = try {
      MediaWire.decode(raw)
    } catch (_: MediaWireVersionException) {
      closeSocketLocked(MediaWireConstants.UPDATE_REQUIRED_CLOSE_CODE, "Unsupported media wire version")
      requireUpdateLocked()
      return
    } catch (_: Throwable) {
      return
    }

    when (record) {
      is MediaWireRecord.Frame -> {
        val handle = handles[record.header.stream] ?: return
        if (handle.state?.state == "protected") return
        for (channel in handle.channels) {
          for (listener in channel.listeners) {
            if (listener.firstFrame == null) {
              listener.firstFrame = FramePosition(record.header.stream, record.header.epoch, record.header.sequence)
            }
            listener.callbacks.onFrame(record.header, record.payload)
          }
        }
      }
      is MediaWireRecord.Poster -> {
        val handle = handles[record.header.stream] ?: return
        if (handle.state?.state == "protected") return
        handle.poster = Pair(record.header, record.payload)
        for (channel in handle.channels) {
          for (listener in channel.listeners) listener.callbacks.onPoster(record.header, record.payload)
        }
      }
      is MediaWireRecord.Open -> {
        val channel = record.body.requestId?.let { channelsByRequest[it] } ?: return
        val subscribedSize = channel.subscribedViewLongSide ?: return
        if (channel.stream == record.stream) return
        detachLocked(channel)
        if (!channel.rotating) {
          markStaleLocked(channel)
        }
        channel.resubscribeAttempts = 0
        val alias = handles[record.stream]
        val handle = alias ?: StreamHandle(record.stream, subscribedSize)
        handle.channels.add(channel)
        handles[record.stream] = handle
        channel.handle = handle
        handle.state?.let { applyStateLocked(channel, it) }
        for (listener in channel.listeners) {
          handle.config?.let { listener.callbacks.onConfig(it) }
          handle.poster?.let { (header, payload) -> listener.callbacks.onPoster(header, payload) }
        }
        syncRateLocked(handle)
        if (alias != null && channel.phase == MediaViewPhase.LIVE) sendKeyRequestLocked(channel)
      }
      is MediaWireRecord.Config -> {
        val handle = handles[record.stream] ?: return
        handle.config = record.body
        for (channel in handle.channels) {
          for (listener in channel.listeners) listener.callbacks.onConfig(record.body)
        }
      }
      is MediaWireRecord.State -> {
        val handle = handles[record.stream] ?: return
        handle.state = record.body
        if (record.body.state == "protected") handle.poster = null
        for (channel in handle.channels) applyStateLocked(channel, record.body)
      }
      is MediaWireRecord.Close -> {
        val requestId = record.body.requestId
        val channels = if (requestId != null) listOfNotNull(channelsByRequest[requestId])
          else handles[record.stream]?.channels?.toList().orEmpty()
        for (channel in channels) {
          endHostSubscriptionLocked(channel)
          if (record.body.tryAgain == true && !updateRequired) {
            setPhaseLocked(channel, MediaViewPhase.CONNECTING)
            scheduleResubscribeLocked(channel)
          } else {
            setPhaseLocked(channel, MediaViewPhase.FAILED, record.body.reason ?: "closed")
          }
        }
      }
      else -> Unit
    }
  }

  private fun applyStateLocked(channel: SharedChannel, body: MediaStateBody) {
    when (body.state) {
      "starting" -> if (!channel.rotating) setPhaseLocked(channel, MediaViewPhase.CONNECTING)
      "live" -> setPhaseLocked(channel, MediaViewPhase.LIVE)
      "asleep" -> {
        clearRotationLocked(channel)
        setPhaseLocked(channel, MediaViewPhase.FAILED, "asleep")
      }
      "protected" -> {
        clearRotationLocked(channel)
        markStaleLocked(channel, publish = false)
        setPhaseLocked(channel, MediaViewPhase.PROTECTED, body.reason)
      }
      else -> {
        clearRotationLocked(channel)
        setPhaseLocked(channel, MediaViewPhase.FAILED, body.reason ?: body.state)
      }
    }
  }

  private companion object {
    const val KEYFRAME_AFTER_MS = 1_000L
    const val NO_PICTURE_AFTER_MS = 6_000L
    const val IDLE_DISCONNECT_MS = 15_000L
    const val UPDATE_REQUIRED_REASON = "update-required"
  }
}
