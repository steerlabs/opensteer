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
}
