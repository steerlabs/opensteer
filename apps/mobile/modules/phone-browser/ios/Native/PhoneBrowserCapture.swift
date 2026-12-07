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

/// Pictures of a tab's WebView, one at a time: the local picture views, an agent's one-off
/// capture, and the media producer's JPEGs (PhoneBrowserMedia).
@available(iOS 17, *)
@MainActor final class BrowserCapture {
  weak var sink: (any PhoneBrowserCaptureSink)?
  private unowned let pool: PhoneBrowserPool
  private var timer: Timer?
  private var outstanding = false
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
    let candidates = ordered.filter { $0.id != lastTab } + ordered.filter { $0.id == lastTab }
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

  /// Lightweight JPEG snapshot of a live local WebView tab for the Tabs switcher write-through cache.
  func preview(
    tabId: String,
    maxWidth: Double,
    quality: Double,
    epoch: Int,
    expectedGeneration: Int? = nil,
    expectedDocumentId: String? = nil
  ) async throws -> (base64: String, width: Int, height: Int)? {
    let captured = try pool.gate.perform(epoch) { () -> (tab: PhoneBrowserTab, generation: Int, documentId: String)? in
      guard !outstanding, pool.foreground, let tab = pool.tabs[tabId], pool.state.tabs[tabId] == .live,
        tab.webView?.window != nil,
        PreviewCapturePolicy.matches(
          actualGeneration: tab.generation,
          actualDocumentId: tab.documentId,
          expectedGeneration: expectedGeneration,
          expectedDocumentId: expectedDocumentId
        ),
        pool.stores.held[tab.storeHandle]?.binding != nil else { return nil }
      return (tab, tab.generation, tab.documentId)
    }
    guard let captured else { return nil }
    let width = max(64, min(512, maxWidth))
    let q = max(0.2, min(0.9, quality / 100.0))
    let image = try await snapshot(captured.tab, width: width, clip: nil, maxPixels: 512 * 1024, epoch: epoch)
    let encoded = try await encode(image, format: "jpeg", quality: q)
    let stillValid = (try? pool.gate.perform(epoch) {
      guard pool.foreground,
        let current = pool.tabs[tabId],
        current === captured.tab,
        pool.state.tabs[tabId] == .live,
        current.generation == captured.generation,
        current.documentId == captured.documentId,
        PreviewCapturePolicy.matches(
          actualGeneration: current.generation,
          actualDocumentId: current.documentId,
          expectedGeneration: expectedGeneration,
          expectedDocumentId: expectedDocumentId
        ),
        pool.stores.held[current.storeHandle]?.binding != nil else { return false }
      return true
    }) ?? false
    guard stillValid else { return nil }
    return (base64: encoded.base64EncodedString(), width: image.width, height: image.height)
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
        guard !finished else { return }; finished = true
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
