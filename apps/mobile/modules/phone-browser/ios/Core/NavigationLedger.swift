import Foundation

public enum BrowserNavigation {
  public static func historyWindow(index: Int, count: Int) -> Range<Int> {
    let start = max(0, min(index - 25, count - 50))
    return start..<min(count, start + 50)
  }

  public static func crash(_ address: String) -> [String: String] {
    ["kind": "crashed", "code": "WEBCONTENT_TERMINATED", "failedUrl": String(address.prefix(16384))]
  }

  public static func failure(_ error: NSError, address: String, recovering: Bool) -> [String: String]? {
    guard let kind = failureKind(error) else { return nil }
    if recovering { return crash(address) }
    return ["kind": kind, "code": String(error.code), "failedUrl": String(address.prefix(16384)),
      "detail": String(error.localizedDescription.prefix(1000))]
  }

  public static func failureKind(_ error: NSError) -> String? {
    if error.domain == NSURLErrorDomain {
      switch error.code {
      case -999: return nil
      case -1003, -1006: return "dns"
      case -1009, -1005, -1018, -1020: return "offline"
      case -1001: return "timeout"
      case -1004: return "connection-refused"
      case -1206 ... -1200, -1022: return "tls"
      default: return "unknown"
      }
    }
    if error.domain == "WKErrorDomain" && error.code == 2 { return "crashed" }
    if ["WebKitErrorDomain", "WKErrorDomain"].contains(error.domain) && error.code == 102 { return "blocked" }
    return "unknown"
  }
}

public struct NavigationLedger<Key: Hashable> {
  private var identifiers: [Key: String] = [:]
  private var active: Key?
  public init() {}
  public mutating func submit(_ key: Key, id: String) {
    identifiers[key] = id
    active = key
  }
  public mutating func started(_ key: Key, id: String) -> String? {
    if identifiers[key] == nil { submit(key, id: id) }
    return current(key)
  }
  public func current(_ key: Key) -> String? {
    active == key ? identifiers[key] : nil
  }
  public mutating func stop() { active = nil }
  public mutating func finish(_ key: Key) {
    identifiers.removeValue(forKey: key)
    if active == key { active = nil }
  }
}

/// Throttles and deduplicates rapid loading progress ticks so intermediate updates stay quiet on
/// the bridge (~55ms cadence) while load start (0), completion (1), and first samples emit at once.
public struct ProgressCoalescer: Sendable {
  public enum Decision: Equatable, Sendable {
    case emit(Double)
    case delayed(TimeInterval)
    case drop
  }

  public let minInterval: TimeInterval
  private var lastEmitted: Double?
  private var lastEmittedAt: TimeInterval?

  public init(minInterval: TimeInterval = 0.055) {
    self.minInterval = max(0, minInterval)
  }

  public mutating func reset() {
    lastEmitted = nil
    lastEmittedAt = nil
  }

  public mutating func evaluate(raw: Double, now: TimeInterval) -> Decision {
    let clamped = min(1.0, max(0.0, raw.isFinite ? raw : 0.0))
    let quantized = (clamped * 100.0).rounded() / 100.0
    if quantized == lastEmitted { return .drop }
    let boundary = quantized == 0.0 || quantized == 1.0
    guard let previousAt = lastEmittedAt else {
      lastEmitted = quantized
      lastEmittedAt = now
      return .emit(quantized)
    }
    let elapsed = now - previousAt
    if boundary || elapsed >= minInterval {
      lastEmitted = quantized
      lastEmittedAt = now
      return .emit(quantized)
    }
    return .delayed(max(0, minInterval - elapsed))
  }

  public mutating func flush(raw: Double, now: TimeInterval) -> Double? {
    let clamped = min(1.0, max(0.0, raw.isFinite ? raw : 0.0))
    let quantized = (clamped * 100.0).rounded() / 100.0
    if quantized == lastEmitted { return nil }
    lastEmitted = quantized
    lastEmittedAt = now
    return quantized
  }
}

/// Compact Equatable snapshot of the metadata fields emitted over the bridge, used to skip
/// identical `tabChanged` broadcasts without walking dictionaries.
public struct TabBroadcastFingerprint: Equatable, Sendable {
  public let generation: Int
  public let documentId: String
  public let geometryRevision: Int
  public let captureRevision: Int
  public let title: String
  public let url: String
  public let loading: Bool
  public let navigationError: [String: String]?
  public let pendingURL: String?
  public let progressPercent: Int?
  public let historyVersion: Int
  public let residency: String
  public let canGoBack: Bool
  public let canGoForward: Bool
  public let width: Int
  public let height: Int

  public init(
    generation: Int,
    documentId: String,
    geometryRevision: Int,
    captureRevision: Int,
    title: String,
    url: String,
    loading: Bool,
    navigationError: [String: String]?,
    pendingURL: String?,
    progress: Double?,
    historyVersion: Int,
    residency: String,
    canGoBack: Bool,
    canGoForward: Bool,
    width: Double,
    height: Double
  ) {
    self.generation = generation
    self.documentId = documentId
    self.geometryRevision = geometryRevision
    self.captureRevision = captureRevision
    self.title = title
    self.url = url
    self.loading = loading
    self.navigationError = navigationError
    self.pendingURL = pendingURL
    self.progressPercent = progress.map { Int((min(1.0, max(0.0, $0)) * 100.0).rounded()) }
    self.historyVersion = historyVersion
    self.residency = residency
    self.canGoBack = canGoBack
    self.canGoForward = canGoForward
    self.width = Int(width.rounded())
    self.height = Int(height.rounded())
  }
}

/// Value-typed history entry signature to avoid re-allocating and re-serializing unchanged history lists.
public struct HistoryEntryKey: Equatable, Sendable {
  public let index: Int
  public let url: String
  public let title: String

  public init(index: Int, url: String, title: String) {
    self.index = index
    self.url = url
    self.title = title
  }
}

public struct HistorySnapshotKey: Equatable, Sendable {
  public let index: Int
  public let entries: [HistoryEntryKey]

  public init(index: Int, entries: [HistoryEntryKey]) {
    self.index = index
    self.entries = entries
  }
}
