package com.opensteer.display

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

interface MediaSubscriptionCallbacks {
  fun onStatus(status: String, reason: String?)
  fun onCaughtUp(epoch: Long) = Unit
  fun onConfig(config: MediaConfigBody)
  fun onReplayThrough(replay: MediaReplayThroughBody)
  fun onFrame(header: MediaFrameHeader, payload: ByteArray)
  fun onPoster(header: MediaPosterHeader, payload: ByteArray)
  fun onStreamReset() = Unit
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
  fun sendAck(epoch: Long, sequence: Long)
  fun requestKeyframe(epoch: Long)
  fun setMaxLongSide(maxLongSide: Int)
  fun clearHave()
  fun unsubscribe()
}

/**
 * Shared multiplexed `/v1/media` OkHttp WebSocket pool on Android.
 * Zero video/JPEG bytes ever cross the React Native JS bridge.
 *
 * Keyed by `(endpointUrl, apiVersion)` (NOT `authHeader`) so rotating a
 * short-lived Bearer access token updates the pooled link in place without
 * tearing down live subscriptions or dropping resume cursors.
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
    maxLongSide: Int,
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
          onEmpty = { empty ->
            if (clients[key] === empty) clients.remove(key)
          },
        ).also { clients[key] = it }
      }
      token = client.subscribeLocked(sessionId, surfaceId, mode, maxLongSide, callbacks)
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
  private val onEmpty: (NativeMediaLinkClient) -> Unit,
) {
  private data class TargetKey(val sessionId: String, val surfaceId: String)

  private class ListenerHandle(
    val owner: NativeMediaLinkClient,
    val channel: SharedChannel,
    val mode: String,
    var targetLongSide: Int,
    val callbacks: MediaSubscriptionCallbacks,
  ) : MediaSubscriptionToken {
    var closed: Boolean = false

    override fun sendAck(epoch: Long, sequence: Long) = owner.sendAck(this, epoch, sequence)
    override fun requestKeyframe(epoch: Long) = owner.requestKeyframe(this, epoch)
    override fun setMaxLongSide(maxLongSide: Int) = owner.setMaxLongSide(this, maxLongSide)
    override fun clearHave() = owner.clearHave(this)
    override fun unsubscribe() = owner.unsubscribe(this)
  }

  private class SharedChannel(
    val targetKey: TargetKey,
    var requestId: String,
    val sessionId: String,
    val surfaceId: String,
    var mode: String,
    var maxLongSide: Int,
  ) {
    var stream: Long? = null
    var instanceId: String? = null
    var have: MediaHaveCursor? = null
    var status: String = "connecting"
    var statusReason: String? = null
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
      val nextLongSide = max(256, if (hasControl) maxControlSide else maxAnySide)
      val modeChanged = nextMode != mode
      mode = nextMode
      val longSideChanged = nextLongSide != maxLongSide
      maxLongSide = nextLongSide
      return Pair(modeChanged, longSideChanged)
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
      // Proactively rotate onto the refreshed bearer token before the old socket hits
      // the Host's 10-minute expiry close, preserving `have` cursors for instant delta resume.
      closeSocketLocked(1000, "Auth rotated")
      for (channel in channelsByTarget.values) {
        if (!channel.closed) channel.stream = null
      }
      reconnectAttempts = 0
      ensureConnectedLocked()
    }
  }

  fun subscribeLocked(
    sessionId: String,
    surfaceId: String,
    mode: String,
    maxLongSide: Int,
    callbacks: MediaSubscriptionCallbacks,
  ): MediaSubscriptionToken {
    val clamped = max(128, min(4096, maxLongSide))
    val targetKey = TargetKey(sessionId, surfaceId)

    val existing = channelsByTarget[targetKey]
    if (existing != null && !existing.closed) {
      val handle = ListenerHandle(
        owner = this,
        channel = existing,
        mode = mode,
        targetLongSide = clamped,
        callbacks = callbacks,
      )
      existing.listeners.add(handle)
      val (modeChanged, longSideChanged) = existing.recomputeDemand()

      callbacks.onStatus(existing.status, existing.statusReason)
      existing.lastConfig?.let { callbacks.onConfig(it) }
      val posterHeader = existing.lastPosterHeader
      val posterPayload = existing.lastPosterPayload
      if (posterHeader != null && posterPayload != null) {
        callbacks.onPoster(posterHeader, posterPayload)
      }

      if (!updateRequired && socketOpen) {
        val stream = existing.stream
        if (modeChanged || (stream == null && existing.have != null)) {
          // A newly joining listener has a fresh decoder with no history: omit `have`
          // so the Host replays CONFIG + latest keyframe/GOP even on a static page.
          resubscribeInPlaceLocked(existing, includeHave = false)
        } else if (stream != null) {
          if (longSideChanged) {
            sendBinaryLocked(MediaWire.encodeRate(stream, 0L, 0L, existing.maxLongSide))
          }
          sendBinaryLocked(MediaWire.encodeKeyReq(stream, existing.lastConfig?.epoch ?: 0L))
        }
      } else if (!updateRequired) {
        // Joining while disconnected/reconnecting: clear `have` so onOpen replays CONFIG + GOP.
        existing.have = null
        ensureConnectedLocked()
      }
      return handle
    }

    val requestId = "and_sub_${nextRequestId++}"
    val channel = SharedChannel(
      targetKey = targetKey,
      requestId = requestId,
      sessionId = sessionId,
      surfaceId = surfaceId,
      mode = mode,
      maxLongSide = clamped,
    )
    channel.status = if (updateRequired) "update-required" else "connecting"
    val handle = ListenerHandle(
      owner = this,
      channel = channel,
      mode = mode,
      targetLongSide = clamped,
      callbacks = callbacks,
    )
    channel.listeners.add(handle)
    channelsByTarget[targetKey] = channel
    channelsByRequest[requestId] = channel
    callbacks.onStatus(channel.status, null)

    if (!updateRequired) {
      ensureConnectedLocked()
      if (socketOpen) sendSubscribeLocked(channel)
    }
    return handle
  }

  private fun sendAck(handle: ListenerHandle, epoch: Long, sequence: Long) {
    scheduler.post(Runnable {
      if (handle.closed || handle.channel.closed || !socketOpen) return@Runnable
      val stream = handle.channel.stream ?: return@Runnable
      sendBinaryLocked(MediaWire.encodeAck(stream, epoch, sequence))
    })
  }

  private fun requestKeyframe(handle: ListenerHandle, epoch: Long) {
    scheduler.post(Runnable {
      if (handle.closed || handle.channel.closed || !socketOpen) return@Runnable
      val stream = handle.channel.stream ?: return@Runnable
      sendBinaryLocked(MediaWire.encodeKeyReq(stream, epoch))
    })
  }

  private fun setMaxLongSide(handle: ListenerHandle, maxLongSide: Int) {
    val clamped = max(128, min(4096, maxLongSide))
    scheduler.post(Runnable {
      if (handle.closed || handle.channel.closed || handle.targetLongSide == clamped) return@Runnable
      handle.targetLongSide = clamped
      val (_, longSideChanged) = handle.channel.recomputeDemand()
      val stream = handle.channel.stream
      if (longSideChanged && socketOpen && stream != null) {
        sendBinaryLocked(MediaWire.encodeRate(stream, 0L, 0L, handle.channel.maxLongSide))
      }
    })
  }

  private fun clearHave(handle: ListenerHandle) {
    scheduler.post(Runnable {
      if (!handle.closed && !handle.channel.closed) handle.channel.have = null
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
    val channel = handle.channel
    if (channel.closed) return
    channel.listeners.removeAll { it === handle || it.closed }

    if (channel.listeners.isNotEmpty()) {
      val (modeChanged, longSideChanged) = channel.recomputeDemand()
      val stream = channel.stream
      if (modeChanged && !updateRequired && socketOpen) {
        // Last control viewer left while watch listeners remain: re-send SUBSCRIBE with
        // mode="watch" (preserving `have`) so the Host downgrades cleanly without blanking.
        resubscribeInPlaceLocked(channel, includeHave = true)
      } else if (longSideChanged && socketOpen && stream != null) {
        sendBinaryLocked(MediaWire.encodeRate(stream, 0L, 0L, channel.maxLongSide))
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

  private fun broadcastStatusLocked(channel: SharedChannel, status: String, reason: String?) {
    channel.status = status
    channel.statusReason = reason
    for (listener in channel.listeners) {
      if (!listener.closed) listener.callbacks.onStatus(status, reason)
    }
  }

  private fun handleCloseLocked(ws: WebSocket, code: Int, authRejected: Boolean) {
    if (socket !== ws) return
    socket = null
    socketOpen = false
    channelsByStream.clear()

    if (code == MediaWireConstants.UPDATE_REQUIRED_CLOSE_CODE) {
      updateRequired = true
      for (channel in channelsByTarget.values) {
        if (channel.closed) continue
        channel.stream = null
        broadcastStatusLocked(channel, "update-required", "Update Opensteer to view this browser tab.")
      }
      return
    }

    val isAuthExpired = authRejected || code == 1008
    val hasFreshToken = isAuthExpired && authHeader.isNotEmpty() && authHeader != openedAuthHeader
    for (channel in channelsByTarget.values) {
      if (channel.closed) continue
      channel.stream = null
      if (isAuthExpired && !hasFreshToken) {
        broadcastStatusLocked(channel, "auth-expired", "Media authorization expired")
      } else if (channel.status != "asleep") {
        broadcastStatusLocked(channel, "connecting", null)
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

  private fun resubscribeInPlaceLocked(channel: SharedChannel, includeHave: Boolean) {
    channel.resubscribeRunnable?.let { scheduler.removeCallbacks(it) }
    channel.resubscribeRunnable = null
    if (channelsByRequest[channel.requestId] === channel) {
      channelsByRequest.remove(channel.requestId)
    }
    channel.requestId = "and_sub_${nextRequestId++}"
    channelsByRequest[channel.requestId] = channel
    sendSubscribeLocked(channel, includeHave = includeHave)
  }

  private fun sendSubscribeLocked(channel: SharedChannel, includeHave: Boolean = true) {
    sendBinaryLocked(
      MediaWire.encodeSubscribe(
        requestId = channel.requestId,
        sessionId = channel.sessionId,
        surfaceId = channel.surfaceId,
        mode = channel.mode,
        have = if (includeHave) channel.have else null,
        maxLongSide = channel.maxLongSide,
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
      if (channelsByRequest[channel.requestId] === channel) {
        channelsByRequest.remove(channel.requestId)
      }
      channel.requestId = "and_sub_${nextRequestId++}"
      channelsByRequest[channel.requestId] = channel
      if (socketOpen) sendSubscribeLocked(channel) else ensureConnectedLocked()
    }
    channel.resubscribeRunnable = r
    scheduler.postDelayed(r, delayMs)
  }

  internal fun handleRecordLocked(raw: ByteArray) {
    val record = try {
      MediaWire.decode(raw)
    } catch (_: MediaWireVersionException) {
      updateRequired = true
      closeSocketLocked(MediaWireConstants.UPDATE_REQUIRED_CLOSE_CODE, "Unsupported media wire version")
      for (channel in channelsByTarget.values) {
        if (channel.closed) continue
        channel.stream = null
        broadcastStatusLocked(channel, "update-required", "Update Opensteer to view this browser tab.")
      }
      return
    } catch (_: Throwable) {
      return
    }

    when (record) {
      is MediaWireRecord.Frame -> {
        val channel = channelsByStream[record.header.stream] ?: return
        if (channel.closed) return
        channel.have = MediaHaveCursor(record.header.epoch, record.header.sequence, channel.instanceId)
        for (listener in channel.listeners) {
          if (!listener.closed) listener.callbacks.onFrame(record.header, record.payload)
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
        val nextInstance = record.body.instanceId
        val instanceChanged =
          nextInstance != null && channel.instanceId != null && nextInstance != channel.instanceId
        if (instanceChanged) {
          channel.have = null
          channel.lastConfig = null
        }
        channel.instanceId = nextInstance
        channel.stream = record.stream
        channel.resubscribeAttempts = 0
        channelsByStream[record.stream] = channel
        if (instanceChanged) {
          for (listener in channel.listeners) {
            if (!listener.closed) listener.callbacks.onStreamReset()
          }
        }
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
        val mapped = if (record.body.state == "stopped" || record.body.state == "failed") "unavailable" else record.body.state
        broadcastStatusLocked(channel, mapped, record.body.reason)
        if (mapped == "live" && record.body.caughtUp == true) {
          for (listener in channel.listeners) {
            if (!listener.closed) listener.callbacks.onCaughtUp(record.body.epoch)
          }
        }
      }
      is MediaWireRecord.ReplayThrough -> {
        val channel = channelsByStream[record.stream] ?: return
        if (channel.closed) return
        for (listener in channel.listeners) {
          if (!listener.closed) listener.callbacks.onReplayThrough(record.body)
        }
      }
      is MediaWireRecord.Close -> {
        val channel = if (record.stream > 0L) {
          channelsByStream.remove(record.stream)
        } else {
          record.body.requestId?.let { channelsByRequest[it] }
        } ?: return
        if (channel.closed) return
        channel.stream = null
        channel.have = null
        channel.instanceId = null
        channel.lastConfig = null
        for (listener in channel.listeners) {
          if (!listener.closed) listener.callbacks.onStreamReset()
        }
        val retryable =
          record.body.tryAgain == true ||
            record.body.code == 1013 ||
            (record.body.reason != null && RETRYABLE_CLOSE_REASONS.contains(record.body.reason))
        if (retryable && !updateRequired) {
          broadcastStatusLocked(channel, "connecting", record.body.reason)
          scheduleResubscribeLocked(channel)
        } else {
          broadcastStatusLocked(channel, "unavailable", record.body.reason)
        }
      }
      else -> Unit
    }
  }

  private companion object {
    val RETRYABLE_CLOSE_REASONS = setOf(
      "slow-viewer",
      "producer-lost",
      "uplink-closed",
      "first-frame-timeout",
      "producer-start-failed",
      "invalid-media-record",
      "epoch-exhausted",
    )
  }
}
