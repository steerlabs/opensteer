package com.opensteer.display

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets

/**
 * Binary wire v1 codec matching `@opensteer/media` and `MediaWire.swift` byte-for-byte.
 * Pure Kotlin + `ByteBuffer(LITTLE_ENDIAN)` with zero Android SDK dependencies so
 * hot-path FRAME/ACK/KEYREQ/RATE never touch JSON and unit tests run on plain JVM.
 */
object MediaWireConstants {
  const val VERSION: Int = 1
  const val FRAME_HEADER_BYTES: Int = 40
  const val ACK_RECORD_BYTES: Int = 16
  const val KEY_REQ_RECORD_BYTES: Int = 12
  const val RATE_RECORD_BYTES: Int = 16
  const val POSTER_HEADER_BYTES: Int = 20
  const val CONTROL_HEADER_BYTES: Int = 12
  const val MAX_CONTROL_JSON_BYTES: Int = 16_384
  const val MAX_POSTER_PAYLOAD_BYTES: Int = 512 * 1_024
  const val MAX_FRAME_PAYLOAD_BYTES: Int = 8 * 1_024 * 1_024
  const val UPDATE_REQUIRED_CLOSE_CODE: Int = 4010
}

object MediaRecordType {
  const val FRAME: Int = 1
  const val ACK: Int = 2
  const val KEY_REQ: Int = 3
  const val RATE: Int = 4
  const val POSTER: Int = 5
  const val OPEN: Int = 10
  const val CONFIG: Int = 11
  const val STATE: Int = 12
  const val SUBSCRIBE: Int = 13
  const val UNSUBSCRIBE: Int = 14
  const val CLOSE: Int = 16
}

object MediaCodecId {
  const val H264_ANNEX_B: Int = 1
  const val JPEG: Int = 2
}

object MediaPosterMime {
  const val JPEG: Int = 1
  const val WEBP: Int = 2
}

object MediaFrameFlags {
  const val KEY: Int = 1 shl 0
  const val DISCARDABLE: Int = 1 shl 1
  const val REFINE: Int = 1 shl 2
}

class MediaWireVersionException(val version: Int) : RuntimeException("Unsupported media wire version $version")
class MediaWireFormatException(message: String) : RuntimeException(message)

data class MediaFrameHeader(
  val flags: Int,
  val codec: Int,
  val stream: Long,
  val epoch: Long,
  val sequence: Long,
  val keySequence: Long,
  val payloadLength: Int,
  val ptsMicros: Long,
  val width: Int,
  val height: Int,
) {
  val isKey: Boolean get() = (flags and MediaFrameFlags.KEY) != 0
}

data class MediaPosterHeader(
  val mime: Int,
  val stream: Long,
  val epoch: Long,
  val width: Int,
  val height: Int,
  val payloadLength: Int,
)

data class MediaCropRect(val x: Double, val y: Double, val width: Double, val height: Double)

data class MediaConfigBody(
  val epoch: Long,
  val codec: Int,
  val viewportWidth: Double,
  val viewportHeight: Double,
  val captureWidth: Double,
  val captureHeight: Double,
  val deviceScaleFactor: Double,
  val geometryRevision: Long,
  val captureRevision: Int? = null,
  val crop: MediaCropRect? = null,
  val displayWindow: Boolean? = null,
)

data class MediaOpenBody(
  val sessionId: String? = null,
  val surfaceId: String? = null,
  val codec: Int? = null,
  val requestId: String? = null,
)

data class MediaStateBody(
  val state: String,
  val epoch: Long,
  val reason: String? = null,
)
data class MediaCloseBody(
  val reason: String? = null,
  val code: Int? = null,
  val requestId: String? = null,
  val tryAgain: Boolean? = null,
)
sealed interface MediaDisplaySource {
  data class TaskSession(val sessionId: String, val appKey: String?) : MediaDisplaySource
  data class OwnerView(val viewId: String, val generation: Long) : MediaDisplaySource
  data class Tab(val tabId: String) : MediaDisplaySource
}

sealed interface MediaSubscribeTarget {
  data class Browser(val sessionId: String, val surfaceId: String) : MediaSubscribeTarget
  data class Display(val source: MediaDisplaySource) : MediaSubscribeTarget
}

data class MediaSubscribeBody(
  val requestId: String,
  val target: MediaSubscribeTarget,
  val mode: String,
  /** The largest picture this device decodes; the stream never exceeds its viewers' smallest. */
  val maxLongSide: Int,
  /** The long side the view shows now; later changes travel as viewer `RATE.maxLongSide`. */
  val viewLongSide: Int,
)
data class MediaUnsubscribeBody(
  val stream: Long? = null,
  val requestId: String? = null,
)

/**
 * Immutable zero-copy slice over a backing [ByteArray]. Callers must never mutate [bytes];
 * hot paths pass `(bytes, offset, length)` directly to `ByteBuffer.put` and `BitmapFactory.decodeByteArray`.
 */
class MediaByteSlice(
  val bytes: ByteArray,
  val offset: Int = 0,
  val length: Int = bytes.size - offset,
) {
  init {
    require(offset >= 0 && length >= 0 && offset <= bytes.size - length) {
      "MediaByteSlice out of bounds: offset=$offset length=$length size=${bytes.size}"
    }
  }

  /** Copies the slice into a standalone array for encoding helpers and unit tests. */
  fun toByteArray(): ByteArray = bytes.copyOfRange(offset, offset + length)

  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is MediaByteSlice || length != other.length) return false
    for (i in 0 until length) {
      if (bytes[offset + i] != other.bytes[other.offset + i]) return false
    }
    return true
  }

  override fun hashCode(): Int {
    var result = 1
    for (i in 0 until length) {
      result = 31 * result + bytes[offset + i]
    }
    return result
  }
}

sealed class MediaWireRecord {
  data class Frame(val header: MediaFrameHeader, val payload: MediaByteSlice) : MediaWireRecord()
  data class Ack(val stream: Long, val epoch: Long, val sequence: Long) : MediaWireRecord()
  data class KeyReq(val stream: Long, val epoch: Long) : MediaWireRecord()
  data class Rate(val stream: Long, val maxBitrateBps: Long, val maxFps: Long, val maxLongSide: Int) : MediaWireRecord()
  data class Poster(val header: MediaPosterHeader, val payload: MediaByteSlice) : MediaWireRecord()
  data class Open(val stream: Long, val body: MediaOpenBody) : MediaWireRecord()
  data class Config(val stream: Long, val body: MediaConfigBody) : MediaWireRecord()
  data class State(val stream: Long, val body: MediaStateBody) : MediaWireRecord()
  data class Subscribe(val stream: Long, val body: MediaSubscribeBody) : MediaWireRecord()
  data class Unsubscribe(val stream: Long, val body: MediaUnsubscribeBody) : MediaWireRecord()
  data class Close(val stream: Long, val body: MediaCloseBody) : MediaWireRecord()
}

object MediaWire {
  private fun buf(bytes: ByteArray): ByteBuffer =
    ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)

  private fun alloc(size: Int): ByteBuffer =
    ByteBuffer.allocate(size).order(ByteOrder.LITTLE_ENDIAN)

  private fun u16(b: ByteBuffer, offset: Int): Int = b.getShort(offset).toInt() and 0xffff
  private fun u32(b: ByteBuffer, offset: Int): Long = b.getInt(offset).toLong() and 0xffff_ffffL

  fun encodeAck(stream: Long, epoch: Long, sequence: Long): ByteArray {
    val b = alloc(MediaWireConstants.ACK_RECORD_BYTES)
    b.put(0, MediaWireConstants.VERSION.toByte())
    b.put(1, MediaRecordType.ACK.toByte())
    b.putShort(2, 0)
    b.putInt(4, stream.toInt())
    b.putInt(8, epoch.toInt())
    b.putInt(12, sequence.toInt())
    return b.array()
  }

  fun encodeKeyReq(stream: Long, epoch: Long): ByteArray {
    val b = alloc(MediaWireConstants.KEY_REQ_RECORD_BYTES)
    b.put(0, MediaWireConstants.VERSION.toByte())
    b.put(1, MediaRecordType.KEY_REQ.toByte())
    b.putShort(2, 0)
    b.putInt(4, stream.toInt())
    b.putInt(8, epoch.toInt())
    return b.array()
  }

  fun encodeRate(stream: Long, maxBitrateBps: Long, maxFps: Long, maxLongSide: Int): ByteArray {
    val b = alloc(MediaWireConstants.RATE_RECORD_BYTES)
    b.put(0, MediaWireConstants.VERSION.toByte())
    b.put(1, MediaRecordType.RATE.toByte())
    b.putShort(2, maxLongSide.toShort())
    b.putInt(4, stream.toInt())
    b.putInt(8, maxBitrateBps.toInt())
    b.putInt(12, maxFps.toInt())
    return b.array()
  }

  fun encodeFrame(header: MediaFrameHeader, payload: ByteArray): ByteArray =
    encodeFrame(header, MediaByteSlice(payload, 0, payload.size))

  fun encodeFrame(header: MediaFrameHeader, payload: MediaByteSlice): ByteArray {
    if (payload.length > MediaWireConstants.MAX_FRAME_PAYLOAD_BYTES) {
      throw MediaWireFormatException("Frame payload exceeds maximum size")
    }
    val b = alloc(MediaWireConstants.FRAME_HEADER_BYTES + payload.length)
    b.put(0, MediaWireConstants.VERSION.toByte())
    b.put(1, MediaRecordType.FRAME.toByte())
    b.put(2, header.flags.toByte())
    b.put(3, header.codec.toByte())
    b.putInt(4, header.stream.toInt())
    b.putInt(8, header.epoch.toInt())
    b.putInt(12, header.sequence.toInt())
    b.putInt(16, header.keySequence.toInt())
    b.putInt(20, payload.length)
    b.putLong(24, header.ptsMicros)
    b.putShort(32, header.width.toShort())
    b.putShort(34, header.height.toShort())
    b.putInt(36, 0)
    System.arraycopy(
      payload.bytes,
      payload.offset,
      b.array(),
      MediaWireConstants.FRAME_HEADER_BYTES,
      payload.length,
    )
    return b.array()
  }

  fun encodeSubscribe(body: MediaSubscribeBody): ByteArray {
    val sb = StringBuilder(160)
    sb.append('{')
    sb.append("\"requestId\":\"").append(escapeJson(body.requestId)).append('"')
    sb.append(",\"target\":").append(encodeTarget(body.target))
    sb.append(",\"mode\":\"").append(escapeJson(body.mode)).append('"')
    sb.append(",\"maxLongSide\":").append(body.maxLongSide)
    sb.append(",\"viewLongSide\":").append(body.viewLongSide)
    sb.append('}')
    return encodeControlJson(MediaRecordType.SUBSCRIBE, 0L, sb.toString())
  }

  private fun jsonString(value: String): String = "\"${escapeJson(value)}\""

  private fun encodeTarget(target: MediaSubscribeTarget): String = when (target) {
    is MediaSubscribeTarget.Browser ->
      """{"kind":"browser","sessionId":${jsonString(target.sessionId)},"surfaceId":${jsonString(target.surfaceId)}}"""
    is MediaSubscribeTarget.Display -> {
      val source = when (val source = target.source) {
        is MediaDisplaySource.TaskSession -> {
          val app = source.appKey?.let { ""","appKey":${jsonString(it)}""" } ?: ""
          """{"kind":"task-session","sessionId":${jsonString(source.sessionId)}$app}"""
        }
        is MediaDisplaySource.OwnerView ->
          """{"kind":"owner-view","viewId":${jsonString(source.viewId)},"generation":${source.generation}}"""
        is MediaDisplaySource.Tab -> """{"kind":"tab","tabId":${jsonString(source.tabId)}}"""
      }
      """{"kind":"display","source":$source}"""
    }
  }

  internal fun decodeTarget(target: Map<*, *>): MediaSubscribeTarget {
    return when (target["kind"]) {
      "browser" -> MediaSubscribeTarget.Browser(
        target["sessionId"] as String,
        target["surfaceId"] as String,
      )
      "display" -> {
        val source = target["source"] as Map<*, *>
        MediaSubscribeTarget.Display(when (source["kind"]) {
          "task-session" -> MediaDisplaySource.TaskSession(source["sessionId"] as String, source["appKey"] as String?)
          "owner-view" -> {
            val number = (source["generation"] as Number).toDouble()
            val generation = number.toLong()
            if (generation !in 1L..9_007_199_254_740_991L || generation.toDouble() != number) {
              throw MediaWireFormatException("Invalid owner view generation")
            }
            MediaDisplaySource.OwnerView(source["viewId"] as String, generation)
          }
          "tab" -> MediaDisplaySource.Tab(source["tabId"] as String)
          else -> throw MediaWireFormatException("Unknown display source")
        })
      }
      else -> throw MediaWireFormatException("Unknown media target")
    }
  }

  fun encodeUnsubscribe(stream: Long?, requestId: String?): ByteArray {
    val sb = StringBuilder(64)
    sb.append('{')
    var first = true
    if (stream != null) {
      sb.append("\"stream\":").append(stream)
      first = false
    }
    if (requestId != null) {
      if (!first) sb.append(',')
      sb.append("\"requestId\":\"").append(escapeJson(requestId)).append('"')
    }
    sb.append('}')
    return encodeControlJson(MediaRecordType.UNSUBSCRIBE, stream ?: 0L, sb.toString())
  }

  /** A producer's OPEN, naming the codec it sends. Byte-exact with `@opensteer/media`. */
  fun encodeOpen(stream: Long, codec: Int): ByteArray =
    encodeControlJson(MediaRecordType.OPEN, stream, "{\"codec\":$codec}")

  /** A producer's CONFIG, keys in the order `@opensteer/media` writes them so the bytes match. */
  fun encodeConfig(stream: Long, body: MediaConfigBody): ByteArray {
    val sb = StringBuilder(256)
    sb.append("{\"epoch\":").append(body.epoch)
    sb.append(",\"codec\":").append(body.codec)
    sb.append(",\"viewportWidth\":").append(jsonNumber(body.viewportWidth))
    sb.append(",\"viewportHeight\":").append(jsonNumber(body.viewportHeight))
    sb.append(",\"captureWidth\":").append(jsonNumber(body.captureWidth))
    sb.append(",\"captureHeight\":").append(jsonNumber(body.captureHeight))
    sb.append(",\"deviceScaleFactor\":").append(jsonNumber(body.deviceScaleFactor))
    sb.append(",\"geometryRevision\":").append(body.geometryRevision)
    if (body.captureRevision != null) sb.append(",\"captureRevision\":").append(body.captureRevision)
    body.crop?.let { crop ->
      sb.append(",\"crop\":{\"x\":").append(jsonNumber(crop.x)).append(",\"y\":").append(jsonNumber(crop.y))
      sb.append(",\"width\":").append(jsonNumber(crop.width)).append(",\"height\":").append(jsonNumber(crop.height)).append('}')
    }
    if (body.displayWindow == true) sb.append(",\"displayWindow\":true")
    sb.append('}')
    return encodeControlJson(MediaRecordType.CONFIG, stream, sb.toString())
  }

  /** A producer's CLOSE: it ended on its own, for `reason`. */
  fun encodeClose(stream: Long, reason: String): ByteArray =
    encodeControlJson(MediaRecordType.CLOSE, stream, "{\"reason\":\"${escapeJson(reason)}\"}")

  /** A finite number as JavaScript's `JSON.stringify` writes it: integers bare, others shortest. */
  internal fun jsonNumber(value: Double): String {
    if (!value.isFinite()) throw MediaWireFormatException("Non-finite control number")
    return if (value == Math.rint(value) && Math.abs(value) < 1e15) value.toLong().toString() else value.toString()
  }

  private fun encodeControlJson(type: Int, stream: Long, json: String): ByteArray {
    val jsonBytes = json.toByteArray(StandardCharsets.UTF_8)
    if (jsonBytes.size > MediaWireConstants.MAX_CONTROL_JSON_BYTES) {
      throw MediaWireFormatException("Control JSON exceeds limit")
    }
    val b = alloc(MediaWireConstants.CONTROL_HEADER_BYTES + jsonBytes.size)
    b.put(0, MediaWireConstants.VERSION.toByte())
    b.put(1, type.toByte())
    b.putShort(2, 0)
    b.putInt(4, stream.toInt())
    b.putInt(8, jsonBytes.size)
    System.arraycopy(jsonBytes, 0, b.array(), MediaWireConstants.CONTROL_HEADER_BYTES, jsonBytes.size)
    return b.array()
  }

  fun decode(data: ByteArray): MediaWireRecord {
    if (data.size < 8) throw MediaWireFormatException("Truncated media record")
    val b = buf(data)
    val version = data[0].toInt() and 0xff
    if (version != MediaWireConstants.VERSION) throw MediaWireVersionException(version)
    val type = data[1].toInt() and 0xff
    val stream = u32(b, 4)

    return when (type) {
      MediaRecordType.FRAME -> {
        if (data.size < MediaWireConstants.FRAME_HEADER_BYTES) throw MediaWireFormatException("Truncated FRAME")
        val flags = data[2].toInt() and 0xff
        val codec = data[3].toInt() and 0xff
        if (codec != MediaCodecId.H264_ANNEX_B && codec != MediaCodecId.JPEG) {
          throw MediaWireFormatException("Invalid codec $codec")
        }
        val payloadLen = u32(b, 20).toInt()
        if (payloadLen < 0 || payloadLen > MediaWireConstants.MAX_FRAME_PAYLOAD_BYTES ||
          data.size != MediaWireConstants.FRAME_HEADER_BYTES + payloadLen
        ) {
          throw MediaWireFormatException("Invalid FRAME payload length")
        }
        val header = MediaFrameHeader(
          flags = flags,
          codec = codec,
          stream = stream,
          epoch = u32(b, 8),
          sequence = u32(b, 12),
          keySequence = u32(b, 16),
          payloadLength = payloadLen,
          ptsMicros = b.getLong(24),
          width = u16(b, 32),
          height = u16(b, 34),
        )
        MediaWireRecord.Frame(
          header,
          MediaByteSlice(data, MediaWireConstants.FRAME_HEADER_BYTES, payloadLen),
        )
      }

      MediaRecordType.ACK -> {
        if (data.size != MediaWireConstants.ACK_RECORD_BYTES) throw MediaWireFormatException("Invalid ACK size")
        MediaWireRecord.Ack(stream, u32(b, 8), u32(b, 12))
      }

      MediaRecordType.KEY_REQ -> {
        if (data.size != MediaWireConstants.KEY_REQ_RECORD_BYTES) throw MediaWireFormatException("Invalid KEYREQ size")
        MediaWireRecord.KeyReq(stream, u32(b, 8))
      }

      MediaRecordType.RATE -> {
        if (data.size != MediaWireConstants.RATE_RECORD_BYTES) throw MediaWireFormatException("Invalid RATE size")
        MediaWireRecord.Rate(stream, u32(b, 8), u32(b, 12), u16(b, 2))
      }

      MediaRecordType.POSTER -> {
        if (data.size < MediaWireConstants.POSTER_HEADER_BYTES) throw MediaWireFormatException("Truncated POSTER")
        val mime = data[2].toInt() and 0xff
        if (mime != MediaPosterMime.JPEG && mime != MediaPosterMime.WEBP) {
          throw MediaWireFormatException("Invalid poster mime $mime")
        }
        val payloadLen = u32(b, 16).toInt()
        if (payloadLen < 0 || payloadLen > MediaWireConstants.MAX_POSTER_PAYLOAD_BYTES ||
          data.size != MediaWireConstants.POSTER_HEADER_BYTES + payloadLen
        ) {
          throw MediaWireFormatException("Invalid POSTER payload length")
        }
        val header = MediaPosterHeader(
          mime = mime,
          stream = stream,
          epoch = u32(b, 8),
          width = u16(b, 12),
          height = u16(b, 14),
          payloadLength = payloadLen,
        )
        MediaWireRecord.Poster(
          header,
          MediaByteSlice(data, MediaWireConstants.POSTER_HEADER_BYTES, payloadLen),
        )
      }

      MediaRecordType.OPEN,
      MediaRecordType.CONFIG,
      MediaRecordType.STATE,
      MediaRecordType.SUBSCRIBE,
      MediaRecordType.UNSUBSCRIBE,
      MediaRecordType.CLOSE -> {
        if (data.size < MediaWireConstants.CONTROL_HEADER_BYTES) throw MediaWireFormatException("Truncated control")
        val jsonLen = u32(b, 8).toInt()
        if (jsonLen < 0 || jsonLen > MediaWireConstants.MAX_CONTROL_JSON_BYTES ||
          data.size != MediaWireConstants.CONTROL_HEADER_BYTES + jsonLen
        ) {
          throw MediaWireFormatException("Invalid control JSON length")
        }
        val text = String(data, MediaWireConstants.CONTROL_HEADER_BYTES, jsonLen, StandardCharsets.UTF_8)
        val map = MiniJson.parseObject(text)
        when (type) {
          MediaRecordType.OPEN -> MediaWireRecord.Open(
            stream = stream,
            body = MediaOpenBody(
              sessionId = map["sessionId"] as? String,
              surfaceId = map["surfaceId"] as? String,
              codec = (map["codec"] as? Number)?.toInt(),
              requestId = map["requestId"] as? String,
            ),
          )
          MediaRecordType.CONFIG -> {
            @Suppress("UNCHECKED_CAST")
            val cropMap = map["crop"] as? Map<String, Any?>
            val crop = if (cropMap != null) {
              MediaCropRect(
                x = (cropMap["x"] as? Number)?.toDouble() ?: 0.0,
                y = (cropMap["y"] as? Number)?.toDouble() ?: 0.0,
                width = (cropMap["width"] as? Number)?.toDouble() ?: 0.0,
                height = (cropMap["height"] as? Number)?.toDouble() ?: 0.0,
              )
            } else null
            MediaWireRecord.Config(
              stream = stream,
              body = MediaConfigBody(
                epoch = (map["epoch"] as Number).toLong(),
                codec = (map["codec"] as Number).toInt(),
                viewportWidth = (map["viewportWidth"] as Number).toDouble(),
                viewportHeight = (map["viewportHeight"] as Number).toDouble(),
                captureWidth = (map["captureWidth"] as Number).toDouble(),
                captureHeight = (map["captureHeight"] as Number).toDouble(),
                deviceScaleFactor = (map["deviceScaleFactor"] as Number).toDouble(),
                geometryRevision = (map["geometryRevision"] as Number).toLong(),
                displayWindow = map["displayWindow"]?.let {
                  if (it != true) throw MediaWireFormatException("Invalid CONFIG.displayWindow")
                  true
                },
                captureRevision = (map["captureRevision"] as? Number)?.toInt(),
                crop = crop,
              ),
            )
          }
          MediaRecordType.STATE -> {
            val state = map["state"] as String
            val epoch = (map["epoch"] as Number).toDouble()
            val reason = map["reason"] as String?
            if (state !in setOf("starting", "live", "asleep", "protected", "failed") ||
              epoch.toLong() !in 0L..0xffffffffL || epoch.toLong().toDouble() != epoch ||
              (reason != null && reason.length !in 1..256) || (state == "protected" && reason == null)
            ) {
              throw MediaWireFormatException("Invalid STATE")
            }
            MediaWireRecord.State(stream, MediaStateBody(state, epoch.toLong(), reason))
          }
          MediaRecordType.SUBSCRIBE -> MediaWireRecord.Subscribe(
            stream = stream,
            body = MediaSubscribeBody(
              requestId = map["requestId"] as String,
              target = decodeTarget(map["target"] as Map<*, *>),
              mode = map["mode"] as String,
              maxLongSide = (map["maxLongSide"] as Number).toInt(),
              viewLongSide = (map["viewLongSide"] as Number).toInt(),
            ),
          )
          MediaRecordType.UNSUBSCRIBE -> MediaWireRecord.Unsubscribe(
            stream = stream,
            body = MediaUnsubscribeBody(
              stream = (map["stream"] as? Number)?.toLong(),
              requestId = map["requestId"] as? String,
            ),
          )
          MediaRecordType.CLOSE -> MediaWireRecord.Close(
            stream = stream,
            body = MediaCloseBody(
              reason = map["reason"] as? String,
              code = (map["code"] as? Number)?.toInt(),
              requestId = map["requestId"] as? String,
              tryAgain = map["tryAgain"] as? Boolean,
            ),
          )
          else -> throw MediaWireFormatException("Unexpected control record type $type")
        }
      }

      else -> throw MediaWireFormatException("Unknown media record type $type")
    }
  }

  /** A string's body as JavaScript's `JSON.stringify` writes it. */
  internal fun escapeJson(s: String): String {
    val sb = StringBuilder(s.length)
    for (ch in s) {
      when (ch) {
        '"' -> sb.append("\\\"")
        '\\' -> sb.append("\\\\")
        '\b' -> sb.append("\\b")
        '\u000C' -> sb.append("\\f")
        '\n' -> sb.append("\\n")
        '\r' -> sb.append("\\r")
        '\t' -> sb.append("\\t")
        else -> if (ch < ' ') sb.append(String.format("\\u%04x", ch.code)) else sb.append(ch)
      }
    }
    return sb.toString()
  }
}

/** Tiny strict recursive-descent JSON parser for bounded <=16 KiB control records (plain JVM compatible). */
internal object MiniJson {
  fun parseObject(input: String): Map<String, Any?> {
    val p = Parser(input)
    p.skipWs()
    val result = p.readObject()
    p.skipWs()
    if (p.pos != input.length) throw MediaWireFormatException("Trailing JSON content")
    return result
  }

  private class Parser(val s: String) {
    var pos = 0

    fun skipWs() {
      while (pos < s.length && s[pos].isWhitespace()) pos++
    }

    fun readValue(): Any? {
      skipWs()
      if (pos >= s.length) throw MediaWireFormatException("Unexpected end of JSON")
      return when (s[pos]) {
        '{' -> readObject()
        '[' -> readArray()
        '"' -> readString()
        't' -> { expect("true"); true }
        'f' -> { expect("false"); false }
        'n' -> { expect("null"); null }
        else -> readNumber()
      }
    }

    fun readArray(): List<Any?> {
      if (pos >= s.length || s[pos] != '[') throw MediaWireFormatException("Expected '['")
      pos++
      val list = ArrayList<Any?>()
      skipWs()
      if (pos < s.length && s[pos] == ']') {
        pos++
        return list
      }
      while (true) {
        list.add(readValue())
        skipWs()
        if (pos >= s.length) throw MediaWireFormatException("Unterminated array")
        when (s[pos]) {
          ',' -> pos++
          ']' -> { pos++; return list }
          else -> throw MediaWireFormatException("Expected ',' or ']'")
        }
      }
    }

    fun readObject(): Map<String, Any?> {
      if (pos >= s.length || s[pos] != '{') throw MediaWireFormatException("Expected '{'")
      pos++
      val map = LinkedHashMap<String, Any?>()
      skipWs()
      if (pos < s.length && s[pos] == '}') {
        pos++
        return map
      }
      while (true) {
        skipWs()
        val key = readString()
        skipWs()
        if (pos >= s.length || s[pos] != ':') throw MediaWireFormatException("Expected ':'")
        pos++
        map[key] = readValue()
        skipWs()
        if (pos >= s.length) throw MediaWireFormatException("Unterminated object")
        when (s[pos]) {
          ',' -> pos++
          '}' -> { pos++; return map }
          else -> throw MediaWireFormatException("Expected ',' or '}'")
        }
      }
    }

    fun readString(): String {
      if (pos >= s.length || s[pos] != '"') throw MediaWireFormatException("Expected '\"'")
      pos++
      val sb = StringBuilder()
      while (pos < s.length) {
        val c = s[pos++]
        when (c) {
          '"' -> return sb.toString()
          '\\' -> {
            if (pos >= s.length) throw MediaWireFormatException("Invalid escape")
            when (val e = s[pos++]) {
              '"', '\\', '/' -> sb.append(e)
              'b' -> sb.append('\b')
              'f' -> sb.append('\u000C')
              'n' -> sb.append('\n')
              'r' -> sb.append('\r')
              't' -> sb.append('\t')
              'u' -> {
                if (pos + 4 > s.length) throw MediaWireFormatException("Invalid unicode escape")
                val code = s.substring(pos, pos + 4).toInt(16)
                pos += 4
                sb.append(code.toChar())
              }
              else -> throw MediaWireFormatException("Invalid escape \\$e")
            }
          }
          else -> sb.append(c)
        }
      }
      throw MediaWireFormatException("Unterminated string")
    }

    fun readNumber(): Number {
      val start = pos
      if (pos < s.length && s[pos] == '-') pos++
      while (pos < s.length && s[pos].isDigit()) pos++
      var isDouble = false
      if (pos < s.length && s[pos] == '.') {
        isDouble = true
        pos++
        while (pos < s.length && s[pos].isDigit()) pos++
      }
      if (pos < s.length && (s[pos] == 'e' || s[pos] == 'E')) {
        isDouble = true
        pos++
        if (pos < s.length && (s[pos] == '+' || s[pos] == '-')) pos++
        while (pos < s.length && s[pos].isDigit()) pos++
      }
      val token = s.substring(start, pos)
      return if (isDouble) token.toDouble() else token.toLong()
    }

    fun expect(literal: String) {
      if (!s.startsWith(literal, pos)) throw MediaWireFormatException("Expected $literal")
      pos += literal.length
    }
  }
}
