import Foundation

/// Binary wire v1 codec matching `@opensteer/media` byte-for-byte.
/// Little-endian fixed headers so hot-path FRAME/ACK/KEYREQ/RATE never touch JSON.
public enum MediaWireConstants {
  public static let version: UInt8 = 1
  public static let frameHeaderBytes = 40
  public static let ackRecordBytes = 16
  public static let keyReqRecordBytes = 12
  public static let rateRecordBytes = 16
  public static let posterHeaderBytes = 20
  public static let controlHeaderBytes = 12
  public static let maxControlJsonBytes = 16_384
  public static let maxPosterPayloadBytes = 512 * 1_024
  public static let maxFramePayloadBytes = 8 * 1_024 * 1_024
  public static let updateRequiredCloseCode = 4010
}

public enum MediaRecordType: UInt8 {
  case frame = 1
  case ack = 2
  case keyReq = 3
  case rate = 4
  case poster = 5
  case open = 10
  case config = 11
  case state = 12
  case subscribe = 13
  case unsubscribe = 14
  case close = 16
}

public enum MediaCodec: UInt8 {
  case h264AnnexB = 1
  case jpeg = 2
}

public enum MediaPosterMime: UInt8 {
  case jpeg = 1
  case webp = 2
}

public struct MediaFrameFlags: OptionSet {
  public let rawValue: UInt8
  public init(rawValue: UInt8) { self.rawValue = rawValue }
  public static let key = MediaFrameFlags(rawValue: 1 << 0)
  public static let discardable = MediaFrameFlags(rawValue: 1 << 1)
  public static let refine = MediaFrameFlags(rawValue: 1 << 2)
}

public enum MediaWireError: Error, Equatable {
  case unsupportedVersion(UInt8)
  case truncated
  case invalidRecordType(UInt8)
  case invalidCodec(UInt8)
  case invalidMime(UInt8)
  case payloadOutOfBounds
  case invalidControlJson
}

public struct MediaFrameHeader: Equatable {
  public let flags: MediaFrameFlags
  public let codec: MediaCodec
  public let stream: UInt32
  public let epoch: UInt32
  public let sequence: UInt32
  public let keySequence: UInt32
  public let payloadLength: UInt32
  public let ptsMicros: UInt64
  public let width: UInt16
  public let height: UInt16

  public init(flags: MediaFrameFlags, codec: MediaCodec, stream: UInt32, epoch: UInt32, sequence: UInt32,
    keySequence: UInt32, payloadLength: UInt32, ptsMicros: UInt64, width: UInt16, height: UInt16) {
    self.flags = flags
    self.codec = codec
    self.stream = stream
    self.epoch = epoch
    self.sequence = sequence
    self.keySequence = keySequence
    self.payloadLength = payloadLength
    self.ptsMicros = ptsMicros
    self.width = width
    self.height = height
  }

  public var isKey: Bool { flags.contains(.key) }
}

public struct MediaPosterHeader: Equatable {
  public let mime: MediaPosterMime
  public let stream: UInt32
  public let epoch: UInt32
  public let width: UInt16
  public let height: UInt16
  public let payloadLength: UInt32
}

public struct MediaCropRect: Codable, Equatable {
  public let x: Double
  public let y: Double
  public let width: Double
  public let height: Double
}

public struct MediaOpenBody: Codable, Equatable {
  public let sessionId: String?
  public let surfaceId: String?
  public let codec: UInt8?
  public let requestId: String?
}

public struct MediaConfigBody: Codable, Equatable {
  public let epoch: UInt32
  public let codec: UInt8
  public let viewportWidth: Double
  public let viewportHeight: Double
  public let captureWidth: Double
  public let captureHeight: Double
  public let deviceScaleFactor: Double
  public let geometryRevision: Int
  public let captureRevision: Int?
  public let crop: MediaCropRect?
  public let displayWindow: Bool?

  public init(epoch: UInt32, codec: UInt8, viewportWidth: Double, viewportHeight: Double, captureWidth: Double,
    captureHeight: Double, deviceScaleFactor: Double, geometryRevision: Int, captureRevision: Int? = nil,
    crop: MediaCropRect? = nil, displayWindow: Bool? = nil) {
    self.epoch = epoch
    self.codec = codec
    self.viewportWidth = viewportWidth
    self.viewportHeight = viewportHeight
    self.captureWidth = captureWidth
    self.captureHeight = captureHeight
    self.deviceScaleFactor = deviceScaleFactor
    self.geometryRevision = geometryRevision
    self.captureRevision = captureRevision
    self.crop = crop
    self.displayWindow = displayWindow
  }
}

public struct MediaStateBody: Codable, Equatable {
  public let state: String
  public let epoch: UInt32
  public let reason: String?

  public init(state: String, epoch: UInt32, reason: String? = nil) {
    self.state = state
    self.epoch = epoch
    self.reason = reason
  }
}

public struct MediaCloseBody: Codable, Equatable {
  public let reason: String?
  public let code: Int?
  public let requestId: String?
  public let tryAgain: Bool?
}

public enum MediaDisplaySource: Hashable, Codable {
  case taskSession(sessionId: String, appKey: String?)
  case ownerView(viewId: String, generation: Int)
  case tab(tabId: String)

  private enum Key: String, CodingKey { case kind, sessionId, appKey, viewId, generation, tabId }
  private enum Kind: String, Codable { case taskSession = "task-session", ownerView = "owner-view", tab }

  public init(from decoder: Decoder) throws {
    let body = try decoder.container(keyedBy: Key.self)
    switch try body.decode(Kind.self, forKey: .kind) {
    case .taskSession:
      self = .taskSession(sessionId: try body.decode(String.self, forKey: .sessionId),
        appKey: try body.decodeIfPresent(String.self, forKey: .appKey))
    case .ownerView:
      let generation = try body.decode(Int.self, forKey: .generation)
      guard (1...9_007_199_254_740_991).contains(generation) else { throw MediaWireError.invalidControlJson }
      self = .ownerView(viewId: try body.decode(String.self, forKey: .viewId), generation: generation)
    case .tab:
      self = .tab(tabId: try body.decode(String.self, forKey: .tabId))
    }
  }

  public func encode(to encoder: Encoder) throws {
    var body = encoder.container(keyedBy: Key.self)
    switch self {
    case .taskSession(let sessionId, let appKey):
      try body.encode(Kind.taskSession, forKey: .kind)
      try body.encode(sessionId, forKey: .sessionId)
      try body.encodeIfPresent(appKey, forKey: .appKey)
    case .ownerView(let viewId, let generation):
      try body.encode(Kind.ownerView, forKey: .kind)
      try body.encode(viewId, forKey: .viewId)
      try body.encode(generation, forKey: .generation)
    case .tab(let tabId):
      try body.encode(Kind.tab, forKey: .kind)
      try body.encode(tabId, forKey: .tabId)
    }
  }
}

public enum MediaSubscribeTarget: Hashable, Codable {
  case browser(sessionId: String, surfaceId: String)
  case display(source: MediaDisplaySource)

  private enum Key: String, CodingKey { case kind, sessionId, surfaceId, source }
  private enum Kind: String, Codable { case browser, display }

  public init(from decoder: Decoder) throws {
    let body = try decoder.container(keyedBy: Key.self)
    switch try body.decode(Kind.self, forKey: .kind) {
    case .browser:
      self = .browser(sessionId: try body.decode(String.self, forKey: .sessionId),
        surfaceId: try body.decode(String.self, forKey: .surfaceId))
    case .display:
      self = .display(source: try body.decode(MediaDisplaySource.self, forKey: .source))
    }
  }

  public func encode(to encoder: Encoder) throws {
    var body = encoder.container(keyedBy: Key.self)
    switch self {
    case .browser(let sessionId, let surfaceId):
      try body.encode(Kind.browser, forKey: .kind)
      try body.encode(sessionId, forKey: .sessionId)
      try body.encode(surfaceId, forKey: .surfaceId)
    case .display(let source):
      try body.encode(Kind.display, forKey: .kind)
      try body.encode(source, forKey: .source)
    }
  }
}

public struct MediaSubscribeBody: Codable, Equatable {
  public let requestId: String
  public let target: MediaSubscribeTarget
  public let mode: String
  /// The largest picture this device decodes; the stream never exceeds its viewers' smallest.
  public let maxLongSide: Int
  /// The long side the view shows now; later changes travel as viewer `RATE.maxLongSide`.
  public let viewLongSide: Int
}

public struct MediaUnsubscribeBody: Codable, Equatable {
  public let stream: UInt32?
  public let requestId: String?
}

public enum MediaWireRecord: Equatable {
  case frame(MediaFrameHeader, Data)
  case ack(stream: UInt32, epoch: UInt32, sequence: UInt32)
  case keyReq(stream: UInt32, epoch: UInt32)
  case rate(stream: UInt32, maxBitrateBps: UInt32, maxFps: UInt32, maxLongSide: UInt16)
  case poster(MediaPosterHeader, Data)
  case open(stream: UInt32, body: MediaOpenBody)
  case config(stream: UInt32, body: MediaConfigBody)
  case state(stream: UInt32, body: MediaStateBody)
  case subscribe(stream: UInt32, body: MediaSubscribeBody)
  case unsubscribe(stream: UInt32, body: MediaUnsubscribeBody)
  case close(stream: UInt32, body: MediaCloseBody)
}

public enum MediaWire {
  @inline(__always)
  private static func readU16(_ data: Data, at offset: Int) -> UInt16 {
    let b0 = UInt16(data[data.startIndex + offset])
    let b1 = UInt16(data[data.startIndex + offset + 1])
    return b0 | (b1 << 8)
  }

  @inline(__always)
  private static func readU32(_ data: Data, at offset: Int) -> UInt32 {
    let i = data.startIndex + offset
    return UInt32(data[i])
      | (UInt32(data[i + 1]) << 8)
      | (UInt32(data[i + 2]) << 16)
      | (UInt32(data[i + 3]) << 24)
  }

  @inline(__always)
  private static func readU64(_ data: Data, at offset: Int) -> UInt64 {
    let lo = UInt64(readU32(data, at: offset))
    let hi = UInt64(readU32(data, at: offset + 4))
    return lo | (hi << 32)
  }

  @inline(__always)
  private static func appendU16(_ out: inout Data, _ value: UInt16) {
    out.append(UInt8(value & 0xff))
    out.append(UInt8((value >> 8) & 0xff))
  }

  @inline(__always)
  private static func appendU32(_ out: inout Data, _ value: UInt32) {
    out.append(UInt8(value & 0xff))
    out.append(UInt8((value >> 8) & 0xff))
    out.append(UInt8((value >> 16) & 0xff))
    out.append(UInt8((value >> 24) & 0xff))
  }

  @inline(__always)
  private static func appendU64(_ out: inout Data, _ value: UInt64) {
    appendU32(&out, UInt32(value & 0xffff_ffff))
    appendU32(&out, UInt32((value >> 32) & 0xffff_ffff))
  }

  public static func encodeAck(stream: UInt32, epoch: UInt32, sequence: UInt32) -> Data {
    var out = Data()
    out.reserveCapacity(MediaWireConstants.ackRecordBytes)
    out.append(MediaWireConstants.version)
    out.append(MediaRecordType.ack.rawValue)
    appendU16(&out, 0)
    appendU32(&out, stream)
    appendU32(&out, epoch)
    appendU32(&out, sequence)
    return out
  }

  public static func encodeKeyReq(stream: UInt32, epoch: UInt32) -> Data {
    var out = Data()
    out.reserveCapacity(MediaWireConstants.keyReqRecordBytes)
    out.append(MediaWireConstants.version)
    out.append(MediaRecordType.keyReq.rawValue)
    appendU16(&out, 0)
    appendU32(&out, stream)
    appendU32(&out, epoch)
    return out
  }

  public static func encodeRate(
    stream: UInt32,
    maxBitrateBps: UInt32,
    maxFps: UInt32,
    maxLongSide: UInt16
  ) -> Data {
    var out = Data()
    out.reserveCapacity(MediaWireConstants.rateRecordBytes)
    out.append(MediaWireConstants.version)
    out.append(MediaRecordType.rate.rawValue)
    appendU16(&out, maxLongSide)
    appendU32(&out, stream)
    appendU32(&out, maxBitrateBps)
    appendU32(&out, maxFps)
    return out
  }

  public static func encodeFrame(_ header: MediaFrameHeader, payload: Data) throws -> Data {
    guard payload.count <= MediaWireConstants.maxFramePayloadBytes else {
      throw MediaWireError.payloadOutOfBounds
    }
    var out = Data()
    out.reserveCapacity(MediaWireConstants.frameHeaderBytes + payload.count)
    out.append(MediaWireConstants.version)
    out.append(MediaRecordType.frame.rawValue)
    out.append(header.flags.rawValue)
    out.append(header.codec.rawValue)
    appendU32(&out, header.stream)
    appendU32(&out, header.epoch)
    appendU32(&out, header.sequence)
    appendU32(&out, header.keySequence)
    appendU32(&out, UInt32(payload.count))
    appendU64(&out, header.ptsMicros)
    appendU16(&out, header.width)
    appendU16(&out, header.height)
    appendU32(&out, 0)
    out.append(payload)
    return out
  }

  public static func encodeControl<T: Encodable>(type: MediaRecordType, stream: UInt32, body: T) throws -> Data {
    let json = try JSONEncoder().encode(body)
    guard json.count <= MediaWireConstants.maxControlJsonBytes else {
      throw MediaWireError.payloadOutOfBounds
    }
    var out = Data()
    out.reserveCapacity(MediaWireConstants.controlHeaderBytes + json.count)
    out.append(MediaWireConstants.version)
    out.append(type.rawValue)
    appendU16(&out, 0)
    appendU32(&out, stream)
    appendU32(&out, UInt32(json.count))
    out.append(json)
    return out
  }

  /// A producer's OPEN, naming the codec it sends. Byte-exact with `@opensteer/media`.
  public static func encodeOpen(stream: UInt32, codec: MediaCodec) throws -> Data {
    try encodeControlJson(type: .open, stream: stream, json: "{\"codec\":\(codec.rawValue)}")
  }

  /// A producer's CONFIG, keys in the order `@opensteer/media` writes them so the bytes match.
  public static func encodeConfig(stream: UInt32, body: MediaConfigBody) throws -> Data {
    var json = "{\"epoch\":\(body.epoch),\"codec\":\(body.codec)"
    json += ",\"viewportWidth\":\(try jsonNumber(body.viewportWidth))"
    json += ",\"viewportHeight\":\(try jsonNumber(body.viewportHeight))"
    json += ",\"captureWidth\":\(try jsonNumber(body.captureWidth))"
    json += ",\"captureHeight\":\(try jsonNumber(body.captureHeight))"
    json += ",\"deviceScaleFactor\":\(try jsonNumber(body.deviceScaleFactor))"
    json += ",\"geometryRevision\":\(body.geometryRevision)"
    if let captureRevision = body.captureRevision { json += ",\"captureRevision\":\(captureRevision)" }
    if let crop = body.crop {
      json += ",\"crop\":{\"x\":\(try jsonNumber(crop.x)),\"y\":\(try jsonNumber(crop.y))"
      json += ",\"width\":\(try jsonNumber(crop.width)),\"height\":\(try jsonNumber(crop.height))}"
    }
    if body.displayWindow == true { json += ",\"displayWindow\":true" }
    return try encodeControlJson(type: .config, stream: stream, json: json + "}")
  }

  /// A producer's CLOSE: it ended on its own, for `reason`.
  public static func encodeClose(stream: UInt32, reason: String) throws -> Data {
    try encodeControlJson(type: .close, stream: stream, json: "{\"reason\":\(jsonString(reason))}")
  }

  private static func encodeControlJson(type: MediaRecordType, stream: UInt32, json: String) throws -> Data {
    let body = Data(json.utf8)
    guard body.count <= MediaWireConstants.maxControlJsonBytes else { throw MediaWireError.payloadOutOfBounds }
    var out = Data()
    out.reserveCapacity(MediaWireConstants.controlHeaderBytes + body.count)
    out.append(MediaWireConstants.version)
    out.append(type.rawValue)
    appendU16(&out, 0)
    appendU32(&out, stream)
    appendU32(&out, UInt32(body.count))
    out.append(body)
    return out
  }

  /// A finite number as JavaScript's `JSON.stringify` writes it: integers bare, others shortest.
  static func jsonNumber(_ value: Double) throws -> String {
    guard value.isFinite else { throw MediaWireError.invalidControlJson }
    if value.rounded() == value, abs(value) < 1e15 { return String(Int64(value)) }
    return "\(value)"
  }

  /// A string as JavaScript's `JSON.stringify` writes it.
  static func jsonString(_ value: String) -> String {
    var out = "\""
    for scalar in value.unicodeScalars {
      switch scalar {
      case "\"": out += "\\\""
      case "\\": out += "\\\\"
      case "\u{08}": out += "\\b"
      case "\u{0C}": out += "\\f"
      case "\n": out += "\\n"
      case "\r": out += "\\r"
      case "\t": out += "\\t"
      case _ where scalar.value < 0x20: out += String(format: "\\u%04x", scalar.value)
      default: out.unicodeScalars.append(scalar)
      }
    }
    return out + "\""
  }

  public static func decode(_ data: Data) throws -> MediaWireRecord {
    guard data.count >= 8 else { throw MediaWireError.truncated }
    let version = data[data.startIndex]
    guard version == MediaWireConstants.version else {
      throw MediaWireError.unsupportedVersion(version)
    }
    let rawType = data[data.startIndex + 1]
    guard let recordType = MediaRecordType(rawValue: rawType) else {
      throw MediaWireError.invalidRecordType(rawType)
    }
    let stream = readU32(data, at: 4)

    switch recordType {
    case .frame:
      guard data.count >= MediaWireConstants.frameHeaderBytes else { throw MediaWireError.truncated }
      let flags = MediaFrameFlags(rawValue: data[data.startIndex + 2])
      let rawCodec = data[data.startIndex + 3]
      guard let codec = MediaCodec(rawValue: rawCodec) else {
        throw MediaWireError.invalidCodec(rawCodec)
      }
      let epoch = readU32(data, at: 8)
      let sequence = readU32(data, at: 12)
      let keySequence = readU32(data, at: 16)
      let payloadLength = readU32(data, at: 20)
      let ptsMicros = readU64(data, at: 24)
      let width = readU16(data, at: 32)
      let height = readU16(data, at: 34)
      let len = Int(payloadLength)
      guard len <= MediaWireConstants.maxFramePayloadBytes,
            data.count == MediaWireConstants.frameHeaderBytes + len
      else {
        throw MediaWireError.payloadOutOfBounds
      }
      let header = MediaFrameHeader(
        flags: flags,
        codec: codec,
        stream: stream,
        epoch: epoch,
        sequence: sequence,
        keySequence: keySequence,
        payloadLength: payloadLength,
        ptsMicros: ptsMicros,
        width: width,
        height: height
      )
      let payload = data.subdata(in: (data.startIndex + MediaWireConstants.frameHeaderBytes)..<data.endIndex)
      return .frame(header, payload)

    case .ack:
      guard data.count == MediaWireConstants.ackRecordBytes else { throw MediaWireError.truncated }
      return .ack(stream: stream, epoch: readU32(data, at: 8), sequence: readU32(data, at: 12))

    case .keyReq:
      guard data.count == MediaWireConstants.keyReqRecordBytes else { throw MediaWireError.truncated }
      return .keyReq(stream: stream, epoch: readU32(data, at: 8))

    case .rate:
      guard data.count == MediaWireConstants.rateRecordBytes else { throw MediaWireError.truncated }
      return .rate(
        stream: stream,
        maxBitrateBps: readU32(data, at: 8),
        maxFps: readU32(data, at: 12),
        maxLongSide: readU16(data, at: 2)
      )

    case .poster:
      guard data.count >= MediaWireConstants.posterHeaderBytes else { throw MediaWireError.truncated }
      let rawMime = data[data.startIndex + 2]
      guard let mime = MediaPosterMime(rawValue: rawMime) else {
        throw MediaWireError.invalidMime(rawMime)
      }
      let epoch = readU32(data, at: 8)
      let width = readU16(data, at: 12)
      let height = readU16(data, at: 14)
      let payloadLength = readU32(data, at: 16)
      let len = Int(payloadLength)
      guard len <= MediaWireConstants.maxPosterPayloadBytes,
            data.count == MediaWireConstants.posterHeaderBytes + len
      else {
        throw MediaWireError.payloadOutOfBounds
      }
      let header = MediaPosterHeader(
        mime: mime,
        stream: stream,
        epoch: epoch,
        width: width,
        height: height,
        payloadLength: payloadLength
      )
      let payload = data.subdata(in: (data.startIndex + MediaWireConstants.posterHeaderBytes)..<data.endIndex)
      return .poster(header, payload)

    case .open, .config, .state, .subscribe, .unsubscribe, .close:
      guard data.count >= MediaWireConstants.controlHeaderBytes else { throw MediaWireError.truncated }
      let jsonLen = Int(readU32(data, at: 8))
      guard jsonLen <= MediaWireConstants.maxControlJsonBytes,
            data.count == MediaWireConstants.controlHeaderBytes + jsonLen
      else {
        throw MediaWireError.payloadOutOfBounds
      }
      let json = data.subdata(in: (data.startIndex + MediaWireConstants.controlHeaderBytes)..<data.endIndex)
      let decoder = JSONDecoder()
      do {
        switch recordType {
        case .open:
          return .open(stream: stream, body: try decoder.decode(MediaOpenBody.self, from: json))
        case .config:
          let body = try decoder.decode(MediaConfigBody.self, from: json)
          guard body.displayWindow != false else { throw MediaWireError.invalidControlJson }
          return .config(stream: stream, body: body)
        case .state:
          let body = try decoder.decode(MediaStateBody.self, from: json)
          guard ["starting", "live", "asleep", "protected", "failed"].contains(body.state),
            body.reason.map({ (1...256).contains($0.utf16.count) }) ?? (body.state != "protected")
          else { throw MediaWireError.invalidControlJson }
          return .state(stream: stream, body: body)
        case .subscribe:
          return .subscribe(stream: stream, body: try decoder.decode(MediaSubscribeBody.self, from: json))
        case .unsubscribe:
          return .unsubscribe(stream: stream, body: try decoder.decode(MediaUnsubscribeBody.self, from: json))
        case .close:
          return .close(stream: stream, body: try decoder.decode(MediaCloseBody.self, from: json))
        default:
          throw MediaWireError.invalidRecordType(rawType)
        }
      } catch {
        throw MediaWireError.invalidControlJson
      }
    }
  }
}
