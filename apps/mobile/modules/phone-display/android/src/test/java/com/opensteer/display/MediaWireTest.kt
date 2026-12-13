package com.opensteer.display

import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

class MediaWireTest {
  private fun fromHex(hex: String): ByteArray {
    val out = ByteArray(hex.length / 2)
    for (i in out.indices) {
      out[i] = hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
    }
    return out
  }

  private fun loadVectors(): Map<String, Any?> {
    var dir = File(System.getProperty("user.dir") ?: ".").absoluteFile
    while (dir.parentFile != null && !File(dir, "packages/media/fixtures/wire-vectors.json").exists()) {
      dir = dir.parentFile
    }
    val text = File(dir, "packages/media/fixtures/wire-vectors.json").readText()
    return MiniJson.parseObject(text)
  }

  @Test
  fun canonicalWireVectorsParity() {
    val v = loadVectors()

    val frameBytes = fromHex(v["frameHex"] as String)
    val frame = MediaWire.decode(frameBytes) as MediaWireRecord.Frame
    assertEquals(0x01020304L, frame.header.stream)
    assertEquals(3L, frame.header.epoch)
    assertEquals(10L, frame.header.sequence)
    assertEquals(10L, frame.header.keySequence)
    assertEquals(MediaCodecId.H264_ANNEX_B, frame.header.codec)
    assertTrue(frame.header.isKey)
    assertEquals(1920, frame.header.width)
    assertEquals(1080, frame.header.height)
    assertArrayEquals(byteArrayOf(0, 0, 0, 1, 0x65, 0x88.toByte()), frame.payload)
    assertArrayEquals(frameBytes, MediaWire.encodeFrame(frame.header, frame.payload))

    val ackBytes = fromHex(v["ackHex"] as String)
    assertEquals(MediaWireRecord.Ack(0x01020304L, 3L, 10L), MediaWire.decode(ackBytes))
    assertArrayEquals(ackBytes, MediaWire.encodeAck(0x01020304L, 3L, 10L))

    val keyReqBytes = fromHex(v["keyReqHex"] as String)
    assertEquals(MediaWireRecord.KeyReq(0x01020304L, 3L), MediaWire.decode(keyReqBytes))
    assertArrayEquals(keyReqBytes, MediaWire.encodeKeyReq(0x01020304L, 3L))

    val rateBytes = fromHex(v["rateHex"] as String)
    assertEquals(MediaWireRecord.Rate(0x01020304L, 4_000_000L, 30L, 1920), MediaWire.decode(rateBytes))
    assertArrayEquals(rateBytes, MediaWire.encodeRate(0x01020304L, 4_000_000L, 30L, 1920))

    val posterBytes = fromHex(v["posterHex"] as String)
    val poster = MediaWire.decode(posterBytes) as MediaWireRecord.Poster
    assertEquals(0x01020304L, poster.header.stream)
    assertEquals(MediaPosterMime.JPEG, poster.header.mime)
    assertEquals(640, poster.header.width)
    assertEquals(360, poster.header.height)
    assertArrayEquals(byteArrayOf(0xff.toByte(), 0xd8.toByte(), 0xff.toByte(), 0xd9.toByte()), poster.payload)

    val configBytes = fromHex(v["configHex"] as String)
    val config = MediaWire.decode(configBytes) as MediaWireRecord.Config
    assertEquals(0x01020304L, config.stream)
    assertEquals(3L, config.body.epoch)
    assertEquals(MediaCodecId.H264_ANNEX_B, config.body.codec)
    assertEquals(960.0, config.body.viewportWidth, 0.0)
    assertEquals(540.0, config.body.viewportHeight, 0.0)
    assertEquals(1920.0, config.body.captureWidth, 0.0)
    assertEquals(1080.0, config.body.captureHeight, 0.0)
    assertEquals(2.0, config.body.deviceScaleFactor, 0.0)
    assertEquals(1L, config.body.geometryRevision)

    val subscribeBytes = fromHex(v["subscribeHex"] as String)
    val subscribe = MediaWire.decode(subscribeBytes) as MediaWireRecord.Subscribe
    val expectedSubscribe = MediaSubscribeBody(
      requestId = "r1",
      target = MediaSubscribeTarget.Browser("bsn_1", "tab_1"),
      mode = "control",
      maxLongSide = 1920,
      viewLongSide = 1280,
    )
    assertEquals(MediaWireRecord.Subscribe(0L, expectedSubscribe), subscribe)
    assertArrayEquals(subscribeBytes, MediaWire.encodeSubscribe(expectedSubscribe))

    val displayBytes = fromHex(v["displaySubscribeHex"] as String)
    val display = MediaSubscribeBody("r2", MediaSubscribeTarget.Display(MediaDisplaySource.Tab("tab_1")),
      "watch", 1920, 640)
    assertEquals(MediaWireRecord.Subscribe(0L, display), MediaWire.decode(displayBytes))
    assertArrayEquals(displayBytes, MediaWire.encodeSubscribe(display))
    assertEquals(MediaWireRecord.State(0x01020304L, MediaStateBody("protected", 3L, "minimized")),
      MediaWire.decode(fromHex(v["protectedStateHex"] as String)))

    val stateBytes = fromHex(v["stateHex"] as String)
    assertEquals(
      MediaWireRecord.State(0x01020304L, MediaStateBody("failed", 3L, "no-picture")),
      MediaWire.decode(stateBytes),
    )
  }

  /** What a phone's JPEG producer sends, byte for byte as `@opensteer/media` writes it. */
  @Test
  fun producerRecordsMatchCanonicalVectors() {
    val v = loadVectors()
    val stream = 0x01020304L
    val epoch = 0x0002_0001L

    val open = fromHex(v["openHex"] as String)
    assertArrayEquals(open, MediaWire.encodeOpen(stream, MediaCodecId.JPEG))
    assertEquals(MediaWireRecord.Open(stream, MediaOpenBody(codec = MediaCodecId.JPEG)), MediaWire.decode(open))

    val config = MediaConfigBody(epoch = epoch, codec = MediaCodecId.JPEG, viewportWidth = 412.0, viewportHeight = 892.0,
      captureWidth = 1082.0, captureHeight = 2342.0, deviceScaleFactor = 2.625, geometryRevision = 4)
    val configBytes = fromHex(v["jpegConfigHex"] as String)
    assertArrayEquals(configBytes, MediaWire.encodeConfig(stream, config))
    assertEquals(MediaWireRecord.Config(stream, config), MediaWire.decode(configBytes))

    val frameBytes = fromHex(v["jpegFrameHex"] as String)
    val jpeg = byteArrayOf(0xff.toByte(), 0xd8.toByte(), 0xff.toByte(), 0xd9.toByte())
    val header = MediaFrameHeader(flags = MediaFrameFlags.KEY, codec = MediaCodecId.JPEG, stream = stream, epoch = epoch,
      sequence = 7L, keySequence = 7L, payloadLength = 4, ptsMicros = 0x0000_0001_0002_0003L, width = 1082, height = 2342)
    assertArrayEquals(frameBytes, MediaWire.encodeFrame(header, jpeg))
    val frame = MediaWire.decode(frameBytes) as MediaWireRecord.Frame
    assertEquals(header, frame.header)
    assertArrayEquals(jpeg, frame.payload)

    val close = fromHex(v["closeHex"] as String)
    assertArrayEquals(close, MediaWire.encodeClose(stream, "tab-closed"))
    assertEquals(MediaWireRecord.Close(stream, MediaCloseBody(reason = "tab-closed")), MediaWire.decode(close))
  }

  @Test
  fun controlJsonWritesNumbersAndStringsAsJavaScriptDoes() {
    assertEquals("3", MediaWire.jsonNumber(3.0))
    assertEquals("2.625", MediaWire.jsonNumber(2.625))
    assertEquals("0", MediaWire.jsonNumber(-0.0))
    try {
      MediaWire.jsonNumber(Double.NaN)
      fail("Expected a refused number")
    } catch (_: MediaWireFormatException) {}
    assertEquals("a\\\"b\\\\c\\n\\u0001", MediaWire.escapeJson("a\"b\\c\n\u0001"))
  }

  @Test
  fun rejectsUnsupportedWireVersion() {
    val bad = MediaWire.encodeAck(1L, 1L, 1L)
    bad[0] = 99
    try {
      MediaWire.decode(bad)
      fail("Expected MediaWireVersionException")
    } catch (e: MediaWireVersionException) {
      assertEquals(99, e.version)
    }
  }

  /** A link client with an open socket, captured sends and a clock driven by hand. */
  private class LinkHarness(
    factory: WebSocket.Factory? = null,
    onEmpty: (NativeMediaLinkClient) -> Unit = {},
  ) {
    val sent = ArrayList<MediaWireRecord>()
    private val timers = ArrayList<Pair<Long, Runnable>>()
    private var nowMs = 0L
    private val scheduler = object : MediaLinkScheduler {
      override fun post(runnable: Runnable) = runnable.run()
      override fun postDelayed(runnable: Runnable, delayMs: Long) {
        timers.add(Pair(nowMs + delayMs, runnable))
      }
      override fun removeCallbacks(runnable: Runnable) {
        timers.removeAll { it.second === runnable }
      }
    }
    val client = NativeMediaLinkClient(
      httpClient = factory,
      scheduler = scheduler,
      endpointUrl = if (factory == null) "" else "wss://media.invalid",
      initialAuthHeader = "",
      apiVersion = "1",
      maxLongSide = 4096,
      onEmpty = onEmpty,
    )

    init {
      client.socketOpen = factory == null
      client.sendOverrideForTesting = { raw -> sent.add(MediaWire.decode(raw)) }
    }

    fun advance(ms: Long) {
      nowMs += ms
      val due = timers.filter { it.first <= nowMs }
      timers.removeAll { it.first <= nowMs }
      for (timer in due) timer.second.run()
    }

    fun subscribe(
      target: MediaSubscribeTarget = MediaSubscribeTarget.Browser("bsn_1", "tab_1"),
      mode: String = "control",
      viewLongSide: Int = 1280,
      states: MutableList<MediaViewState> = ArrayList(),
      frames: MutableList<MediaFrameHeader> = ArrayList(),
      configs: MutableList<MediaConfigBody> = ArrayList(),
      posters: MutableList<MediaPosterHeader> = ArrayList(),
      authHeader: String = "",
    ): MediaSubscriptionToken =
      client.subscribeLocked(
        authHeader,
        target,
        mode,
        viewLongSide,
        object : MediaSubscriptionCallbacks {
          override fun onState(state: MediaViewState) {
            states.add(state)
          }
          override fun onConfig(config: MediaConfigBody) { configs.add(config) }
          override fun onFrame(header: MediaFrameHeader, payload: ByteArray) {
            frames.add(header)
          }
          override fun onPoster(header: MediaPosterHeader, payload: ByteArray) { posters.add(header) }
        },
      )

    val subscribes get() = sent.filterIsInstance<MediaWireRecord.Subscribe>().map { it.body }
    val acks get() = sent.filterIsInstance<MediaWireRecord.Ack>().map { it.sequence }
    val keyRequests get() = sent.filterIsInstance<MediaWireRecord.KeyReq>().size

    private fun control(type: Int, stream: Long, json: String): ByteArray {
      val body = json.toByteArray()
      val out = java.nio.ByteBuffer.allocate(12 + body.size).order(java.nio.ByteOrder.LITTLE_ENDIAN)
      out.put(0, 1.toByte())
      out.put(1, type.toByte())
      out.putInt(4, stream.toInt())
      out.putInt(8, body.size)
      System.arraycopy(body, 0, out.array(), 12, body.size)
      return out.array()
    }

    fun open(stream: Long) =
      client.handleRecordLocked(control(MediaRecordType.OPEN, stream, "{\"requestId\":\"${subscribes.last().requestId}\"}"))

    fun state(stream: Long, value: String, reason: String? = null) =
      client.handleRecordLocked(
        control(
          MediaRecordType.STATE,
          stream,
          "{\"state\":\"$value\",\"epoch\":1" + (reason?.let { ",\"reason\":\"$it\"" } ?: "") + "}",
        ),
      )

    fun close(stream: Long, requestId: String) =
      client.handleRecordLocked(control(MediaRecordType.CLOSE, stream,
        """{"requestId":"$requestId","code":1013,"tryAgain":true}"""))

    fun config(stream: Long, displayWindow: Boolean? = null) =
      client.handleRecordLocked(
        control(
          MediaRecordType.CONFIG,
          stream,
          "{\"epoch\":1,\"codec\":1,\"viewportWidth\":1280,\"viewportHeight\":800,\"captureWidth\":1280," +
            "\"captureHeight\":800,\"deviceScaleFactor\":1,\"geometryRevision\":1" +
            (if (displayWindow == true) ",\"displayWindow\":true" else "") + "}",
        ),
      )

    fun poster(stream: Long) {
      val out = java.nio.ByteBuffer.allocate(24).order(java.nio.ByteOrder.LITTLE_ENDIAN)
      out.put(0, 1.toByte())
      out.put(1, MediaRecordType.POSTER.toByte())
      out.put(2, MediaPosterMime.JPEG.toByte())
      out.putInt(4, stream.toInt())
      out.putInt(8, 1)
      out.putShort(12, 64)
      out.putShort(14, 40)
      out.putInt(16, 4)
      out.put(20, 0xff.toByte())
      out.put(21, 0xd8.toByte())
      out.put(22, 0xff.toByte())
      out.put(23, 0xd9.toByte())
      client.handleRecordLocked(out.array())
    }

    fun frame(stream: Long, sequence: Long, key: Boolean) =
      client.handleRecordLocked(
        MediaWire.encodeFrame(
          MediaFrameHeader(
            flags = if (key) MediaFrameFlags.KEY else 0,
            codec = MediaCodecId.H264_ANNEX_B,
            stream = stream,
            epoch = 1L,
            sequence = sequence,
            keySequence = if (key) sequence else 1L,
            payloadLength = 5,
            ptsMicros = sequence * 1_000,
            width = 1280,
            height = 800,
          ),
          byteArrayOf(0, 0, 0, 1, if (key) 0x65 else 0x41),
        ),
      )
  }

  private fun <T> permutations(items: List<T>): List<List<T>> =
    if (items.size <= 1) {
      listOf(items)
    } else {
      items.indices.flatMap { index ->
        permutations(items.filterIndexed { i, _ -> i != index }).map { listOf(items[index]) + it }
      }
    }

  private fun live(stale: Boolean) = MediaViewState(MediaViewPhase.LIVE, null, stale)
  private fun connecting(stale: Boolean) = MediaViewState(MediaViewPhase.CONNECTING, null, stale)

  @Test
  fun staleUntilAFrameOfThisSubscriptionIsDecodedWhateverOrderConfigStateAndPosterTake() {
    for (order in permutations(listOf("config", "state", "poster", "keyframe"))) {
      val h = LinkHarness()
      val states = ArrayList<MediaViewState>()
      val frames = ArrayList<MediaFrameHeader>()
      val token = h.subscribe(states = states, frames = frames)
      h.open(3L)
      for (name in order) {
        when (name) {
          "config" -> h.config(3L)
          "state" -> h.state(3L, "live")
          "poster" -> h.poster(3L)
          else -> h.frame(3L, 7L, key = true)
        }
        assertEquals("$order after $name", true, states.last().stale)
      }
      assertEquals("$order", emptyList<Long>(), h.acks)
      token.decoded(frames[0])
      assertEquals("$order", live(stale = false), states.last())
      assertEquals("$order", listOf(7L), h.acks)
      // Nothing after the decoded frame makes this subscription stale again.
      h.state(3L, "starting")
      h.config(3L)
      h.poster(3L)
      assertEquals("$order", connecting(stale = false), states.last())
    }
  }

  @Test
  fun aFrameOfAnEarlierSubscriptionNeverClearsStalenessOrAcknowledges() {
    val h = LinkHarness()
    val states = ArrayList<MediaViewState>()
    val frames = ArrayList<MediaFrameHeader>()
    val watch = h.subscribe(mode = "watch", states = states, frames = frames)
    h.open(3L)
    h.frame(3L, 10L, key = true)
    h.frame(3L, 11L, key = false)
    watch.decoded(frames[0])
    assertEquals(false, states.last().stale)

    // A controlling view joins and the channel subscribes again in place on the same stream.
    val controlFrames = ArrayList<MediaFrameHeader>()
    val control = h.subscribe(mode = "control", viewLongSide = 1920, frames = controlFrames)
    assertEquals("control", h.subscribes.last().mode)
    h.open(3L)
    assertEquals(connecting(stale = true), states.last())
    val acks = h.acks
    watch.decoded(frames[1])
    assertEquals(true, states.last().stale)
    assertEquals(acks, h.acks)

    h.frame(3L, 12L, key = true)
    watch.decoded(frames[2])
    assertEquals(false, states.last().stale)
    assertEquals(acks, h.acks)
    control.decoded(controlFrames[0])
    assertEquals(12L, h.acks.last())
  }

  @Test
  fun watchdogAsksForAKeyframeAt1sAndFailsWithNoPictureAt6sOnlyBeforeTheFirstFrame() {
    val h = LinkHarness()
    val states = ArrayList<MediaViewState>()
    val frames = ArrayList<MediaFrameHeader>()
    val token = h.subscribe(states = states, frames = frames)
    assertEquals(4096, h.subscribes.first().maxLongSide)
    assertEquals(1280, h.subscribes.first().viewLongSide)
    h.open(5L)
    h.advance(999)
    assertEquals(0, h.keyRequests)
    h.advance(1)
    assertEquals(1, h.keyRequests)
    h.advance(4_999)
    assertEquals(connecting(stale = true), states.last())
    h.advance(1)
    assertEquals(MediaViewState(MediaViewPhase.FAILED, "no-picture", true), states.last())

    h.frame(5L, 1L, key = true)
    token.decoded(frames[0])
    assertEquals(connecting(stale = false), states.last())
    h.advance(60_000)
    assertEquals(MediaViewPhase.CONNECTING, states.last().phase)
    assertEquals(1, h.keyRequests)
  }

  @Test
  fun theHostsFailureIsReportedAtOnceAndAViewJoiningItRetries() {
    val h = LinkHarness()
    val states = ArrayList<MediaViewState>()
    h.subscribe(states = states)
    h.open(5L)
    h.state(5L, "failed", reason = "no-picture")
    assertEquals(MediaViewState(MediaViewPhase.FAILED, "no-picture", true), states.last())
    h.advance(10_000)
    assertEquals(0, h.keyRequests)

    h.state(5L, "asleep")
    assertEquals(MediaViewState(MediaViewPhase.FAILED, "asleep", true), states.last())
    h.subscribe()
    assertEquals(2, h.subscribes.size)
    assertEquals(connecting(stale = true), states.last())
  }

  @Test
  fun joiningControlViewUpgradesAndLeavingDowngradesTheSubscription() {
    val h = LinkHarness()
    val watch = h.subscribe(mode = "watch", viewLongSide = 480)
    h.open(5L)
    val control = h.subscribe(mode = "control", viewLongSide = 1920)
    assertEquals("control", h.subscribes.last().mode)
    assertEquals(1920, h.subscribes.last().viewLongSide)
    h.client.unsubscribeTokenLocked(control)
    assertEquals("watch", h.subscribes.last().mode)
    assertEquals(480, h.subscribes.last().viewLongSide)
    h.client.unsubscribeTokenLocked(watch)
    assertTrue(h.sent.last() is MediaWireRecord.Unsubscribe)
  }
  @Test
  fun displayAliasesShareConfigAndCreditAndCloseIndependently() {
    val h = LinkHarness()
    val first = ArrayList<MediaFrameHeader>()
    val second = ArrayList<MediaFrameHeader>()
    val states = ArrayList<MediaViewState>()
    val configs = ArrayList<MediaConfigBody>()
    val posters = ArrayList<MediaPosterHeader>()
    val watch = h.subscribe(target = MediaSubscribeTarget.Display(MediaDisplaySource.TaskSession("cus_1", "notes")),
      frames = first)
    h.open(5L)
    h.config(5L, displayWindow = true)
    h.poster(5L)
    h.state(5L, "live")
    val owner = h.subscribe(target = MediaSubscribeTarget.Display(MediaDisplaySource.OwnerView("cv_1", 4L)),
      states = states, frames = second, configs = configs, posters = posters)
    val ownerRequest = h.subscribes.last().requestId
    h.open(5L)
    assertEquals(true, configs.last().displayWindow)
    assertEquals(1, posters.size)
    assertEquals(live(stale = true), states.last())

    h.frame(5L, 1L, key = true)
    assertEquals(first, second)
    watch.decoded(first[0])
    assertEquals(emptyList<Long>(), h.acks)
    owner.decoded(second[0])
    watch.decoded(first[0])
    assertEquals(listOf(1L), h.acks)

    h.state(5L, "protected", "minimized")
    assertEquals(MediaViewState(MediaViewPhase.PROTECTED, "minimized", true), states.last())
    h.poster(5L)
    h.frame(5L, 2L, key = true)
    h.advance(7_000L)
    assertEquals(1, first.size)
    assertEquals(1, second.size)
    assertEquals(1, posters.size)
    assertEquals(MediaViewPhase.PROTECTED, states.last().phase)

    h.close(5L, ownerRequest)
    h.state(5L, "live")
    h.frame(5L, 3L, key = true)
    assertEquals(1, second.size)
    watch.decoded(first[1])
    assertEquals(listOf(1L, 3L), h.acks)
    h.advance(250L)
    assertEquals(3, h.subscribes.size)
  }

  @Test
  fun aViewThatReleasesAFrameWithoutDecodingItNeverHoldsBackAnotherViewOfThePicture() {
    val h = LinkHarness()
    val first = ArrayList<MediaFrameHeader>()
    val second = ArrayList<MediaFrameHeader>()
    val hiddenStates = ArrayList<MediaViewState>()
    val shown = h.subscribe(target = MediaSubscribeTarget.Display(MediaDisplaySource.TaskSession("cus_1", "notes")),
      frames = first)
    h.open(5L)
    h.state(5L, "live")
    val hidden = h.subscribe(target = MediaSubscribeTarget.Display(MediaDisplaySource.OwnerView("cv_1", 4L)),
      states = hiddenStates, frames = second)
    h.open(5L)

    h.frame(5L, 1L, key = true)
    h.frame(5L, 2L, key = false)
    assertEquals(first, second)
    shown.decoded(first[0])
    shown.decoded(first[1])
    assertEquals(emptyList<Long>(), h.acks)
    // The other view has no surface for these frames: it releases them, and the picture goes on.
    hidden.released(second[0])
    assertEquals(listOf(1L), h.acks)
    hidden.released(second[1])
    assertEquals(listOf(1L, 2L), h.acks)
    // Releasing never says a picture was drawn.
    assertEquals(live(stale = true), hiddenStates.last())

    // A later decoded frame of the releasing view still ends its staleness and acknowledges.
    h.frame(5L, 3L, key = true)
    hidden.decoded(second[2])
    assertEquals(live(stale = false), hiddenStates.last())
    assertEquals(listOf(1L, 2L), h.acks)
    shown.decoded(first[2])
    assertEquals(listOf(1L, 2L, 3L), h.acks)
  }

  @Test
  fun aViewThatNeitherDecodesNorReleasesAFrameStillHoldsTheAcknowledgement() {
    val h = LinkHarness()
    val first = ArrayList<MediaFrameHeader>()
    val second = ArrayList<MediaFrameHeader>()
    val shown = h.subscribe(target = MediaSubscribeTarget.Display(MediaDisplaySource.TaskSession("cus_1", "notes")),
      frames = first)
    h.open(5L)
    h.state(5L, "live")
    val behind = h.subscribe(target = MediaSubscribeTarget.Display(MediaDisplaySource.OwnerView("cv_1", 4L)),
      frames = second)
    h.open(5L)

    for (sequence in 1L..6L) h.frame(5L, sequence, key = sequence == 1L)
    for (header in first) shown.decoded(header)
    assertEquals(emptyList<Long>(), h.acks)
    // A view that has really fallen behind holds the acknowledgement at its own progress.
    behind.decoded(second[1])
    assertEquals(listOf(2L), h.acks)
    h.advance(60_000L)
    assertEquals(listOf(2L), h.acks)
  }

  private class TestSocket(
    private val request: Request,
    val listener: WebSocketListener,
  ) : WebSocket {
    var closed = false
    override fun request() = request
    override fun queueSize() = 0L
    override fun send(text: String) = !closed
    override fun send(bytes: ByteString) = !closed
    override fun close(code: Int, reason: String?): Boolean {
      closed = true
      return true
    }
    override fun cancel() { closed = true }
    fun open() {
      val response = Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
        .code(101).message("Switching Protocols").build()
      listener.onOpen(this, response)
    }
  }

  private class Sockets : WebSocket.Factory {
    val calls = mutableListOf<TestSocket>()
    override fun newWebSocket(request: Request, listener: WebSocketListener) =
      TestSocket(request, listener).also { calls.add(it) }
  }

  @Test
  fun idleResubscribeWithNewAuthStaysPooledForTheNextRotation() {
    val sockets = Sockets()
    var pooled: NativeMediaLinkClient? = null
    val h = LinkHarness(sockets) { pooled = null }
    pooled = h.client
    val first = h.subscribe(authHeader = "A")
    sockets.calls[0].open()
    first.unsubscribe()
    val second = h.subscribe(authHeader = "B")
    assertTrue(pooled === h.client)
    assertTrue(sockets.calls[0].closed)
    sockets.calls[1].open()
    h.advance(15_000)
    pooled?.updateAuthHeaderLocked("C")
    assertEquals(listOf("A", "B", "C"), sockets.calls.map { it.request().header("Authorization") })
    second.unsubscribe()
  }

  @Test
  fun lastUnsubscribeCancelsRotationBeforePrimaryCloseAndLateOpen() {
    val sockets = Sockets()
    var evictions = 0
    val h = LinkHarness(sockets) { evictions++ }
    val token = h.subscribe(authHeader = "A")
    val primary = sockets.calls.single()
    primary.open()
    h.client.updateAuthHeaderLocked("B")
    val rotating = sockets.calls[1]
    token.unsubscribe()
    primary.listener.onClosed(primary, 1000, "Idle")
    rotating.open()
    h.advance(30_000)
    assertTrue(rotating.closed)
    assertTrue(!h.client.socketOpen)
    assertEquals(1, evictions)
    assertEquals(2, sockets.calls.size)
    assertEquals(1, h.subscribes.size)
  }

  @Test
  fun seamlessAuthRotationKeepsLiveChannelUnstaledAndHonorsMidSwapProtectionAndRevocation() {
    val h = LinkHarness()
    val states = ArrayList<MediaViewState>()
    val frames = ArrayList<MediaFrameHeader>()
    val token = h.subscribe(states = states, frames = frames)
    h.open(3L)
    h.state(3L, "live")
    h.frame(3L, 10L, key = true)
    token.decoded(frames[0])
    assertEquals(live(stale = false), states.last())
    val stateCountBefore = states.size
    val firstRequestId = h.subscribes.last().requestId

    // Promote onto rotated socket: sends fresh SUBSCRIBE without flashing connecting/stale.
    h.client.promoteRotatedSubscriptionsLocked("Bearer rotated-token")
    assertEquals(2, h.subscribes.size)
    assertNotEquals(firstRequestId, h.subscribes.last().requestId)
    assertEquals(stateCountBefore, states.size)

    // OPEN + transient starting state + fresh IDR keep the picture live and resume ACKs.
    h.open(9L)
    h.state(9L, "starting")
    assertEquals(stateCountBefore, states.size)
    h.frame(9L, 1L, key = true)
    token.decoded(frames[1])
    assertEquals(stateCountBefore, states.size)
    assertEquals(1L, h.acks.last())

    // Mid-rotation protection still takes effect immediately.
    h.client.promoteRotatedSubscriptionsLocked("Bearer rotated-token-2")
    h.open(11L)
    h.state(11L, "protected", reason = "screen-locked")
    assertEquals(MediaViewState(MediaViewPhase.PROTECTED, "screen-locked", true), states.last())

    // Auth rejection during successor handshake fails the live client immediately.
    h.state(11L, "live")
    h.frame(11L, 2L, key = true)
    token.decoded(frames[2])
    assertEquals(live(stale = false), states.last())
    h.client.failAuthRotationLocked("Bearer revoked", 1008, authRejected = true)
    assertEquals(MediaViewState(MediaViewPhase.FAILED, "auth-expired", true), states.last())
  }

  @Test
  fun rotatedChannelFallsBackToStaleAndWatchdogWhenNoFrameArrivesInTime() {
    val h = LinkHarness()
    val states = ArrayList<MediaViewState>()
    val frames = ArrayList<MediaFrameHeader>()
    val token = h.subscribe(states = states, frames = frames)
    h.open(3L)
    h.state(3L, "live")
    h.frame(3L, 1L, key = true)
    token.decoded(frames[0])
    assertEquals(live(stale = false), states.last())

    // Promote onto rotated socket; Host sends OPEN + STATE("live") but stalls before any frame.
    h.client.promoteRotatedSubscriptionsLocked("Bearer rotated-stalled")
    h.open(7L)
    h.state(7L, "live")
    h.advance(999L)
    assertEquals(live(stale = false), states.last())

    // At 1 s without a frame on the rotated socket, channel flips stale, requests a keyframe,
    // and arms the normal 6 s no-picture watchdog.
    h.advance(1L)
    assertEquals(live(stale = true), states.last())
    assertEquals(1, h.keyRequests)
    h.advance(6_000L)
    assertEquals(MediaViewState(MediaViewPhase.FAILED, "no-picture", true), states.last())
  }

  @Test
  fun rotatedChannelKeepsDeadlineUntilFrameDecodesAndRetriesTransientRotationFailures() {
    val h = LinkHarness()
    val states = ArrayList<MediaViewState>()
    val frames = ArrayList<MediaFrameHeader>()
    val dialedTokens = ArrayList<String>()
    h.client.authRotationOverrideForTesting = { dialedTokens.add(it) }
    val token = h.subscribe(states = states, frames = frames)
    h.open(3L)
    h.state(3L, "live")
    h.frame(3L, 1L, key = true)
    token.decoded(frames[0])
    assertEquals(live(stale = false), states.last())

    // Transient successor dial failure keeps live stream up and retries rotation on backoff,
    // AND re-delivering the same token also retries cleanly.
    h.client.updateAuthHeaderLocked("Bearer fresh-token")
    assertEquals(listOf("Bearer fresh-token"), dialedTokens)
    h.client.failAuthRotationLocked("Bearer fresh-token", 1006, authRejected = false)
    assertEquals(live(stale = false), states.last())
    h.advance(1_000L)
    assertEquals(listOf("Bearer fresh-token", "Bearer fresh-token"), dialedTokens)
    h.client.failAuthRotationLocked("Bearer fresh-token", 1006, authRejected = false)
    h.client.updateAuthHeaderLocked("Bearer fresh-token")
    assertEquals(listOf("Bearer fresh-token", "Bearer fresh-token", "Bearer fresh-token"), dialedTokens)

    // Promote onto rotated socket; a frame arrives and is released undecoded -> deadline stays armed!
    h.client.promoteRotatedSubscriptionsLocked("Bearer fresh-token")
    h.open(8L)
    h.state(8L, "live")
    h.frame(8L, 1L, key = true)
    token.released(frames[1])
    h.advance(1_000L)
    assertEquals(live(stale = true), states.last())
    assertEquals(1, h.keyRequests)
    h.advance(6_000L)
    assertEquals(MediaViewState(MediaViewPhase.FAILED, "no-picture", true), states.last())
  }

}
