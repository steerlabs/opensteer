package com.opensteer.display

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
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
    assertEquals(1, config.body.geometryRevision)

    val replayBytes = fromHex(v["replayThroughHex"] as String)
    val replay = MediaWire.decode(replayBytes) as MediaWireRecord.ReplayThrough
    assertEquals(0x01020304L, replay.stream)
    assertEquals(3L, replay.body.epoch)
    assertEquals(14L, replay.body.sequence)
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

  @Test
  fun joiningControlViewOmitsHaveDowngradingResubscribesWatchAndCaughtUpFires() {
    val scheduler = object : MediaLinkScheduler {
      override fun post(runnable: Runnable) = runnable.run()
      override fun postDelayed(runnable: Runnable, delayMs: Long) = Unit
      override fun removeCallbacks(runnable: Runnable) = Unit
    }
    val client = NativeMediaLinkClient(
      httpClient = null,
      scheduler = scheduler,
      endpointUrl = "",
      initialAuthHeader = "",
      apiVersion = "1",
      onEmpty = {},
    )
    val sent = ArrayList<MediaWireRecord>()
    client.socketOpen = true
    client.sendOverrideForTesting = { raw ->
      sent.add(MediaWire.decode(raw))
    }

    val watchCaughtUp = ArrayList<Long>()
    val watchToken = client.subscribeLocked(
      sessionId = "bsn_demand",
      surfaceId = "tab_demand",
      mode = "watch",
      maxLongSide = 480,
      callbacks = object : MediaSubscriptionCallbacks {
        override fun onStatus(status: String, reason: String?) = Unit
        override fun onCaughtUp(epoch: Long) {
          watchCaughtUp.add(epoch)
        }
        override fun onConfig(config: MediaConfigBody) = Unit
        override fun onReplayThrough(replay: MediaReplayThroughBody) = Unit
        override fun onFrame(header: MediaFrameHeader, payload: ByteArray) = Unit
        override fun onPoster(header: MediaPosterHeader, payload: ByteArray) = Unit
      },
    )

    val initialSub = sent.last() as MediaWireRecord.Subscribe
    assertEquals("watch", initialSub.body.mode)
    assertEquals(480, initialSub.body.maxLongSide)
    assertEquals(null, initialSub.body.have)

    // Helper to build control records in wire format for feeding handleRecordLocked.
    fun encodeControl(type: Int, stream: Long, json: String): ByteArray {
      val jsonBytes = json.toByteArray(Charsets.UTF_8)
      val buf = java.nio.ByteBuffer.allocate(12 + jsonBytes.size).order(java.nio.ByteOrder.LITTLE_ENDIAN)
      buf.put(0, MediaWireConstants.VERSION.toByte())
      buf.put(1, type.toByte())
      buf.putShort(2, 0)
      buf.putInt(4, stream.toInt())
      buf.putInt(8, jsonBytes.size)
      System.arraycopy(jsonBytes, 0, buf.array(), 12, jsonBytes.size)
      return buf.array()
    }

    client.handleRecordLocked(
      encodeControl(
        MediaRecordType.OPEN,
        5L,
        """{"sessionId":"bsn_demand","surfaceId":"tab_demand","codec":1,"requestId":"${initialSub.body.requestId}","instanceId":"inst-demand"}""",
      ),
    )
    client.handleRecordLocked(
      encodeControl(
        MediaRecordType.CONFIG,
        5L,
        """{"epoch":7,"codec":1,"viewportWidth":1280,"viewportHeight":800,"captureWidth":1280,"captureHeight":800,"deviceScaleFactor":1,"geometryRevision":1}""",
      ),
    )
    client.handleRecordLocked(encodeControl(MediaRecordType.STATE, 5L, """{"state":"live","epoch":7}"""))
    assertEquals(emptyList<Long>(), watchCaughtUp)

    val frameHeader = MediaFrameHeader(
      flags = MediaFrameFlags.KEY,
      codec = MediaCodecId.H264_ANNEX_B,
      stream = 5L,
      epoch = 7L,
      sequence = 12L,
      keySequence = 12L,
      payloadLength = 4,
      ptsMicros = 1_000L,
      width = 1280,
      height = 800,
    )
    client.handleRecordLocked(MediaWire.encodeFrame(frameHeader, byteArrayOf(0, 0, 0, 1)))

    // STATE(live, caughtUp=true) invokes onCaughtUp(7L).
    client.handleRecordLocked(
      encodeControl(MediaRecordType.STATE, 5L, """{"state":"live","epoch":7,"caughtUp":true}"""),
    )
    assertEquals(listOf(7L), watchCaughtUp)

    // Joining control view receives cached config AND sends SUBSCRIBE(mode="control") WITHOUT have!
    val controlConfigs = ArrayList<MediaConfigBody>()
    val controlToken = client.subscribeLocked(
      sessionId = "bsn_demand",
      surfaceId = "tab_demand",
      mode = "control",
      maxLongSide = 1920,
      callbacks = object : MediaSubscriptionCallbacks {
        override fun onStatus(status: String, reason: String?) = Unit
        override fun onConfig(config: MediaConfigBody) {
          controlConfigs.add(config)
        }
        override fun onReplayThrough(replay: MediaReplayThroughBody) = Unit
        override fun onFrame(header: MediaFrameHeader, payload: ByteArray) = Unit
        override fun onPoster(header: MediaPosterHeader, payload: ByteArray) = Unit
      },
    )
    assertEquals(1, controlConfigs.size)
    assertEquals(7L, controlConfigs[0].epoch)
    val upgradeSub = sent.last() as MediaWireRecord.Subscribe
    assertEquals("control", upgradeSub.body.mode)
    assertEquals(1920, upgradeSub.body.maxLongSide)
    assertEquals(null, upgradeSub.body.have)

    // Host replays frame 12 so `have` is populated again.
    client.handleRecordLocked(
      encodeControl(
        MediaRecordType.OPEN,
        5L,
        """{"sessionId":"bsn_demand","surfaceId":"tab_demand","codec":1,"requestId":"${upgradeSub.body.requestId}","instanceId":"inst-demand"}""",
      ),
    )
    client.handleRecordLocked(MediaWire.encodeFrame(frameHeader, byteArrayOf(0, 0, 0, 1)))

    // Last control leaves while watch stays -> re-sends SUBSCRIBE(mode="watch", maxLongSide=480) WITH have!
    client.unsubscribeTokenLocked(controlToken)
    val downgradeSub = sent.last() as MediaWireRecord.Subscribe
    assertEquals("watch", downgradeSub.body.mode)
    assertEquals(480, downgradeSub.body.maxLongSide)
    assertEquals(MediaHaveCursor(7L, 12L, "inst-demand"), downgradeSub.body.have)

    // Last watch leaves -> sends UNSUBSCRIBE.
    client.unsubscribeTokenLocked(watchToken)
    assertTrue(sent.last() is MediaWireRecord.Unsubscribe)
  }
}
