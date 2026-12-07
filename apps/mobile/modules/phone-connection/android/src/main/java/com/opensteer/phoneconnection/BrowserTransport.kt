package com.opensteer.phoneconnection

import com.opensteer.phoneconnection.core.*
import kotlinx.serialization.json.*
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.bouncycastle.util.encoders.Base64
import java.util.concurrent.Executor

class BrowserTransport(
    private val admission: Admission,
    private val tickets: AttachTickets,
    private val worker: Executor,
    private val emit: (JsonObject) -> Unit,
    private val fenceBrowser: (Int) -> Unit,
    private val detachBrowser: (Int, String) -> Unit = { _, _ -> },
    private val scheduleDrain: (Runnable) -> Unit = {},
    /** Opens the Host's `/internal/v1/media` with a ticket as Bearer. */
    openMedia: (String, WebSocketListener) -> WebSocket = { _, _ -> throw Refused("unsupported") },
    schedule: (Long, Runnable) -> () -> Unit = { _, _ -> {} },
    private val fenceBrowserWithReason: ((Int, String) -> Boolean)? = null,
) {
    private data class Channel(var capability: JsonObject, val captures: MutableMap<String, String?> = mutableMapOf(),
        var claims: JsonObject? = null, var admitted: Boolean = false, var closing: Boolean = false)
    data class Agent(val channelId: String, val attachmentId: String, val actorToken: String, val sessionId: String)
    private val agents = mutableMapOf<String, Agent>()
    private val channels = mutableMapOf<String, Channel>()
    private var socket: WebSocket? = null
    private var pendingGrant: JsonObject? = null
    private var grantRequest: String? = null
    private var grantFrame: JsonObject? = null
    private var revoked: JsonObject? = null
    /** A capture result written to the socket and not yet drained; one at a time. */
    private class PendingCapture(val channelId: String, val channel: Channel, val current: () -> Boolean, val completed: (Boolean) -> Unit)
    private var pendingCapture: PendingCapture? = null
    /** Pictures of this phone's tabs go only to the Host's media link (`packages/media`). */
    val media = MediaUplink(openMedia, ::requestMediaTicket, schedule)

    fun online(value: WebSocket, welcome: JsonObject) = synchronized(admission) {
        val fence = admission.adopt(welcome)
        tickets.setKeys(welcome["browserAttachPublicKeys"] as? JsonArray ?: throw Refused("invalid-wire"))
        Wire.requireThat(runCatching { welcome.number("browserWireVersion") }.getOrNull() == 2L, "needs-update")
        socket = value
        media.activate()
        emit(Wire.fields("type" to JsonPrimitive("connection"), "state" to JsonPrimitive("online"),
            "epoch" to JsonPrimitive(admission.epoch),
            "fence" to fence.fields, "leaseDeadline" to JsonPrimitive(admission.deadline)))
    }
    fun renew(frame: JsonObject) = synchronized(admission) {
        admission.renew(frame)
        (frame["browserAttachPublicKeys"] as? JsonArray)?.let { tickets.setKeys(it) }
        emit(Wire.fields("type" to JsonPrimitive("connection"), "state" to JsonPrimitive("online"),
            "epoch" to JsonPrimitive(admission.epoch),
            "fence" to admission.fence!!.fields, "leaseDeadline" to JsonPrimitive(admission.deadline)))
    }
    fun reportOnline() = synchronized(admission) {
        val fence = admission.fence ?: return@synchronized
        admission.requireCurrent(admission.epoch, fence)
        emit(Wire.fields("type" to JsonPrimitive("connection"), "state" to JsonPrimitive("online"),
            "epoch" to JsonPrimitive(admission.epoch),
            "fence" to fence.fields, "leaseDeadline" to JsonPrimitive(admission.deadline)))
        grantFrame?.let { emit(Wire.fields("type" to JsonPrimitive("relayCommand"), "message" to it)) }
    }
    private data class FenceEffects(
        val epoch: Int,
        val reason: String,
        val detachedAgents: List<String>,
        val abortedCapture: ((Boolean) -> Unit)?,
    )
    private fun takePendingCaptureLocked(): ((Boolean) -> Unit)? {
        val pending = pendingCapture ?: return null
        pendingCapture = null
        return pending.completed
    }
    private fun fenceLocked(reason: String): FenceEffects {
        val aborted = takePendingCaptureLocked()
        val epoch = admission.advance()
        channels.clear()
        val detached = agents.keys.toList()
        agents.clear()
        tickets.retire()
        return FenceEffects(epoch, reason, detached, aborted)
    }
    private fun performFenceEffects(effects: FenceEffects): Boolean {
        effects.abortedCapture?.invoke(false)
        effects.detachedAgents.forEach { detachBrowser(effects.epoch, it) }
        return if (fenceBrowserWithReason != null) fenceBrowserWithReason.invoke(effects.epoch, effects.reason)
        else {
            fenceBrowser(effects.epoch)
            true
        }
    }
    fun fence(reason: String = "fenced"): Int {
        val effects = synchronized(admission) { fenceLocked(reason) }
        performFenceEffects(effects)
        return effects.epoch
    }
    fun offline(reason: String) {
        val (effects, fields) = synchronized(admission) {
            val lost = admission.fence
            val effects = fenceLocked(reason)
            admission.release(); tickets.retire(clearKeys = true); socket = null; pendingGrant = null; grantRequest = null; grantFrame = null; revoked = null
            val fields = linkedMapOf<String, JsonElement>(
                "type" to JsonPrimitive("connection"),
                "state" to JsonPrimitive("offline"),
                "epoch" to JsonPrimitive(effects.epoch),
                "reason" to JsonPrimitive(reason),
            )
            if (lost != null) fields["fence"] = lost.fields
            effects to fields
        }
        media.release()
        val parked = performFenceEffects(effects)
        fields["parked"] = JsonPrimitive(parked)
        emit(JsonObject(fields))
    }
    fun receive(frame: JsonObject) {
        var mediaTicket: String? = null
        var fenceEffects: FenceEffects? = null
        var abortedCapture: ((Boolean) -> Unit)? = null
        val detachedAgents = mutableListOf<Pair<Int, String>>()
        var eventToEmit: JsonObject? = null
        synchronized(admission) {
            val fence = Fence.auxiliary(frame)
            admission.requireCurrent(admission.epoch, fence)
            var message = frame
            var authorityHandle: String? = null
            when (frame.text("type")) {
                "capability.grant" -> {
                    val lease = frame.obj("lease")
                    Wire.requireThat(lease.text("runtimeId") == tickets.runtimeId, "retired-capability")
                    val reference = admission.checkCapability(lease)
                    val previous = admission.capability
                    if (previous != null && reference != previous) {
                        val continuing = runCatching { admission.requireCurrent(admission.epoch, fence, previous) }.isSuccess
                        if (continuing) {
                            admission.acceptCapability(lease)
                            channels.values.forEach { it.capability = reference }
                        } else fenceEffects = fenceLocked("fenced")
                    }
                    pendingGrant = lease; grantRequest = frame.text("requestId"); grantFrame = frame
                }
                "capability.revoke" -> {
                    admission.requireCurrent(admission.epoch, fence, frame.obj("capability"))
                    revoked = frame.obj("capability")
                    fenceEffects = fenceLocked("fenced")
                }
                "browser.attach" -> {
                    admission.requireCurrent(admission.epoch, fence, frame.obj("capability"))
                    val channel = frame.text("channelId")
                    Wire.requireThat(!channels.containsKey(channel), "duplicate-channel")
                    val handle = tickets.hold(frame.text("attachTicket", max = 16384), admission.epoch, fence, channel)
                    channels[channel] = Channel(frame.obj("capability"))
                    message = JsonObject((frame - "attachTicket") + ("attachHandle" to JsonPrimitive(handle)))
                }
                "browser.client-message" -> {
                    requireChannel(admission.epoch, fence, frame.text("channelId"), frame.obj("capability"))
                    val payload = frame.obj("message")
                    val channelId = frame.text("channelId")
                    val channel = channels.getValue(channelId)
                    when (payload.text("type")) {
                        "agent.attach" -> {
                            val claims = channel.claims ?: throw Refused("forbidden")
                            Wire.requireThat(claims.text("access") == "read-write" && payload.text("sessionId") == claims.text("sessionId") && payload.text("backend") == "cdp", "forbidden")
                            val agent = Agent(channelId, payload.text("attachmentId"), payload.text("actorToken"), claims.text("sessionId"))
                            Wire.requireThat(agents[agent.attachmentId]?.let { it != agent } != true, "forbidden")
                            agents[agent.attachmentId] = agent
                        }
                        "agent.detach" -> {
                            val id = payload.text("attachmentId")
                            Wire.requireThat(agents[id]?.channelId == channelId, "forbidden")
                            if (detachAgentLocked(admission.epoch, id)) detachedAgents.add(admission.epoch to id)
                        }
                    }
                    if (payload["type"] == JsonPrimitive("cdp.command")) {
                        val command = payload.obj("command")
                        if (command["method"] == JsonPrimitive("Page.captureScreenshot")) {
                            val channel = channels.getValue(frame.text("channelId"))
                            Wire.requireThat(channel.captures.size < 32, "capacity")
                            val requestId = payload.text("requestId")
                            Wire.requireThat(!channel.captures.containsKey(requestId), "duplicate-capture")
                            val actor = payload.text("actorToken")
                            val agent = requireAgent(admission.epoch, channelId, actor, payload.text("attachmentId"))
                            channel.captures[requestId] = agent.attachmentId
                        }
                        if (command["method"] == JsonPrimitive("Opensteer.openTab")) {
                            val parameters = command["parameters"] as? JsonObject
                            val ticket = (parameters?.get("operationAuthority") as? JsonPrimitive)?.content
                            if (ticket != null) {
                                authorityHandle = tickets.hold(ticket, admission.epoch, fence, frame.text("channelId"))
                                val sanitized = JsonObject(command + ("parameters" to JsonObject(parameters - "operationAuthority")))
                                message = JsonObject(frame + ("message" to JsonObject(payload + ("command" to sanitized))))
                            }
                        }
                    }
                }
                "browser.close" -> {
                    admission.requireCurrent(admission.epoch, fence, frame.obj("capability"))
                    val channelId = frame.text("channelId")
                    channels[channelId]?.closing = true
                    if (pendingCapture?.channelId == channelId) abortedCapture = takePendingCaptureLocked()
                    tickets.retireChannel(channelId)
                    agents.values.filter { it.channelId == channelId }.map { it.attachmentId }.forEach { id ->
                        if (detachAgentLocked(admission.epoch, id)) detachedAgents.add(admission.epoch to id)
                    }
                }
                "browser.profile.delete" -> admission.requireCurrent(admission.epoch, fence, frame.obj("capability"))
                "browser.health.request" -> Unit
                "browser.media.uplink" -> {
                    // The ticket is a credential: it opens the media uplink here and never reaches JavaScript.
                    frame.only(*(fence.fields.keys + setOf("type", "ticket")).toTypedArray())
                    mediaTicket = frame.text("ticket", max = 16384)
                }
                else -> throw Refused("invalid-wire")
            }
            if (mediaTicket == null) {
                eventToEmit = JsonObject(linkedMapOf("type" to JsonPrimitive("relayCommand"), "message" to message).apply {
                    if (authorityHandle != null) put("authorityHandle", JsonPrimitive(authorityHandle))
                })
            }
        }
        mediaTicket?.let { media.connect(it); return }
        abortedCapture?.invoke(false)
        detachedAgents.forEach { (epoch, id) -> detachBrowser(epoch, id) }
        fenceEffects?.let(::performFenceEffects)
        eventToEmit?.let(emit)
    }
    fun verifyAttach(epoch: Int, handle: String): JsonObject = synchronized(admission) {
        val fence = admission.fence ?: throw Refused("retired-stream")
        admission.requireCurrent(epoch, fence, admission.capability ?: throw Refused("retired-capability"))
        val verified = tickets.verify(handle, epoch, fence)
        Wire.fields("claims" to verified.claims, "claimsDigest" to JsonPrimitive(verified.digest),
            "replayState" to verified.state.json(), "maxReplayEntries" to JsonPrimitive(4096))
    }
    fun commitAttach(epoch: Int, handle: String, digest: String, transition: JsonObject): String = synchronized(admission) {
        val fence = admission.fence ?: throw Refused("retired-stream")
        admission.requireCurrent(epoch, fence, admission.capability ?: throw Refused("retired-capability"))
        val permit = tickets.commit(handle, epoch, fence, digest, ReplayState.parse(transition, 4096))
        val verified = tickets.permit(permit, epoch, fence)
        val channel = channels[verified.channelId] ?: throw Refused("channel-gone")
        Wire.requireThat(!channel.closing, "channel-gone")
        val previous = channel.claims
        if (previous != null) {
            val identity = verified.claims.obj("identity")
            val priorIdentity = previous.obj("identity")
            val sameIdentity = if (identity.text("kind") == "fresh") true
                else if (identity.text("kind") == "profile-local" && priorIdentity.text("kind") == "profile-local")
                identity.obj("binding") == priorIdentity.obj("binding") else identity == priorIdentity
            Wire.requireThat(sameIdentity && listOf("sessionId", "access", "subject").all { previous[it] == verified.claims[it] }, "forbidden")
        } else channel.claims = verified.claims
        channel.admitted = true
        permit
    }
    fun allocationPermit(epoch: Int, permit: String): AttachTickets.Permit = synchronized(admission) {
        val fence = admission.fence ?: throw Refused("retired-stream")
        admission.requireCurrent(epoch, fence, admission.capability ?: throw Refused("retired-capability"))
        tickets.permit(permit, epoch, fence)
    }
    fun allocationClaims(epoch: Int, permit: String, sessionId: String): JsonObject = synchronized(admission) {
        val channelId = if (permit.startsWith("cdp:")) {
            val agent = requireAttachment(epoch, permit.removePrefix("cdp:"), sessionId)
            agent.channelId
        } else {
            val operation = allocationPermit(epoch, permit)
            Wire.requireThat(operation.claims.text("sessionId") == sessionId, "forbidden")
            operation.channelId
        }
        withChannel(epoch, channelId) {
            val claims = channels.getValue(channelId).claims ?: throw Refused("forbidden")
            Wire.requireThat(claims.text("sessionId") == sessionId, "forbidden")
            claims
        }
    }
    fun <Result> withChannel(epoch: Int, channelId: String, operation: () -> Result): Result = synchronized(admission) {
        requireChannel(epoch, admission.fence ?: throw Refused("retired-stream"), channelId,
            admission.capability ?: throw Refused("retired-capability"))
        operation()
    }
    fun viewer(epoch: Int, channelId: String, sessionId: String, control: Boolean): String = withViewer(epoch, channelId, sessionId, control) {
        channels.getValue(channelId).claims!!.text("subject")
    }
    fun <Result> withViewer(epoch: Int, channelId: String, sessionId: String, control: Boolean, operation: () -> Result): Result = withChannel(epoch, channelId) {
        val claims = channels.getValue(channelId).claims ?: throw Refused("forbidden")
        Wire.requireThat(claims.text("sessionId") == sessionId && (!control || claims.text("access") == "read-write"), "forbidden")
        operation()
    }
    fun requireAgent(epoch: Int, channelId: String, actorToken: String, attachmentId: String): Agent = withChannel(epoch, channelId) {
        val agent = agents[attachmentId] ?: throw Refused("forbidden")
        Wire.requireThat(agent.channelId == channelId && agent.actorToken == actorToken, "forbidden")
        agent
    }
    fun requireAttachment(epoch: Int, attachmentId: String, sessionId: String, channelId: String? = null): Agent = synchronized(admission) {
        val agent = agents[attachmentId] ?: throw Refused("forbidden")
        withChannel(epoch, agent.channelId) {
            Wire.requireThat(agent.sessionId == sessionId && (channelId == null || channelId == agent.channelId), "forbidden")
            agent
        }
    }
    private fun detachAgentLocked(epoch: Int, attachmentId: String): Boolean {
        admission.requireCurrent(epoch, admission.fence ?: throw Refused("retired-stream"), admission.capability ?: throw Refused("retired-capability"))
        val removed = agents.remove(attachmentId) != null
        channels.values.forEach { channel -> channel.captures.entries.removeAll { it.value == attachmentId } }
        return removed
    }
    fun detachAgent(epoch: Int, attachmentId: String) {
        val removed = synchronized(admission) { detachAgentLocked(epoch, attachmentId) }
        if (removed) detachBrowser(epoch, attachmentId)
    }
    fun <Result> withAttachment(epoch: Int, attachmentId: String, sessionId: String, operation: () -> Result): Result = synchronized(admission) {
        requireAttachment(epoch, attachmentId, sessionId)
        operation()
    }
    fun send(epoch: Int, message: JsonObject) = synchronized(admission) {
        val fence = Fence.auxiliary(message)
        admission.requireCurrent(epoch, fence)
        val type = message.text("type")
        if (type == "capability.accepted") {
            val grant = pendingGrant ?: throw Refused("retired-capability")
            Wire.requireThat(message.text("requestId") == grantRequest && message.obj("capability") == JsonObject(grant - "expiresAt"), "retired-capability")
            admission.acceptCapability(grant)
            pendingGrant = null; grantRequest = null; grantFrame = null
        } else if (type == "capability.revoked") {
            Wire.requireThat(message.obj("capability") == revoked, "retired-capability")
            revoked = null
        } else if (message.containsKey("capability")) {
            admission.requireCurrent(epoch, fence, message.obj("capability"))
        }
        if (type == "browser.server-message" || type == "browser.attached") {
            val channel = requireChannel(epoch, fence, message.text("channelId"), message.obj("capability"))
            if (type == "browser.server-message") {
                val payload = message.obj("message")
                if (payload["type"] in setOf(JsonPrimitive("cdp.error"), JsonPrimitive("cdp.result"))) channel.captures.remove(payload.text("requestId"))
            }
        }
        val encoded = message.toString()
        Wire.requireThat(encoded.toByteArray(Charsets.UTF_8).size <= 16 * 1024 * 1024, "invalid-wire")
        Wire.requireThat(socket?.send(encoded) == true, "stream-gone")
    }
    fun closeChannel(epoch: Int, channelId: String) {
        val (aborted, detached) = synchronized(admission) {
            admission.requireCurrent(epoch, admission.fence ?: throw Refused("retired-stream"), admission.capability ?: throw Refused("retired-capability"))
            val aborted = if (pendingCapture?.channelId == channelId) takePendingCaptureLocked() else null
            channels.remove(channelId); tickets.retireChannel(channelId)
            val detached = agents.values.filter { it.channelId == channelId }.map { it.attachmentId }.filter { detachAgentLocked(epoch, it) }
            aborted to detached
        }
        aborted?.invoke(false)
        detached.forEach { detachBrowser(epoch, it) }
    }
    /** Whether an agent's capture result could be written now: none pending and the socket drained. */
    fun captureWritable(epoch: Int, channelId: String): Boolean = synchronized(admission) {
        requireChannel(epoch, admission.fence ?: throw Refused("retired-stream"), channelId, admission.capability ?: throw Refused("retired-capability"))
        pendingCapture == null && socket?.queueSize() == 0L
    }
    /** Asks the Host for a fresh single-use media uplink ticket on the module stream. */
    private fun requestMediaTicket(): Boolean = synchronized(admission) {
        val fence = admission.fence ?: return@synchronized false
        socket?.send(JsonObject(fence.fields + ("type" to JsonPrimitive("browser.media.uplink.request"))).toString()) == true
    }
    private fun finishCapture(accepted: Boolean) {
        val pending = pendingCapture ?: return
        pendingCapture = null
        pending.completed(accepted)
    }
    private fun awaitCaptureDrain(pending: PendingCapture): Unit = synchronized(admission) {
        if (pendingCapture !== pending) return@synchronized
        val current = try {
            val fence = admission.fence ?: throw Refused("retired-stream")
            requireChannel(admission.epoch, fence, pending.channelId, pending.channel.capability) === pending.channel && pending.current()
        } catch (_: Exception) { false }
        if (!current || socket == null) finishCapture(false)
        else if (socket!!.queueSize() == 0L) finishCapture(true)
        else try { scheduleDrain(Runnable { awaitCaptureDrain(pending) }) } catch (_: Exception) { finishCapture(false) }
    }

    fun capture(epoch: Int, channelId: String, requestId: String, pixels: ByteArray, attachmentId: String? = null, valid: () -> Boolean = { true }, completed: (Boolean) -> Unit) {
        if (pixels.isEmpty() || pixels.size > MAX_CAPTURE_BYTES) return completed(false)
        lateinit var pending: PendingCapture
        val fence = synchronized(admission) {
            try {
                val current = admission.fence ?: throw Refused("retired-stream")
                val channel = requireChannel(epoch, current, channelId, admission.capability ?: throw Refused("retired-capability"))
                val expected = channel.captures[requestId] ?: throw Refused("retired-capture")
                Wire.requireThat(expected == attachmentId, "forbidden")
                requireAttachment(epoch, expected, channel.claims!!.text("sessionId"), channelId)
                Wire.requireThat(pendingCapture == null && socket?.queueSize() == 0L, "capture-busy")
                channel.captures.remove(requestId)
                pending = PendingCapture(channelId, channel, valid, completed)
                pendingCapture = pending
                current
            } catch (_: Refused) { return completed(false) }
        }
        val ownedPixels = pixels.copyOf()
        val deliver = Runnable {
            val sent = try {
                val result = Wire.fields("type" to JsonPrimitive("cdp.result"), "requestId" to JsonPrimitive(requestId),
                    "result" to Wire.fields("data" to JsonPrimitive(Base64.toBase64String(ownedPixels))))
                synchronized(admission) {
                    val channel = requireChannel(epoch, fence, channelId, admission.capability ?: throw Refused("retired-capability"))
                    requireAttachment(epoch, attachmentId ?: throw Refused("forbidden"), channel.claims!!.text("sessionId"), channelId)
                    Wire.requireThat(pendingCapture === pending && socket?.queueSize() == 0L, "capture-busy")
                    Wire.requireThat(valid(), "stale-frame")
                    send(epoch, JsonObject(fence.fields + mapOf("type" to JsonPrimitive("browser.server-message"), "channelId" to JsonPrimitive(channelId),
                        "capability" to channel.capability, "message" to result)))
                    true
                }
            } catch (_: Exception) { false }
            synchronized(admission) {
                if (pendingCapture === pending) {
                    if (sent) awaitCaptureDrain(pending) else finishCapture(false)
                }
            }
        }
        try { worker.execute(deliver) } catch (_: Exception) {
            synchronized(admission) { if (pendingCapture === pending) finishCapture(false) }
        }
    }
    private companion object {
        /** The largest agent capture result, base64-encoded into a relay message. */
        const val MAX_CAPTURE_BYTES = 8 * 1024 * 1024
    }
    private fun requireChannel(epoch: Int, fence: Fence, channelId: String, capability: JsonObject): Channel {
        admission.requireCurrent(epoch, fence, capability)
        val channel = channels[channelId] ?: throw Refused("channel-gone")
        Wire.requireThat(channel.admitted && !channel.closing && channel.capability == capability, "retired-capability")
        return channel
    }
}
