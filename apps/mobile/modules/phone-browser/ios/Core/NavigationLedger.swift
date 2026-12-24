import Foundation

public enum BrowserNavigation {
  public static func historyWindow(index: Int, count: Int) -> Range<Int> {
    let start = max(0, min(index - 25, count - 50))
    return start..<min(count, start + 50)
  }

  public static func crash(_ address: String) -> [String: String] {
    ["kind": "crashed", "code": "WEBCONTENT_TERMINATED", "failedUrl": String(address.prefix(16384))]
  }

  public static func failure(_ error: NSError, address: String) -> [String: String]? {
    guard let kind = failureKind(error) else { return nil }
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
    // The page's process ended: `webViewWebContentProcessDidTerminate` alone decides what follows.
    if error.domain == "WKErrorDomain" && error.code == 2 { return nil }
    if error.domain == "WebKitErrorDomain" {
      switch error.code {
      // 102 (frame load interrupted by policy change: Universal Link handoff, download, redirect
      // cancel, HTTP 204) and 204 (plug-in/media took over the load) are non-fatal cancellations.
      case 102, 204: return nil
      // 101 (cannot show URL), 103 (restricted port), 104-106 (content blocker/filter/restrictions).
      case 101, 103 ... 106: return "blocked"
      default: return "unknown"
      }
    }
    return "unknown"
  }

  public static func allowsInPageURL(_ url: URL) -> Bool {
    let scheme = url.scheme?.lowercased() ?? ""
    if ["http", "https"].contains(scheme) { return url.user == nil && url.password == nil }
    return scheme == "about" || scheme == "blob"
  }

  /// Matches `decidePolicyFor` so popups never allocate empty tabs for schemes that will be cancelled.
  public static func allowsPopupURL(_ url: URL?) -> Bool {
    guard let url else { return true }
    if (url.scheme ?? "").isEmpty { return true }
    return allowsInPageURL(url)
  }

  /// Honors `Content-Disposition: attachment` even when WebKit can render the MIME type inline.
  public static func shouldDownloadResponse(canShowMIMEType: Bool, contentDisposition: String?) -> Bool {
    if !canShowMIMEType { return true }
    guard let disposition = contentDisposition else { return false }
    let primary = disposition.split(separator: ";", maxSplits: 1).first?
      .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return primary == "attachment"
  }
}

// WebKit can drop a superseded navigation without a terminal callback. Track the
// live object weakly so a new navigation at the same address is never mistaken for it.
public final class NavigationLedger<Key: AnyObject> {
  private let identifiers = NSMapTable<Key, NSString>(keyOptions: [.weakMemory, .objectPointerPersonality], valueOptions: .strongMemory)
  private weak var active: Key?
  public init() {}
  public func submit(_ key: Key, id: String) {
    identifiers.setObject(id as NSString, forKey: key)
    active = key
  }
  public func started(_ key: Key, id: String) -> String? {
    if identifiers.object(forKey: key) == nil { submit(key, id: id) }
    return current(key)
  }
  public func current(_ key: Key) -> String? {
    active === key ? identifiers.object(forKey: key) as String? : nil
  }
  public func stop() { active = nil }
  public func finish(_ key: Key) {
    identifiers.removeObject(forKey: key)
    if active === key { active = nil }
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
  public let pageColor: String?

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
    height: Double,
    pageColor: String? = nil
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
    self.pageColor = pageColor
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
