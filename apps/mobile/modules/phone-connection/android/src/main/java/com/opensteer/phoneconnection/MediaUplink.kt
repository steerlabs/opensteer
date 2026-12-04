package com.opensteer.phoneconnection

import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

/** What the phone's media producers hear over the uplink, on an OkHttp thread. */
interface MediaUplinkListener {
    /** The uplink opened, or opened again: every producer sends OPEN, CONFIG and a keyframe again. */
    fun opened()
    /** One binary record from the Host: ACK, KEYREQ, RATE or CLOSE. */
    fun received(record: ByteArray)
}

/**
 * The phone's media uplink to the Host (`/internal/v1/media`), as the Runner's `MediaUplink`
 * (packages/runner-client/src/media-uplink.ts). A single-use ticket that arrives on the browser module
 * stream opens it with `Authorization: Bearer`; when it closes while that stream lasts it asks for
 * a fresh ticket after backoff, and again when none arrives.
 */
class MediaUplink(
    /** Opens `/internal/v1/media` on the Host with the ticket as Bearer. */
    private val open: (ticket: String, listener: WebSocketListener) -> WebSocket,
    /** Sends `browser.media.uplink.request` on the module stream; false when it cannot. */
    private val requestTicket: () -> Boolean,
    /** Runs `task` after `delayMs`; returns its cancellation. */
    private val schedule: (delayMs: Long, task: Runnable) -> () -> Unit,
) {
    companion object {
        const val MAX_BUFFERED_BYTES = 8L * 1_024 * 1_024
        const val RECONNECT_BASE_MS = 250L
        const val RECONNECT_MAX_MS = 2_000L
        const val TICKET_WATCHDOG_MS = 10_000L
    }

    private val lock = Any()
    private var active = false
    private var socket: WebSocket? = null
    private var connected = false
    private var generation = 0L
    private var attempts = 0
    private var reconnect: (() -> Unit)? = null
    private var watchdog: (() -> Unit)? = null
    @Volatile var listener: MediaUplinkListener? = null

    val isConnected: Boolean get() = synchronized(lock) { connected }

    /** The browser module stream is up: the tickets it brings open the uplink. */
    fun activate() = synchronized(lock) {
        active = true
        attempts = 0
    }

    /** The module stream ended: the uplink closes and asks for nothing until the next one. */
    fun release() = synchronized(lock) {
        active = false
        generation += 1
        cancelTimers()
        closeSocket(1000, "Browser module detached")
    }

    /** Opens the uplink with a fresh single-use ticket, replacing any open one. */
    fun connect(ticket: String) = synchronized(lock) {
        if (!active) return@synchronized
        val current = ++generation
        cancelTimers()
        closeSocket(1000, "Replacing media uplink")
        socket = try { open(ticket, listener(current)) } catch (_: Exception) { null }
        if (socket == null) scheduleReconnect()
    }

    /** Sends one record; false while closed. A Host that stops reading is let go. */
    fun send(record: ByteArray): Boolean = synchronized(lock) {
        val ws = socket
        if (ws == null || !connected) return@synchronized false
        if (ws.queueSize() + record.size > MAX_BUFFERED_BYTES) {
            ws.close(1013, "Media uplink buffer exceeded")
            return@synchronized false
        }
        ws.send(record.toByteString())
    }

    private fun listener(current: Long) = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            val ready = synchronized(lock) {
                if (current != generation || socket !== webSocket || !active) false
                else {
                    connected = true
                    attempts = 0
                    true
                }
            }
            if (ready) listener?.opened() else webSocket.close(1000, "Superseded")
        }
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            if (synchronized(lock) { current == generation && connected }) listener?.received(bytes.toByteArray())
        }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            lost(current)
        }
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = lost(current)
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = lost(current)
    }

    private fun lost(current: Long) = synchronized(lock) {
        if (current != generation) return@synchronized
        socket = null
        connected = false
        scheduleReconnect()
    }

    private fun scheduleReconnect() {
        if (!active || reconnect != null) return
        val delay = minOf(RECONNECT_MAX_MS, RECONNECT_BASE_MS shl minOf(attempts, 4))
        attempts += 1
        reconnect = schedule(delay, Runnable {
            val ask = synchronized(lock) {
                reconnect = null
                if (!active || socket != null) return@synchronized false
                watchdog?.invoke()
                // A request that brings no ticket is asked again.
                watchdog = schedule(TICKET_WATCHDOG_MS, Runnable {
                    synchronized(lock) {
                        watchdog = null
                        if (socket == null) scheduleReconnect()
                    }
                })
                true
            }
            // Outside the lock: the module stream takes its own while sending.
            if (ask && !requestTicket()) synchronized(lock) {
                watchdog?.invoke()
                watchdog = null
                scheduleReconnect()
            }
        })
    }

    private fun cancelTimers() {
        reconnect?.invoke()
        reconnect = null
        watchdog?.invoke()
        watchdog = null
    }

    private fun closeSocket(code: Int, reason: String) {
        val ws = socket
        socket = null
        connected = false
        ws?.close(code, reason)
    }
}
