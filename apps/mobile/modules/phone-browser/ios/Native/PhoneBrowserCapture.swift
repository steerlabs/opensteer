import UIKit
import WebKit
import ImageIO
import UniformTypeIdentifiers

/// An agent's `page.capture`, on its way to the channel that asked.
public struct PhoneBrowserAgentCapture {
  public let epoch: Int
  public let sessionId: String
  public let generation: Int
  public let captureRevision: Int
  public let channelId: String
  public let requestId: String
  public let attachmentId: String
  public let artifactId: String
  public let tabId: String
  public let documentId: String
  public let geometryRevision: Int
  public let geometry: [String: Any]
  public let width: Int
  public let height: Int
  public let mimeType: String
  public let bytes: Data
  public let clip: [String: Double]?
}

@MainActor public protocol PhoneBrowserCaptureSink: AnyObject {
  func receiveAction(_ capture: PhoneBrowserAgentCapture) async -> Bool
}

/// Outcome of a privacy-checked local WebView preview capture.
enum PreviewCaptureOutcome {
  case captured(base64: String, width: Int, height: Int)
  case protected
  case unavailable
}

private struct PreviewFrameVerdict {
  let verdict: String
  let visibleCrossOriginCount: Int
  let totalCrossOriginCount: Int
  let isCrossOriginFromParent: Bool
  let href: String
}

/// Pictures of a tab's WebView, one at a time: the local picture views, an agent's one-off
/// capture, and the media producer's JPEGs (PhoneBrowserMedia).
@available(iOS 17, *)
@MainActor final class BrowserCapture {
  weak var sink: (any PhoneBrowserCaptureSink)?
  private unowned let pool: PhoneBrowserPool
  private var timer: Timer?
  private var outstanding = false
  private var previewInFlight = false
  private var captureGeneration = UUID()
  private var lastTab: String?
  let pictures = NSHashTable<PhoneBrowserPictureView>.weakObjects()
  private let encoder = DispatchQueue(label: "com.opensteer.phone-browser.encode", qos: .userInitiated)

  init(pool: PhoneBrowserPool) { self.pool = pool }

  var idle: Bool { !outstanding }

  /// Keeps the local picture views of live tabs current while any is on screen.
  func refresh() {
    let needed = pool.foreground && pictures.allObjects.contains { $0.window != nil && !$0.tabId.isEmpty }
    if needed, timer == nil {
      timer = Timer.scheduledTimer(withTimeInterval: 0.125, repeats: true) { [weak self] _ in
        MainActor.assumeIsolated { self?.tick() }
      }
    } else if !needed { stop() }
  }

  func stop() { timer?.invalidate(); timer = nil }
  func trimPictures() {
    for tab in pool.tabs.values where pool.state.tabs[tab.id] != .live { tab.latestPicture = nil }
  }

  private func tick() {
    guard !outstanding, pool.foreground else { return }
    let ordered = pool.tabs.values.sorted { $0.id < $1.id }
    let candidates: [PhoneBrowserTab]
    if let lastTab {
      candidates = ordered.filter { $0.id > lastTab } + ordered.filter { $0.id <= lastTab }
    } else {
      candidates = ordered
    }
    for tab in candidates {
      let local = pictures.allObjects.filter { $0.window != nil && $0.tabId == tab.id && $0.bounds.width > 0 }
      guard !local.isEmpty, capturable(tab) else { continue }
      let width = local.map { $0.bounds.width * ($0.window?.screen.scale ?? 1) }.max() ?? 0
      lastTab = tab.id
      Task { @MainActor in
        guard let image = try? await self.snapshot(tab, width: width, clip: nil, maxPixels: 4 * 1024 * 1024),
          self.pool.tabs[tab.id] === tab, self.pool.state.tabs[tab.id] == .live else { return }
        let picture = UIImage(cgImage: image)
        tab.latestPicture = picture
        for view in self.pictures.allObjects where view.tabId == tab.id { view.draw(picture) }
        self.trimCache(except: tab.id)
      }
      return
    }
    refresh()
  }

  /// A live tab whose page can be drawn now.
  private func capturable(_ tab: PhoneBrowserTab) -> Bool {
    pool.state.tabs[tab.id] == .live && tab.webView?.window != nil && tab.pendingDialog == nil &&
      (try? tab.readiness.require(frame: "main")) != nil
  }

  /// The media producer's picture of a live tab: the WebView no larger than `longSide`, as JPEG.
  /// Nil when it cannot be taken now or no longer shows the tab's document and geometry.
  func media(_ tab: PhoneBrowserTab, longSide: Int) async -> MediaProducerPicture? {
    guard !outstanding, pool.foreground, capturable(tab), let view = tab.webView else { return nil }
    let scale = view.window?.screen.scale ?? 1
    let size = view.bounds.size
    guard size.width >= 1, size.height >= 1 else { return nil }
    let viewport = pool.geometry(tab)["nativeViewport"] as? [String: Double]
    let document = tab.documentId
    let revision = tab.geometryRevision
    let shrink = min(1, Double(longSide) / (max(size.width, size.height) * scale))
    let limit = MediaProducer.maxDimension * MediaProducer.maxDimension
    guard let image = try? await snapshot(tab, width: (size.width * scale * shrink).rounded(), clip: nil, maxPixels: limit),
      let jpeg = try? await encode(image, format: "jpeg", quality: 0.75), jpeg.count <= MediaProducer.maxJpegBytes,
      pool.foreground, pool.tabs[tab.id] === tab, pool.state.tabs[tab.id] == .live,
      tab.documentId == document, tab.geometryRevision == revision else { return nil }
    return MediaProducerPicture(jpeg: jpeg, geometry: MediaProducerGeometry(
      viewportWidth: Int((viewport?["width"] ?? size.width).rounded()), viewportHeight: Int((viewport?["height"] ?? size.height).rounded()),
      captureWidth: image.width, captureHeight: image.height, deviceScaleFactor: Double(scale), geometryRevision: revision))
  }

  func once(_ input: BrowserCaptureInput) async throws -> [String: Any] {
    try pool.gate.check(input.epoch)
    let tab = try pool.tab(input.tabId)
    guard tab.documentId == input.documentId else { throw BrowserRefusal.staleDocument }
    guard let sink else { throw BrowserRefusal.notActionable }
    guard ["jpeg", "png"].contains(input.format), input.quality.isFinite, (0...1).contains(input.quality),
      let view = tab.webView, view.window != nil, pool.foreground else { throw BrowserRefusal.invalidArgument }
    let issued = input.epoch
    let document = tab.documentId
    let geometry = tab.geometryRevision
    let image = try await snapshot(tab, width: view.bounds.width * (view.window?.screen.scale ?? 1), clip: input.clip,
      maxPixels: 4 * 1024 * 1024, epoch: issued)
    let encoded = try await encode(image, format: input.format, quality: input.quality)
    let capture: PhoneBrowserAgentCapture = try pool.gate.perform(issued) {
      guard pool.foreground, pool.tabs[tab.id] === tab, pool.state.tabs[tab.id] == .live,
        tab.documentId == document, tab.geometryRevision == geometry else { throw BrowserRefusal.staleDocument }
      if ((encoded.count + 2) / 3) * 4 + 2048 > 432 * 1024 { throw BrowserRefusal.tooLarge }
      let picture = UIImage(cgImage: image)
      tab.latestPicture = picture
      for local in pictures.allObjects where local.tabId == tab.id { local.draw(picture) }
      tab.captureRevision += 1
      trimCache(except: tab.id)
      pool.changed(tab)
      return PhoneBrowserAgentCapture(epoch: issued, sessionId: tab.sessionId, generation: tab.generation,
        captureRevision: tab.captureRevision, channelId: input.channelId, requestId: input.requestId,
        attachmentId: input.attachmentId, artifactId: UUID().uuidString, tabId: tab.id, documentId: document,
        geometryRevision: geometry, geometry: pool.geometry(tab), width: image.width, height: image.height,
        mimeType: input.format == "png" ? "image/png" : "image/jpeg", bytes: encoded,
        clip: input.clip.map { ["x": $0.x, "y": $0.y, "width": $0.width, "height": $0.height] })
    }
    guard await sink.receiveAction(capture) else { throw BrowserRefusal.outcomeUnknown }
    try pool.gate.check(issued)
    guard tab.documentId == document, tab.geometryRevision == geometry else { throw BrowserRefusal.outcomeUnknown }
    return ["artifactId": capture.artifactId, "width": capture.width, "height": capture.height, "mimeType": capture.mimeType,
      "documentId": document, "geometryRevision": geometry]
  }

  /// The same document can change URLs through the history API while a preview is encoding.
  private func previewable(_ tab: PhoneBrowserTab, url: String?) -> Bool {
    guard pool.foreground, capturable(tab), pool.stores.held[tab.storeHandle]?.binding != nil,
      tab.navigationError == nil, tab.pendingURL == nil, tab.chooser == nil, tab.externalPrompt == nil,
      let view = tab.webView, !view.isLoading, let current = view.url,
      ["http", "https"].contains(current.scheme?.lowercased()) else { return false }
    return url == nil || current.absoluteString == url
  }

  private enum PreviewFrameEvalResult {
    case verdict(PreviewFrameVerdict)
    case timedOut
    case failed
  }

  private func evaluatePreviewFrame(
    _ view: WKWebView,
    frame: WKFrameInfo?,
    expectedHelperToken: String,
    previewToken: String,
    phase: String,
    ttlMs: Int,
    timeoutMs: Int
  ) async -> PreviewFrameEvalResult {
    let clampedTimeout = max(50, min(timeoutMs, 1_500))
    let evalOutcome: (timedOut: Bool, raw: Any?) = await withCheckedContinuation { continuation in
      var finished = false
      view.callAsyncJavaScript(
        "if(typeof phoneBrowserHelper!=='object'||phoneBrowserHelper.token!==expectedToken||typeof phoneBrowserHelper.previewAllowed!=='function')return null;return phoneBrowserHelper.previewAllowed(payload)",
        arguments: [
          "expectedToken": expectedHelperToken,
          "payload": ["token": previewToken, "phase": phase, "ttlMs": ttlMs],
        ],
        in: frame,
        in: pool.world
      ) { result in
        guard !finished else { return }
        finished = true
        switch result {
        case .success(let value): continuation.resume(returning: (false, value))
        case .failure: continuation.resume(returning: (false, nil))
        }
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(clampedTimeout)) {
        guard !finished else { return }
        finished = true
        continuation.resume(returning: (true, nil))
      }
    }
    if evalOutcome.timedOut { return .timedOut }
    guard let dict = evalOutcome.raw as? [String: Any],
      let verdict = dict["verdict"] as? String,
      let visibleCrossOriginCount = (dict["visibleCrossOriginCount"] as? NSNumber)?.intValue,
      let totalCrossOriginCount = (dict["totalCrossOriginCount"] as? NSNumber)?.intValue,
      let isCrossOriginFromParent = (dict["isCrossOriginFromParent"] as? NSNumber)?.boolValue,
      let href = dict["href"] as? String else { return .failed }
    return .verdict(PreviewFrameVerdict(
      verdict: verdict,
      visibleCrossOriginCount: visibleCrossOriginCount,
      totalCrossOriginCount: totalCrossOriginCount,
      isCrossOriginFromParent: isCrossOriginFromParent,
      href: href
    ))
  }

  private func releasePreviewGuards(
    _ view: WKWebView,
    previewToken: String,
    targets: [(frame: WKFrameInfo?, helperToken: String)]
  ) {
    for target in targets {
      view.callAsyncJavaScript(
        "if(typeof phoneBrowserHelper==='object'&&phoneBrowserHelper.token===expectedToken&&typeof phoneBrowserHelper.previewAllowed==='function'){phoneBrowserHelper.previewAllowed(payload)}",
        arguments: [
          "expectedToken": target.helperToken,
          "payload": ["token": previewToken, "phase": "cleanup", "ttlMs": 0],
        ],
        in: target.frame,
        in: pool.world
      ) { _ in }
    }
  }

  /// Lightweight privacy-checked JPEG snapshot of a live local WebView tab for the Tabs switcher.
  func preview(
    tabId: String,
    maxWidth: Double,
    quality: Double,
    epoch: Int,
    expectedGeneration: Int? = nil,
    expectedDocumentId: String? = nil,
    expectedUrl: String? = nil
  ) async throws -> PreviewCaptureOutcome {
    let initial = try pool.gate.perform(epoch) { () -> (tab: PhoneBrowserTab, generation: Int, documentId: String, url: String, mainToken: String, secure: Bool)? in
      guard let tab = pool.tabs[tabId], previewable(tab, url: expectedUrl),
        let url = tab.webView?.url?.absoluteString,
        PreviewCapturePolicy.matches(
          actualGeneration: tab.generation,
          actualDocumentId: tab.documentId,
          expectedGeneration: expectedGeneration,
          expectedDocumentId: expectedDocumentId
        ) else { return nil }
      if tab.secureInput {
        return (tab, tab.generation, tab.documentId, url, "", true)
      }
      guard !outstanding, !previewInFlight, let mainToken = try? tab.readiness.require(frame: "main") else { return nil }
      previewInFlight = true
      return (tab, tab.generation, tab.documentId, url, mainToken, false)
    }
    guard let initial else { return .unavailable }
    if initial.secure { return .protected }
    defer { previewInFlight = false }
    let tab = initial.tab
    guard let view = tab.webView, let scale = view.window?.screen.scale else { return .unavailable }
    // A card shows the page, not the strips beside it that only the interface stands on.
    let inset = view.scrollView.adjustedContentInset
    let sides = UIEdgeInsets(top: 0, left: inset.left, bottom: 0, right: inset.right)
    guard let layout = PreviewCapturePolicy.layout(bounds: view.bounds.inset(by: sides), screenScale: scale, maxWidth: maxWidth)
      else { return .unavailable }

    let stillMatches = { () -> Bool in
      (try? self.pool.gate.perform(epoch) {
        self.pool.tabs[tabId] === tab && tab.webView === view &&
          tab.generation == initial.generation && tab.documentId == initial.documentId &&
          self.previewable(tab, url: initial.url)
      }) ?? false
    }

    let previewToken = UUID().uuidString
    let deadline = DispatchTime.now() + .milliseconds(4_000)
    let remainingMs = { () -> Int in
      let now = DispatchTime.now().uptimeNanoseconds
      let end = deadline.uptimeNanoseconds
      return end > now ? Int((end - now) / 1_000_000) : 0
    }

    var cleanupTargets: [(frame: WKFrameInfo?, helperToken: String)] = []
    defer {
      if !cleanupTargets.isEmpty {
        releasePreviewGuards(view, previewToken: previewToken, targets: cleanupTargets)
      }
    }

    let mainBefore: PreviewFrameVerdict
    switch await evaluatePreviewFrame(
      view,
      frame: tab.frames["main"],
      expectedHelperToken: initial.mainToken,
      previewToken: previewToken,
      phase: "before",
      ttlMs: 4_500,
      timeoutMs: remainingMs()
    ) {
    case .verdict(let verdict): mainBefore = verdict
    case .timedOut: return .unavailable
    case .failed: return stillMatches() ? .protected : .unavailable
    }
    if mainBefore.verdict == "blocked" { return .protected }
    cleanupTargets.append((frame: tab.frames["main"], helperToken: initial.mainToken))
    guard stillMatches() else { return .unavailable }
    if tab.secureInput { return .protected }

    struct CheckedChildFrame {
      let frameId: String
      let frameInfo: WKFrameInfo
      let helperToken: String
      let isCrossOriginFromParent: Bool
      let totalCrossOriginCount: Int
      let href: String
    }

    var checkedChildren: [CheckedChildFrame] = []
    var beforeChildIds = Set<String>()
    if mainBefore.visibleCrossOriginCount > 0 {
      let childSnapshot = tab.frames.filter { $0.key != "main" }
      if childSnapshot.count > 64 { return .protected }
      var expectedCrossOrigin = mainBefore.totalCrossOriginCount
      var verifiedCrossOrigin = 0
      for (frameId, frameInfo) in childSnapshot {
        beforeChildIds.insert(frameId)
        guard let childToken = try? tab.readiness.require(frame: frameId) else { continue }
        guard remainingMs() > 0 else { return .unavailable }
        let verdict: PreviewFrameVerdict
        switch await evaluatePreviewFrame(
          view,
          frame: frameInfo,
          expectedHelperToken: childToken,
          previewToken: previewToken,
          phase: "before",
          ttlMs: 4_500,
          timeoutMs: remainingMs()
        ) {
        case .verdict(let value):
          verdict = value
        case .timedOut:
          // Never prune live frame bookkeeping on a transient evaluation timeout.
          return .unavailable
        case .failed:
          // Prune detached/navigated child frames cleanly; live cross-origin coverage is enforced below.
          if tab.frames[frameId] === frameInfo {
            tab.frames.removeValue(forKey: frameId)
            tab.frameDocuments.removeValue(forKey: frameId)
            tab.readiness.remove(frame: frameId)
          }
          continue
        }
        if verdict.verdict == "blocked" { return .protected }
        cleanupTargets.append((frame: frameInfo, helperToken: childToken))
        checkedChildren.append(CheckedChildFrame(
          frameId: frameId,
          frameInfo: frameInfo,
          helperToken: childToken,
          isCrossOriginFromParent: verdict.isCrossOriginFromParent,
          totalCrossOriginCount: verdict.totalCrossOriginCount,
          href: verdict.href
        ))
        if verdict.isCrossOriginFromParent {
          verifiedCrossOrigin += 1
          expectedCrossOrigin += verdict.totalCrossOriginCount
        }
      }
      // Fail closed unless every cross-origin iframe in the page tree was affirmatively verified.
      guard verifiedCrossOrigin > 0, verifiedCrossOrigin <= 64, verifiedCrossOrigin == expectedCrossOrigin else {
        return .protected
      }
    }

    guard stillMatches() else { return .unavailable }
    if tab.secureInput { return .protected }

    let clip = BrowserClip()
    clip.x = layout.rect.minX; clip.y = layout.rect.minY
    clip.width = layout.rect.width; clip.height = layout.rect.height
    let q = quality.isFinite ? max(0.2, min(0.9, quality / 100.0)) : 0.6
    let image = try await snapshot(tab, width: layout.width, clip: clip, maxPixels: 512 * 1024, epoch: epoch)
    let encoded = try await encode(image, format: "jpeg", quality: q)
    guard encoded.count <= 2 * 1024 * 1024 else { return .unavailable }
    let base64 = await withCheckedContinuation { continuation in
      encoder.async { continuation.resume(returning: encoded.base64EncodedString()) }
    }

    guard stillMatches() else { return .unavailable }
    if tab.secureInput { return .protected }
    guard (try? tab.readiness.require(frame: "main")) == initial.mainToken else { return .unavailable }

    let mainAfter: PreviewFrameVerdict
    switch await evaluatePreviewFrame(
      view,
      frame: tab.frames["main"],
      expectedHelperToken: initial.mainToken,
      previewToken: previewToken,
      phase: "after",
      ttlMs: 0,
      timeoutMs: remainingMs()
    ) {
    case .verdict(let verdict): mainAfter = verdict
    case .timedOut: return .unavailable
    case .failed: return stillMatches() ? .protected : .unavailable
    }
    if mainAfter.verdict == "blocked" ||
      mainAfter.href != mainBefore.href ||
      mainAfter.visibleCrossOriginCount != mainBefore.visibleCrossOriginCount ||
      mainAfter.totalCrossOriginCount != mainBefore.totalCrossOriginCount {
      return .protected
    }

    if mainBefore.visibleCrossOriginCount > 0 {
      // Reject if any new unverified child frame appeared during snapshot/encode.
      for frameId in tab.frames.keys where frameId != "main" && !beforeChildIds.contains(frameId) {
        return .protected
      }
      for child in checkedChildren {
        guard tab.frames[child.frameId] === child.frameInfo,
          (try? tab.readiness.require(frame: child.frameId)) == child.helperToken else {
          return .protected
        }
        switch await evaluatePreviewFrame(
          view,
          frame: child.frameInfo,
          expectedHelperToken: child.helperToken,
          previewToken: previewToken,
          phase: "after",
          ttlMs: 0,
          timeoutMs: remainingMs()
        ) {
        case .verdict(let afterVerdict)
          where afterVerdict.verdict != "blocked"
            && afterVerdict.href == child.href
            && afterVerdict.isCrossOriginFromParent == child.isCrossOriginFromParent
            && afterVerdict.totalCrossOriginCount == child.totalCrossOriginCount:
          break
        case .timedOut:
          return .unavailable
        default:
          return .protected
        }
      }
    }

    guard stillMatches() else { return .unavailable }
    if tab.secureInput { return .protected }
    // All "after" checks succeeded and cleaned up their own guards.
    cleanupTargets.removeAll()
    return .captured(base64: base64, width: image.width, height: image.height)
  }

  /// The WebView drawn `width` pixels wide (its `clip` only, when given), one snapshot at a time.
  private func snapshot(_ tab: PhoneBrowserTab, width: Double, clip: BrowserClip?, maxPixels: Int,
    epoch: Int? = nil) async throws -> CGImage {
    guard !outstanding, let view = tab.webView, view.window != nil, pool.foreground else { throw BrowserRefusal.notActionable }
    try pool.gate.check(epoch ?? pool.gate.current)
    outstanding = true
    let generation = UUID()
    captureGeneration = generation
    var snapshotPending = false
    defer { if !snapshotPending, captureGeneration == generation { outstanding = false } }
    let configuration = WKSnapshotConfiguration()
    guard width.isFinite, width >= 1, width <= Double(MediaProducer.maxDimension) else { throw BrowserRefusal.tooLarge }
    let targetWidth = width.rounded(.up)
    configuration.snapshotWidth = NSNumber(value: targetWidth / (view.window?.screen.scale ?? 1))
    if let clip {
      let rect = CGRect(x: clip.x, y: clip.y, width: clip.width, height: clip.height)
      guard [clip.x, clip.y, clip.width, clip.height].allSatisfy(\.isFinite), clip.width > 0, clip.height > 0,
        view.bounds.contains(rect) else { throw BrowserRefusal.invalidArgument }
      configuration.rect = rect
    }
    let snapshotSize = clip.map { CGSize(width: $0.width, height: $0.height) } ?? view.bounds.size
    let targetHeight = (snapshotSize.height * targetWidth / snapshotSize.width).rounded(.up)
    guard targetHeight.isFinite, targetHeight >= 1, targetHeight <= Double(MediaProducer.maxDimension),
      targetWidth * targetHeight <= Double(maxPixels) else { throw BrowserRefusal.tooLarge }
    let image: UIImage = try await withCheckedThrowingContinuation { continuation in
      var finished = false
      snapshotPending = true
      view.takeSnapshot(with: configuration) { image, _ in
        snapshotPending = false
        guard !finished else {
          if self.captureGeneration == generation { self.outstanding = false }
          return
        }
        finished = true
        if let image { continuation.resume(returning: image) }
        else { continuation.resume(throwing: BrowserRefusal.notActionable) }
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
        guard !finished else { return }
        finished = true
        snapshotPending = false
        if self.captureGeneration == generation { self.outstanding = false }
        continuation.resume(throwing: BrowserRefusal.timeout)
      }
    }
    guard let source = image.cgImage else { throw BrowserRefusal.notActionable }
    return try await withCheckedThrowingContinuation { continuation in
      encoder.async {
        let height = max(1, Int(Double(source.height) * targetWidth / Double(source.width)))
        guard height <= MediaProducer.maxDimension, Int(targetWidth) * height <= maxPixels,
          let context = CGContext(data: nil, width: Int(targetWidth), height: height,
          bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
          continuation.resume(throwing: BrowserRefusal.tooLarge); return
        }
        context.draw(source, in: CGRect(x: 0, y: 0, width: Int(targetWidth), height: height))
        guard let resized = context.makeImage() else { continuation.resume(throwing: BrowserRefusal.notActionable); return }
        continuation.resume(returning: resized)
      }
    }
  }

  private func encode(_ image: CGImage, format: String, quality: Double) async throws -> Data {
    try await withCheckedThrowingContinuation { continuation in
      encoder.async {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, (format == "png" ? UTType.png.identifier : UTType.jpeg.identifier) as CFString, 1, nil) else {
          continuation.resume(throwing: BrowserRefusal.notActionable); return
        }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(destination), data.length <= 8 * 1024 * 1024 else {
          continuation.resume(throwing: BrowserRefusal.tooLarge); return
        }
        continuation.resume(returning: data as Data)
      }
    }
  }

  private func trimCache(except tabId: String) {
    var bytes = pool.tabs.values.reduce(0) { $0 + ($1.latestPicture?.cgImage.map { $0.bytesPerRow * $0.height } ?? 0) }
    for tab in pool.tabs.values.sorted(by: { $0.id < $1.id }) where tab.id != tabId && bytes > 16 * 1024 * 1024 {
      if let image = tab.latestPicture?.cgImage { bytes -= image.bytesPerRow * image.height; tab.latestPicture = nil }
    }
  }
}

@available(iOS 17, *)
@MainActor public enum PhoneBrowserNative {
  public static func setCaptureSink(_ sink: (any PhoneBrowserCaptureSink)?, epoch: Int) throws {
    let pool = PhoneBrowserPool.shared
    try pool.gate.perform(epoch) { pool.capture.sink = sink; pool.capture.refresh() }
  }
}
