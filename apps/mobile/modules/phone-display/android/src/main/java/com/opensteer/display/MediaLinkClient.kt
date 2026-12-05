package com.opensteer.display

import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Handler
import android.os.HandlerThread
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.util.concurrent.TimeUnit
import kotlin.math.max
import kotlin.math.min

enum class MediaViewPhase(val value: String) {
  CONNECTING("connecting"),
  LIVE("live"),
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
  fun onState(state: MediaViewState)
  fun onConfig(config: MediaConfigBody)
  fun onFrame(header: MediaFrameHeader, payload: ByteArray)
  fun onPoster(header: MediaPosterHeader, payload: ByteArray)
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
  private data class PoolKey(val url: String, val apiVersion: String)

  private val thread = HandlerThread("opensteer-media-link").apply { start() }
  private val handler = Handler(thread.looper)
  private val httpClient = OkHttpClient.Builder()
    .pingInterval(20, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .build()

  private val clients = HashMap<PoolKey, NativeMediaLinkClient>()

  fun updateAuthHeader(endpointUrl: String, apiVersion: String, authHeader: String) {
    val key = PoolKey(endpointUrl, apiVersion)
    handler.post {
      clients[key]?.updateAuthHeaderLocked(authHeader)
    }
  }

  fun subscribe(
    endpointUrl: String,
    authHeader: String,
    apiVersion: String,
    sessionId: String,
    surfaceId: String,
    mode: String,
    viewLongSide: Int,
    callbacks: MediaSubscriptionCallbacks,
  ): MediaSubscriptionToken {
    val key = PoolKey(endpointUrl, apiVersion)
    var token: MediaSubscriptionToken? = null
    val latch = java.util.concurrent.CountDownLatch(1)
    handler.post {
      val existing = clients[key]
      val client = if (existing != null) {
        existing.updateAuthHeaderLocked(authHeader)
        existing
      } else {
        NativeMediaLinkClient(
          httpClient = httpClient,
          scheduler = HandlerMediaLinkScheduler(handler),
          endpointUrl = endpointUrl,
          initialAuthHeader = authHeader,
          apiVersion = apiVersion,
          maxLongSide = maxDecodableLongSide,
          onEmpty = { empty ->
            if (clients[key] === empty) clients.remove(key)
          },
        ).also { clients[key] = it }
      }
      token = client.subscribeLocked(sessionId, surfaceId, mode, viewLongSide, callbacks)
      latch.countDown()
    }
    latch.await()
    return token!!
  }
}

internal class NativeMediaLinkClient(
  private val httpClient: OkHttpClient?,
  private val scheduler: MediaLinkScheduler,
  private val endpointUrl: String,
  initialAuthHeader: String,
  private val apiVersion: String,
  /** The largest picture this device decodes, sent as `SUBSCRIBE.maxLongSide`. */
  private val maxLongSide: Int,
  private val onEmpty: (NativeMediaLinkClient) -> Unit,
) {
  private data class TargetKey(val sessionId: String, val surfaceId: String)

  private data class FramePosition(val stream: Long, val epoch: Long, val sequence: Long) {
    fun precedes(epoch: Long, sequence: Long): Boolean =
      this.epoch < epoch || (this.epoch == epoch && this.sequence <= sequence)
  }

  private class ListenerHandle(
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
    var lastAck: Pair<Long, Long>? = null
    var emitted: MediaViewState? = null

    override fun decoded(header: MediaFrameHeader) = owner.decoded(this, header)
    override fun requestKeyframe() = owner.requestKeyframe(this)
    override fun setViewLongSide(longSide: Int) = owner.setViewLongSide(this, longSide)
    override fun unsubscribe() = owner.unsubscribe(this)
  }

  private class SharedChannel(
    val targetKey: TargetKey,
    var requestId: String,
    val sessionId: String,
    val surfaceId: String,
    var mode: String,
    var viewLongSide: Int,
  ) {
    var stream: Long? = null
    var phase: MediaViewPhase = MediaViewPhase.CONNECTING
    var reason: String? = null
    var lastConfig: MediaConfigBody? = null
    var lastPosterHeader: MediaPosterHeader? = null
    var lastPosterPayload: ByteArray? = null
    var resubscribeRunnable: Runnable? = null
    var resubscribeAttempts: Int = 0
    val listeners = ArrayList<ListenerHandle>()
    var closed: Boolean = false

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
  internal var socketOpen = false
  internal var sendOverrideForTesting: ((ByteArray) -> Unit)? = null
  private var updateRequired = false
  private var nextRequestId = 1L
  private var reconnectAttempts = 0
  private var reconnectRunnable: Runnable? = null
  private val channelsByTarget = HashMap<TargetKey, SharedChannel>()
  private val channelsByRequest = HashMap<String, SharedChannel>()
  private val channelsByStream = HashMap<Long, SharedChannel>()

  fun updateAuthHeaderLocked(nextHeader: String) {
    val changed = nextHeader != authHeader
    authHeader = nextHeader
    if (!changed || updateRequired || channelsByTarget.isEmpty()) return
    if (socket == null) {
      // Disconnected/waiting after auth expiry: reconnect right away with the fresh token.
      reconnectRunnable?.let { scheduler.removeCallbacks(it) }
      reconnectRunnable = null
      reconnectAttempts = 0
      ensureConnectedLocked()
    } else if (nextHeader.isNotEmpty() && nextHeader != openedAuthHeader) {
      // Rotate onto the refreshed bearer token before the old socket hits the Host's expiry close.
      closeSocketLocked(1000, "Auth rotated")
      for (channel in channelsByTarget.values) {
        if (channel.closed) continue
        endHostSubscriptionLocked(channel)
        setPhaseLocked(channel, MediaViewPhase.CONNECTING)
      }
      reconnectAttempts = 0
      ensureConnectedLocked()
    }
  }

  fun subscribeLocked(
    sessionId: String,
    surfaceId: String,
    mode: String,
    viewLongSide: Int,
    callbacks: MediaSubscriptionCallbacks,
  ): MediaSubscriptionToken {
    val clamped = max(128, min(4096, viewLongSide))
    val targetKey = TargetKey(sessionId, surfaceId)

    val existing = channelsByTarget[targetKey]
    if (existing != null && !existing.closed) {
      val handle = ListenerHandle(this, existing, mode, clamped, callbacks)
      existing.listeners.add(handle)
      val (modeChanged, viewChanged) = existing.recomputeDemand()
      publishLocked(handle)
      syncWatchdogLocked(handle)
      existing.lastConfig?.let { callbacks.onConfig(it) }
      val posterHeader = existing.lastPosterHeader
      val posterPayload = existing.lastPosterPayload
      if (posterHeader != null && posterPayload != null) {
        callbacks.onPoster(posterHeader, posterPayload)
      }

      val stream = existing.stream
      if (existing.phase == MediaViewPhase.FAILED && !updateRequired) {
        // A view joining a failed subscription is a Retry: ask the Host again.
        retryLocked(existing)
      } else if (socketOpen) {
        if (modeChanged) {
          resubscribeInPlaceLocked(existing)
        } else if (stream != null) {
          if (viewChanged) {
            sendBinaryLocked(MediaWire.encodeRate(stream, 0L, 0L, existing.viewLongSide))
          }
          // The joining view has no reference picture: one keyframe paints it.
          if (existing.phase == MediaViewPhase.LIVE) {
            sendBinaryLocked(MediaWire.encodeKeyReq(stream, existing.lastConfig?.epoch ?: 0L))
          }
        }
      } else if (!updateRequired) {
        ensureConnectedLocked()
      }
      return handle
    }

    val requestId = "and_sub_${nextRequestId++}"
    val channel = SharedChannel(targetKey, requestId, sessionId, surfaceId, mode, clamped)
    if (updateRequired) {
      channel.phase = MediaViewPhase.FAILED
      channel.reason = UPDATE_REQUIRED_REASON
    }
    val handle = ListenerHandle(this, channel, mode, clamped, callbacks)
    channel.listeners.add(handle)
    channelsByTarget[targetKey] = channel
    channelsByRequest[requestId] = channel
    publishLocked(handle)
    syncWatchdogLocked(handle)

    if (!updateRequired) {
      ensureConnectedLocked()
      if (socketOpen) sendSubscribeLocked(channel)
    }
    return handle
  }

  private fun decoded(handle: ListenerHandle, header: MediaFrameHeader) {
    scheduler.post(Runnable { decodedLocked(handle, header) })
  }

  private fun decodedLocked(handle: ListenerHandle, header: MediaFrameHeader) {
    val channel = handle.channel
    val first = handle.firstFrame ?: return
    if (handle.closed || channel.closed || header.stream != first.stream || header.stream != channel.stream ||
      !first.precedes(header.epoch, header.sequence)
    ) {
      return
    }
    if (handle.stale) {
      handle.stale = false
      handle.noPicture = false
      syncWatchdogLocked(handle)
      publishLocked(handle)
    }
    handle.lastAck = Pair(header.epoch, header.sequence)
    flushAckLocked(channel)
  }

  /** ACKs the oldest picture any view has decoded, so a fast thumbnail never outruns the viewport. */
  private fun flushAckLocked(channel: SharedChannel) {
    val stream = channel.stream ?: return
    if (!socketOpen) return
    var minAck: Pair<Long, Long>? = null
    for (listener in channel.listeners) {
      val ack = listener.lastAck ?: continue
      if (listener.closed) continue
      val current = minAck
      if (current == null || ack.first < current.first || (ack.first == current.first && ack.second < current.second)) {
        minAck = ack
      }
    }
    minAck?.let { sendBinaryLocked(MediaWire.encodeAck(stream, it.first, it.second)) }
  }

  private fun requestKeyframe(handle: ListenerHandle) {
    scheduler.post(Runnable {
      if (!handle.closed && !handle.channel.closed) sendKeyRequestLocked(handle.channel)
    })
  }

  private fun sendKeyRequestLocked(channel: SharedChannel) {
    val stream = channel.stream ?: return
    if (socketOpen) sendBinaryLocked(MediaWire.encodeKeyReq(stream, channel.lastConfig?.epoch ?: 0L))
  }

  private fun setViewLongSide(handle: ListenerHandle, longSide: Int) {
    val clamped = max(128, min(4096, longSide))
    scheduler.post(Runnable {
      if (handle.closed || handle.channel.closed || handle.targetLongSide == clamped) return@Runnable
      handle.targetLongSide = clamped
      val (_, viewChanged) = handle.channel.recomputeDemand()
      val stream = handle.channel.stream
      if (viewChanged && socketOpen && stream != null) {
        sendBinaryLocked(MediaWire.encodeRate(stream, 0L, 0L, handle.channel.viewLongSide))
      }
    })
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
      val (modeChanged, viewChanged) = channel.recomputeDemand()
      val stream = channel.stream
      if (modeChanged && !updateRequired && socketOpen) {
        resubscribeInPlaceLocked(channel)
      } else {
        if (viewChanged && socketOpen && stream != null) {
          sendBinaryLocked(MediaWire.encodeRate(stream, 0L, 0L, channel.viewLongSide))
        }
        // Release any acknowledgement the departed view was holding back.
        flushAckLocked(channel)
      }
      return
    }

    // Last listener left: tear down this shared server subscription safely.
    channel.closed = true
    channel.resubscribeRunnable?.let { scheduler.removeCallbacks(it) }
    channel.resubscribeRunnable = null
    if (channelsByTarget[channel.targetKey] === channel) {
      channelsByTarget.remove(channel.targetKey)
    }
    if (channelsByRequest[channel.requestId] === channel) {
      channelsByRequest.remove(channel.requestId)
    }
    val stream = channel.stream
    if (stream != null && channelsByStream[stream] === channel) {
      channelsByStream.remove(stream)
    }
    if (socketOpen) {
      sendBinaryLocked(MediaWire.encodeUnsubscribe(stream, channel.requestId))
    }
    if (channelsByTarget.isEmpty()) {
      closeSocketLocked(1000, "Idle")
      onEmpty(this)
    }
  }

  private fun ensureConnectedLocked() {
    val client = httpClient ?: return
    if (updateRequired || socket != null || endpointUrl.isEmpty()) return
    reconnectRunnable?.let { scheduler.removeCallbacks(it) }
    reconnectRunnable = null

    val reqBuilder = Request.Builder().url(endpointUrl)
    openedAuthHeader = authHeader
    if (authHeader.isNotEmpty()) reqBuilder.header("Authorization", authHeader)
    if (apiVersion.isNotEmpty()) {
      reqBuilder.header("x-opensteer-api-version", apiVersion)
      reqBuilder.header("x-opensteer-api-current", apiVersion)
    }
    lateinit var ws: WebSocket
    ws = client.newWebSocket(
      reqBuilder.build(),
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
    socket = null
    socketOpen = false
    channelsByStream.clear()

    if (code == MediaWireConstants.UPDATE_REQUIRED_CLOSE_CODE) {
      requireUpdateLocked()
      return
    }

    val isAuthExpired = authRejected || code == 1008
    val hasFreshToken = isAuthExpired && authHeader.isNotEmpty() && authHeader != openedAuthHeader
    for (channel in channelsByTarget.values) {
      if (channel.closed) continue
      endHostSubscriptionLocked(channel)
      if (isAuthExpired && !hasFreshToken) {
        setPhaseLocked(channel, MediaViewPhase.FAILED, "auth-expired")
      } else {
        setPhaseLocked(channel, MediaViewPhase.CONNECTING)
      }
    }

    if (channelsByTarget.isNotEmpty()) {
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
    reconnectRunnable?.let { scheduler.removeCallbacks(it) }
    reconnectRunnable = null
    socketOpen = false
    socket?.close(code, reason)
    socket = null
    channelsByStream.clear()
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
    channel.requestId = "and_sub_${nextRequestId++}"
    channelsByRequest[channel.requestId] = channel
    sendSubscribeLocked(channel)
  }

  private fun sendSubscribeLocked(channel: SharedChannel) {
    sendBinaryLocked(
      MediaWire.encodeSubscribe(
        MediaSubscribeBody(
          requestId = channel.requestId,
          sessionId = channel.sessionId,
          surfaceId = channel.surfaceId,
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

  /** The channel's Host subscription ended: it subscribes again before it shows anything new. */
  private fun endHostSubscriptionLocked(channel: SharedChannel) {
    val stream = channel.stream
    if (stream != null && channelsByStream[stream] === channel) channelsByStream.remove(stream)
    channel.stream = null
    markStaleLocked(channel)
  }

  /** A Host subscription began or ended: every view is stale until it decodes one of its frames. */
  private fun markStaleLocked(channel: SharedChannel) {
    for (listener in channel.listeners) {
      if (listener.closed) continue
      listener.firstFrame = null
      listener.lastAck = null
      if (!listener.stale) {
        listener.stale = true
        syncWatchdogLocked(listener)
        publishLocked(listener)
      }
    }
  }

  private fun setPhaseLocked(channel: SharedChannel, phase: MediaViewPhase, reason: String? = null) {
    val recovered = channel.phase == MediaViewPhase.FAILED && phase != MediaViewPhase.FAILED
    channel.phase = phase
    channel.reason = if (phase == MediaViewPhase.FAILED) reason else null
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
    val wanted = !handle.closed && handle.stale && !handle.noPicture && handle.channel.phase != MediaViewPhase.FAILED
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
        val channel = channelsByStream[record.header.stream] ?: return
        if (channel.closed) return
        for (listener in channel.listeners) {
          if (listener.closed) continue
          if (listener.firstFrame == null) {
            listener.firstFrame = FramePosition(record.header.stream, record.header.epoch, record.header.sequence)
          }
          listener.callbacks.onFrame(record.header, record.payload)
        }
      }
      is MediaWireRecord.Poster -> {
        val channel = channelsByStream[record.header.stream] ?: return
        if (channel.closed) return
        channel.lastPosterHeader = record.header
        channel.lastPosterPayload = record.payload
        for (listener in channel.listeners) {
          if (!listener.closed) listener.callbacks.onPoster(record.header, record.payload)
        }
      }
      is MediaWireRecord.Open -> {
        val channel = record.body.requestId?.let { channelsByRequest[it] }
          ?: channelsByStream[record.stream]
          ?: return
        if (channel.closed) return
        channel.stream?.let { prev ->
          if (prev != record.stream && channelsByStream[prev] === channel) {
            channelsByStream.remove(prev)
          }
        }
        // Everything after OPEN belongs to this Host subscription; nothing before it counts.
        markStaleLocked(channel)
        channel.stream = record.stream
        channel.resubscribeAttempts = 0
        channelsByStream[record.stream] = channel
      }
      is MediaWireRecord.Config -> {
        val channel = channelsByStream[record.stream] ?: return
        if (channel.closed) return
        channel.lastConfig = record.body
        for (listener in channel.listeners) {
          if (!listener.closed) listener.callbacks.onConfig(record.body)
        }
      }
      is MediaWireRecord.State -> {
        val channel = channelsByStream[record.stream] ?: return
        if (channel.closed) return
        when (record.body.state) {
          "starting" -> setPhaseLocked(channel, MediaViewPhase.CONNECTING)
          "live" -> setPhaseLocked(channel, MediaViewPhase.LIVE)
          else -> setPhaseLocked(channel, MediaViewPhase.FAILED, record.body.reason ?: record.body.state)
        }
      }
      is MediaWireRecord.Close -> {
        val channel = if (record.stream > 0L) {
          channelsByStream[record.stream]
        } else {
          record.body.requestId?.let { channelsByRequest[it] }
        } ?: return
        if (channel.closed) return
        endHostSubscriptionLocked(channel)
        channel.lastConfig = null
        if (record.body.tryAgain == true && !updateRequired) {
          setPhaseLocked(channel, MediaViewPhase.CONNECTING)
          scheduleResubscribeLocked(channel)
        } else {
          setPhaseLocked(channel, MediaViewPhase.FAILED, record.body.reason ?: "closed")
        }
      }
      else -> Unit
    }
  }

  private companion object {
    const val KEYFRAME_AFTER_MS = 1_000L
    const val NO_PICTURE_AFTER_MS = 6_000L
    const val UPDATE_REQUIRED_REASON = "update-required"
  }
}
