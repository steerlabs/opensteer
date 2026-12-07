package com.opensteer.phoneconnection

import com.opensteer.phoneconnection.core.*
import kotlinx.serialization.json.*
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.util.concurrent.Executor

class TransportTest {
    private fun vector(name: String) = Wire.parse(File(System.getProperty("phone.vectors"), "$name.v1.json").readText(), 100000)
    private class Memory : DurableBytes {
        private var bytes: ByteArray? = null
        override fun read() = bytes
        override fun write(bytes: ByteArray) { this.bytes = bytes }
    }
    private class Socket : WebSocket {
        var queued = 0L
        var blocked = false
        var accepting = true
        val text = mutableListOf<String>()
        val bytes = mutableListOf<ByteArray>()
        override fun request() = Request.Builder().url("https://host.example.test").build()
        override fun queueSize() = queued
        override fun send(text: String): Boolean { if (!accepting) return false; this.text.add(text); if (blocked) queued += text.toByteArray(Charsets.UTF_8).size; return true }
        override fun send(bytes: ByteString): Boolean { if (!accepting) return false; this.bytes.add(bytes.toByteArray()); if (blocked) queued += bytes.size; return true }
        var closed: Int? = null
        override fun close(code: Int, reason: String?): Boolean { closed = code; return true }
        override fun cancel() {}
    }
    private inner class Fixture {
        val fences = vector("fences")
        val tickets = vector("attach-tickets")
        var now = fences.number("now")
        val admission = Admission({ now }).apply { active = true }
        val ledger = ReplayLedger(Memory()).apply { initialize() }
        val events = mutableListOf<JsonObject>()
        val queue = mutableListOf<Runnable>()
        val drainChecks = mutableListOf<Runnable>()
        val socket = Socket()
        val uplinks = mutableListOf<Triple<String, WebSocketListener, Socket>>()
        val timers = mutableListOf<Pair<Long, Runnable>>()
        val transport = BrowserTransport(admission, AttachTickets("phone", ledger) { now }, Executor { queue.add(it) }, { events.add(it) }, {},
            scheduleDrain = { drainChecks.add(it) },
            openMedia = { ticket, listener -> Socket().also { uplinks.add(Triple(ticket, listener, it)) } },
            schedule = { delay, task -> val timer = delay to task; timers.add(timer); { timers.remove(timer) } })
        val capability = Wire.parse("""{"runtimeId":"phone","capabilityGeneration":1,"capabilityLeaseId":"bcl_11111111-1111-4111-8111-111111111111"}""")
        val channelId = "bch_11111111-1111-4111-8111-111111111111"
        val rawToken = tickets["cases"]!!.jsonArray.first().jsonObject.text("token", max = 16384)
        init { online() }
        fun online() {
            val welcome = JsonObject(fences.obj("welcome") + mapOf("browserWireVersion" to JsonPrimitive(2), "browserAttachPublicKeys" to JsonArray(listOf(
                Wire.fields("keyId" to JsonPrimitive("fixture"), "publicKeyPem" to tickets.getValue("publicKeyPem"))))))
            transport.online(socket, welcome)
            transport.fence()
            transport.receive(JsonObject(fences.obj("fence") + mapOf("type" to JsonPrimitive("capability.grant"), "requestId" to JsonPrimitive("grant"),
                "lease" to JsonObject(capability + ("expiresAt" to JsonPrimitive("2026-11-09T12:00:01.000Z"))))))
            transport.fence()
            transport.send(admission.epoch, JsonObject(fences.obj("fence") + mapOf("type" to JsonPrimitive("capability.accepted"), "requestId" to JsonPrimitive("grant"), "capability" to capability)))
        }
        fun attach(): String {
            transport.receive(JsonObject(fences.obj("fence") + mapOf("type" to JsonPrimitive("browser.attach"), "requestId" to JsonPrimitive("attach"),
                "channelId" to JsonPrimitive(channelId), "capability" to capability, "attachTicket" to JsonPrimitive(rawToken))))
            return events.last().obj("message").text("attachHandle")
        }
        fun runQueued() { val pending = queue.toList(); queue.clear(); pending.forEach { it.run() } }
        fun admit() {
            val handle = attach()
            val verified = transport.verifyAttach(admission.epoch, handle)
            val claims = verified.obj("claims")
            val next = ReplayState.parse(verified.obj("replayState"), 4096).claim(claims.text("nonce"), claims.time("expiresAt"), now, 4096)
            transport.commitAttach(admission.epoch, handle, verified.text("claimsDigest"), next.json())
        }
        fun agent() {
            transport.receive(JsonObject(fences.obj("fence") + mapOf("type" to JsonPrimitive("browser.client-message"), "channelId" to JsonPrimitive(channelId),
                "capability" to capability, "message" to Wire.fields("type" to JsonPrimitive("agent.attach"), "attachmentId" to JsonPrimitive("attachment"), "actorToken" to JsonPrimitive("actor"),
                    "sessionId" to JsonPrimitive("bsn_11111111-1111-4111-8111-111111111111"), "backend" to JsonPrimitive("cdp")))))
        }
        /** An agent's screenshot request, then its result queued for the socket. */
        fun capture(id: String, pixels: ByteArray, completed: (Boolean) -> Unit) {
            transport.receive(JsonObject(fences.obj("fence") + mapOf("type" to JsonPrimitive("browser.client-message"), "channelId" to JsonPrimitive(channelId),
                "capability" to capability, "message" to Wire.fields("type" to JsonPrimitive("cdp.command"), "requestId" to JsonPrimitive(id), "actorToken" to JsonPrimitive("actor"),
                    "attachmentId" to JsonPrimitive("attachment"), "command" to Wire.fields("method" to JsonPrimitive("Page.captureScreenshot"))))))
            transport.capture(admission.epoch, channelId, id, pixels, "attachment", completed = completed)
        }
        fun results() = socket.text.map { Wire.parse(it, 100000) }.filter { it["type"] == JsonPrimitive("browser.server-message") }
        fun ticket(value: String) = transport.receive(JsonObject(fences.obj("fence") + mapOf("type" to JsonPrimitive("browser.media.uplink"), "ticket" to JsonPrimitive(value))))
        fun runTimer(delay: Long) { val timer = timers.first { it.first == delay }; timers.remove(timer); timer.second.run() }
    }
    private val response = Response.Builder().request(Request.Builder().url("https://host.example.test/internal/v1/media").build())
        .protocol(Protocol.HTTP_1_1).code(101).message("Switching Protocols").build()
    private fun refused(block: () -> Unit) { try { block(); fail("Expected refusal") } catch (_: Refused) {} }

    @Test fun `explicit screenshots share native transport credit until drained`() {
        val fixture = Fixture(); fixture.admit(); fixture.agent(); fixture.socket.blocked = true
        fun request(id: String) {
            fixture.transport.receive(JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("browser.client-message"),
                "channelId" to JsonPrimitive(fixture.channelId), "capability" to fixture.capability,
                "message" to Wire.fields("type" to JsonPrimitive("cdp.command"), "requestId" to JsonPrimitive(id),
                    "actorToken" to JsonPrimitive("actor"), "attachmentId" to JsonPrimitive("attachment"),
                    "command" to Wire.fields("method" to JsonPrimitive("Page.captureScreenshot"))))))
        }
        val results = mutableListOf<Boolean>()
        request("first")
        fixture.transport.capture(fixture.admission.epoch, fixture.channelId, "first", byteArrayOf(1), "attachment") { results.add(it) }
        fixture.runQueued()
        assertTrue("A screenshot is not complete while its bytes remain queued", results.isEmpty())
        assertFalse(fixture.transport.captureWritable(fixture.admission.epoch, fixture.channelId))
        val bytes = fixture.socket.queued
        request("second")
        fixture.transport.capture(fixture.admission.epoch, fixture.channelId, "second", byteArrayOf(2), "attachment") { results.add(it) }
        fixture.runQueued()
        assertEquals(listOf(false), results)
        assertEquals(bytes, fixture.socket.queued)
        fixture.socket.queued = 0
        fixture.drainChecks.removeAt(0).run()
        assertEquals(listOf(false, true), results)
        assertTrue(fixture.transport.captureWritable(fixture.admission.epoch, fixture.channelId))
    }

    @Test fun `attach handles bind exact verified bytes and fsynced nonce state survives reconnect`() {
        val fixture = Fixture()
        val handle = fixture.attach()
        assertFalse(fixture.events.joinToString().contains(fixture.rawToken))
        val epoch = fixture.admission.epoch
        val verified = fixture.transport.verifyAttach(epoch, handle)
        val state = ReplayState.parse(verified.obj("replayState"), 4096)
        val claims = verified.obj("claims")
        val next = state.claim(claims.text("nonce"), claims.time("expiresAt"), fixture.now, 4096).json()
        refused { fixture.transport.commitAttach(epoch, handle, "wrong", next) }
        val permit = fixture.transport.commitAttach(epoch, handle, verified.text("claimsDigest"), next)
        assertEquals(claims, fixture.transport.allocationPermit(epoch, permit).claims)
        refused { fixture.transport.commitAttach(epoch, handle, verified.text("claimsDigest"), next) }
        fixture.transport.offline("inactive")
        fixture.online()
        refused { fixture.transport.allocationPermit(fixture.admission.epoch, permit) }
        val second = fixture.attach()
        val replay = fixture.transport.verifyAttach(fixture.admission.epoch, second)
        refused { ReplayState.parse(replay.obj("replayState"), 4096).claim(claims.text("nonce"), claims.time("expiresAt"), fixture.now, 4096) }
    }
    @Test fun `live capability renewal preserves channels attachments queued captures and epoch`() {
        val fixture = Fixture(); fixture.admit(); fixture.agent()
        val epoch = fixture.admission.epoch
        var delivered: Boolean? = null
        fixture.capture("capture", byteArrayOf(1)) { delivered = it }
        val next = JsonObject(fixture.capability + mapOf("capabilityGeneration" to JsonPrimitive(2), "capabilityLeaseId" to JsonPrimitive("bcl_22222222-2222-4222-8222-222222222222")))
        fixture.transport.receive(JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("capability.grant"), "requestId" to JsonPrimitive("renewal"),
            "lease" to JsonObject(next + ("expiresAt" to JsonPrimitive("2026-11-09T12:00:02.000Z"))))))
        assertEquals(epoch, fixture.admission.epoch)
        fixture.transport.send(epoch, JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("capability.accepted"), "requestId" to JsonPrimitive("renewal"), "capability" to next)))
        assertEquals("attachment", fixture.transport.requireAgent(epoch, fixture.channelId, "actor", "attachment").attachmentId)
        fixture.runQueued()
        assertEquals(true, delivered)
        assertEquals(next, fixture.results().single().obj("capability"))
        refused { fixture.transport.receive(JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("browser.client-message"), "channelId" to JsonPrimitive(fixture.channelId),
            "capability" to fixture.capability, "message" to Wire.fields("type" to JsonPrimitive("agent.detach"), "attachmentId" to JsonPrimitive("attachment"))))) }
        fixture.transport.receive(JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("capability.revoke"), "requestId" to JsonPrimitive("revoke"), "capability" to next)))
        assertTrue(fixture.admission.epoch > epoch)
        refused { fixture.transport.requireAgent(fixture.admission.epoch, fixture.channelId, "actor", "attachment") }
    }
    @Test fun `queued native pixels are dropped on background channel close revocation or lease expiry`() {
        for (loss in listOf("epoch", "channel", "expiry", "revocation")) {
            val fixture = Fixture()
            fixture.admit(); fixture.agent()
            var delivered: Boolean? = null
            fixture.capture("capture", byteArrayOf(1, 2, 3)) { delivered = it }
            assertNull(delivered)
            when (loss) {
                "epoch" -> fixture.transport.fence()
                "channel" -> fixture.transport.closeChannel(fixture.admission.epoch, fixture.channelId)
                "revocation" -> fixture.transport.receive(JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("capability.revoke"),
                    "requestId" to JsonPrimitive("revoke"), "capability" to fixture.capability)))
                else -> fixture.now += 1000
            }
            fixture.runQueued()
            assertEquals(false, delivered)
            assertTrue(fixture.results().isEmpty())
        }
    }
    @Test fun `uncommitted channels cannot send pixels and queued pixels own their buffer`() {
        val fixture = Fixture(); fixture.attach()
        var delivered = true
        fixture.transport.capture(fixture.admission.epoch, fixture.channelId, "capture", byteArrayOf(1), "attachment") { delivered = it }
        assertFalse(delivered); assertTrue(fixture.queue.isEmpty())
        fixture.transport.closeChannel(fixture.admission.epoch, fixture.channelId)
        fixture.admit(); fixture.agent()
        val pixels = byteArrayOf(1, 2, 3)
        fixture.capture("capture", pixels) { delivered = it }
        pixels.fill(0)
        fixture.runQueued()
        assertTrue(delivered)
        assertEquals(java.util.Base64.getEncoder().encodeToString(byteArrayOf(1, 2, 3)),
            fixture.results().single().obj("message").obj("result").text("data"))
    }
    @Test fun `captures are single use and neither queued captures nor relay sends survive revocation`() {
        for (revoke in listOf(false, true)) {
            val fixture = Fixture(); fixture.admit()
            fixture.agent()
            val epoch = fixture.admission.epoch
            fixture.transport.receive(JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("browser.client-message"), "channelId" to JsonPrimitive(fixture.channelId),
                "capability" to fixture.capability, "message" to Wire.fields("type" to JsonPrimitive("cdp.command"), "requestId" to JsonPrimitive("capture"), "actorToken" to JsonPrimitive("actor"), "attachmentId" to JsonPrimitive("attachment"),
                    "command" to Wire.fields("method" to JsonPrimitive("Page.captureScreenshot"))))))
            var delivered: Boolean? = null
            fixture.transport.capture(epoch, fixture.channelId, "capture", byteArrayOf(1), "attachment") { delivered = it }
            fixture.transport.capture(epoch, fixture.channelId, "capture", byteArrayOf(2), "attachment") {}
            if (revoke) fixture.transport.receive(JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("capability.revoke"),
                "capability" to fixture.capability, "requestId" to JsonPrimitive("revoke"))))
            fixture.runQueued()
            assertEquals(!revoke, delivered)
            assertEquals(if (revoke) 0 else 1, fixture.socket.text.count { Wire.parse(it)["type"] == JsonPrimitive("browser.server-message") })
            if (revoke) refused { fixture.transport.send(epoch, JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("browser.closed"), "capability" to fixture.capability))) }
        }
    }
    @Test fun `native relay strips operation authority before JavaScript sees a command`() {
        val fixture = Fixture(); fixture.admit()
        val message = Wire.fields("type" to JsonPrimitive("cdp.command"), "requestId" to JsonPrimitive("request"),
            "command" to Wire.fields("method" to JsonPrimitive("Opensteer.openTab"), "parameters" to Wire.fields("operationAuthority" to JsonPrimitive(fixture.rawToken))))
        fixture.transport.receive(JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("browser.client-message"), "channelId" to JsonPrimitive(fixture.channelId),
            "capability" to fixture.capability, "message" to message)))
        val event = fixture.events.last()
        assertFalse(event.toString().contains(fixture.rawToken))
        assertTrue(event.containsKey("authorityHandle"))
        assertFalse(event.obj("message").obj("message").obj("command").obj("parameters").containsKey("operationAuthority"))
    }
    @Test fun `a media uplink ticket opens the uplink as Bearer and never reaches JavaScript`() {
        val fixture = Fixture()
        val events = fixture.events.size
        fixture.ticket("a.b.c")
        assertEquals(events, fixture.events.size)
        val (ticket, listener, uplink) = fixture.uplinks.single()
        assertEquals("a.b.c", ticket)
        val heard = mutableListOf<String>()
        fixture.transport.media.listener = object : MediaUplinkListener {
            override fun opened() { heard.add("opened") }
            override fun received(record: ByteArray) { heard.add(record.toList().toString()) }
        }
        assertFalse("Nothing is sent before the uplink opens", fixture.transport.media.send(byteArrayOf(1)))
        listener.onOpen(uplink, response)
        listener.onMessage(uplink, byteArrayOf(1, 2).toByteString())
        assertEquals(listOf("opened", "[1, 2]"), heard)
        assertTrue(fixture.transport.media.send(byteArrayOf(9)))
        assertArrayEquals(byteArrayOf(9), uplink.bytes.single())
        uplink.queued = MediaUplink.MAX_BUFFERED_BYTES
        assertFalse("A Host that stops reading is let go", fixture.transport.media.send(byteArrayOf(9)))
        assertEquals(1013, uplink.closed)
        fixture.ticket("d.e.f")
        assertEquals("A fresh ticket replaces the uplink", 1000, fixture.uplinks.first().third.closed)
        assertEquals("d.e.f", fixture.uplinks.last().first)
        refused { fixture.transport.receive(JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("browser.media.uplink"),
            "ticket" to JsonPrimitive("g.h.i"), "extra" to JsonPrimitive(1)))) }
    }
    @Test fun `a closed media uplink asks for a fresh ticket after backoff until the module stream ends`() {
        val fixture = Fixture()
        fixture.ticket("a.b.c")
        val (_, listener, uplink) = fixture.uplinks.single()
        listener.onOpen(uplink, response)
        listener.onClosed(uplink, 1013, "")
        assertFalse(fixture.transport.media.isConnected)
        assertEquals(listOf(250L), fixture.timers.map { it.first })
        fixture.runTimer(250)
        val request = Wire.parse(fixture.socket.text.last())
        assertEquals(JsonObject(fixture.fences.obj("fence") + ("type" to JsonPrimitive("browser.media.uplink.request"))), request)
        assertEquals("A request that brings no ticket is asked again", listOf(MediaUplink.TICKET_WATCHDOG_MS), fixture.timers.map { it.first })
        fixture.runTimer(MediaUplink.TICKET_WATCHDOG_MS)
        assertEquals(listOf(500L), fixture.timers.map { it.first })
        fixture.ticket("d.e.f")
        assertTrue("A ticket cancels the pending request", fixture.timers.isEmpty())
        val (_, next, second) = fixture.uplinks.last()
        next.onFailure(second, java.io.IOException("reset"), null)
        assertEquals(listOf(1000L), fixture.timers.map { it.first })
        fixture.transport.offline("inactive")
        assertTrue("The uplink asks for nothing once its module stream ended", fixture.timers.isEmpty())
        refused { fixture.ticket("g.h.i") }
    }
    @Test fun `refused captures release bounded pending request admission`() {
        val fixture = Fixture(); fixture.admit()
        fixture.agent()
        for (request in 1..33) {
            val requestId = "capture-$request"
            fixture.transport.receive(JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("browser.client-message"), "channelId" to JsonPrimitive(fixture.channelId),
                "capability" to fixture.capability, "message" to Wire.fields("type" to JsonPrimitive("cdp.command"), "requestId" to JsonPrimitive(requestId), "actorToken" to JsonPrimitive("actor"), "attachmentId" to JsonPrimitive("attachment"),
                    "command" to Wire.fields("method" to JsonPrimitive("Page.captureScreenshot"))))))
            fixture.transport.send(fixture.admission.epoch, JsonObject(fixture.fences.obj("fence") + mapOf("type" to JsonPrimitive("browser.server-message"),
                "channelId" to JsonPrimitive(fixture.channelId), "capability" to fixture.capability, "message" to Wire.fields("type" to JsonPrimitive("cdp.error"), "requestId" to JsonPrimitive(requestId)))))
            var delivered = true
            fixture.transport.capture(fixture.admission.epoch, fixture.channelId, requestId, byteArrayOf(1)) { delivered = it }
            assertFalse(delivered)
        }
    }
    @Test fun `offline always emits authoritative epoch even before stream established and online includes epoch`() {
        val fences = vector("fences")
        val tickets = vector("attach-tickets")
        val now = fences.number("now")
        val admission = Admission({ now }).apply { active = true }
        val ledger = ReplayLedger(Memory()).apply { initialize() }
        val events = mutableListOf<JsonObject>()
        val fenced = mutableListOf<Pair<Int, String>>()
        val transport = BrowserTransport(
            admission,
            AttachTickets("phone", ledger) { now },
            Executor { it.run() },
            { events.add(it) },
            {},
            fenceBrowserWithReason = { epoch, reason ->
                fenced.add(epoch to reason)
                reason == "background"
            },
        )

        // Failed reconnect attempt before any auxiliary stream was established still advances epoch
        // AND emits an offline connection event with the authoritative epoch.
        transport.offline("host-unreachable")
        assertEquals(1, admission.epoch)
        assertEquals(listOf(1 to "host-unreachable"), fenced)
        val preStreamOffline = events.last()
        assertEquals(JsonPrimitive("connection"), preStreamOffline["type"])
        assertEquals(JsonPrimitive("offline"), preStreamOffline["state"])
        assertEquals(JsonPrimitive(1), preStreamOffline["epoch"])
        assertEquals(JsonPrimitive("host-unreachable"), preStreamOffline["reason"])
        assertEquals(JsonPrimitive(false), preStreamOffline["parked"])
        assertFalse(preStreamOffline.containsKey("fence"))

        // Coming online carries the current epoch; renew & reportOnline also include epoch.
        val welcome = JsonObject(fences.obj("welcome") + mapOf(
            "browserWireVersion" to JsonPrimitive(2),
            "browserAttachPublicKeys" to JsonArray(listOf(
                Wire.fields("keyId" to JsonPrimitive("fixture"), "publicKeyPem" to tickets.getValue("publicKeyPem")),
            )),
        ))
        transport.online(Socket(), welcome)
        val onlineEvent = events.last()
        assertEquals(JsonPrimitive("online"), onlineEvent["state"])
        assertEquals(JsonPrimitive(1), onlineEvent["epoch"])

        transport.reportOnline()
        assertEquals(JsonPrimitive(1), events.last()["epoch"])

        // Offline after an active stream advances epoch and includes both epoch and fence.
        transport.offline("interrupted")
        assertEquals(2, admission.epoch)
        val postStreamOffline = events.last()
        assertEquals(JsonPrimitive("offline"), postStreamOffline["state"])
        assertEquals(JsonPrimitive(2), postStreamOffline["epoch"])
        assertEquals(JsonPrimitive("interrupted"), postStreamOffline["reason"])
        assertTrue(postStreamOffline.containsKey("fence"))
    }

    @Test fun `browser close immediately retires channel before JS closes and serializes with withViewer`() {
        val fixture = Fixture()
        fixture.admit()
        fixture.agent()
        val epoch = fixture.admission.epoch
        val sessionId = "bsn_11111111-1111-4111-8111-111111111111"
        val closeFrame = JsonObject(fixture.fences.obj("fence") + mapOf(
            "type" to JsonPrimitive("browser.close"),
            "requestId" to JsonPrimitive("close-1"),
            "channelId" to JsonPrimitive(fixture.channelId),
            "capability" to fixture.capability,
        ))

        // While withViewer holds the channel lock during synchronous submission, a racing browser.close
        // blocks until submission finishes, and immediately prevents any subsequent remote submission.
        val bodyEntered = java.util.concurrent.CountDownLatch(1)
        val allowFinish = java.util.concurrent.CountDownLatch(1)
        val order = java.util.Collections.synchronizedList(mutableListOf<String>())
        val viewerError = java.util.concurrent.atomic.AtomicReference<Throwable?>()
        val closeError = java.util.concurrent.atomic.AtomicReference<Throwable?>()

        val viewerThread = Thread {
            try {
                fixture.transport.withViewer(epoch, fixture.channelId, sessionId, true) {
                    bodyEntered.countDown()
                    assertTrue(allowFinish.await(2, java.util.concurrent.TimeUnit.SECONDS))
                    order.add("submitted")
                }
            } catch (error: Throwable) {
                viewerError.set(error)
            }
        }
        viewerThread.start()
        assertTrue(bodyEntered.await(2, java.util.concurrent.TimeUnit.SECONDS))

        val closeThread = Thread {
            try {
                fixture.transport.receive(closeFrame)
                order.add("closed")
            } catch (error: Throwable) {
                closeError.set(error)
            }
        }
        closeThread.start()
        Thread.sleep(50)
        allowFinish.countDown()
        viewerThread.join(2000)
        closeThread.join(2000)
        assertNull(viewerError.get())
        assertNull(closeError.get())
        assertEquals(listOf("submitted", "closed"), order)

        // Immediately after browser.close (before JS calls closeChannel), remote viewer submission and
        // agent attachment checks are refused and never execute their body.
        var postCloseSubmissions = 0
        refused {
            fixture.transport.withViewer(epoch, fixture.channelId, sessionId, true) {
                postCloseSubmissions += 1
            }
        }
        assertEquals(0, postCloseSubmissions)
        refused { fixture.transport.viewer(epoch, fixture.channelId, sessionId, true) }
        refused { fixture.transport.requireAgent(epoch, fixture.channelId, "actor", "attachment") }
    }
}
