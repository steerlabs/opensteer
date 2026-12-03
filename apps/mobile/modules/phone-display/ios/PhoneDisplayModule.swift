import AVFoundation
import ExpoModulesCore

public final class PhoneDisplayModule: Module {
  public func definition() -> ModuleDefinition {
    Name("PhoneDisplay")
    Constant("decoderRecoveryVersion") { 1 }
    // JavaScript reads this before using decodeBytes or the picture view: an
    // older binary has neither, and keeps the base64 and Image paths.
    Constant("binaryPresentationVersion") { 1 }
    // JavaScript reads this before negotiating H.264 browser video (`?video=h264`) or
    // mounting `PhoneBrowserVideo`. Older binaries omit it and stay on JPEG.
    Constant("browserVideoVersion") { 1 }
    // JavaScript reads this to call the views' functions below by their tag. A function whose
    // argument is a view makes Expo resolve that view on the JavaScript thread by waiting for
    // the main thread (DynamicViewType.cast -> AppContext.findView -> DispatchQueue.main.sync),
    // which deadlocks while React holds the main thread in a synchronous event beat waiting for
    // JavaScript. These take the tag, a number, and find the view on the main queue they run on.
    Constant("viewTagFunctions") { 1 }
    AsyncFunction("resetForView") { (tag: Int, epoch: String) -> Void in
      self.view(tag, PhoneDisplayView.self)?.reset(epoch)
    }.runOnQueue(.main)
    AsyncFunction("resetKeepingPictureForView") { (tag: Int, epoch: String) -> Void in
      self.view(tag, PhoneDisplayView.self)?.reset(epoch, keepPicture: true)
    }.runOnQueue(.main)
    AsyncFunction("decodeForView") { (tag: Int, frame: FramePacket) -> Bool in
      guard let view = self.view(tag, PhoneDisplayView.self) else { return false }
      guard frame.data.utf8.count <= 5_592_408, let bytes = Data(base64Encoded: frame.data) else { view.lost(frame.epoch); return false }
      return view.decode(bytes, FrameMetadata(frame))
    }.runOnQueue(.main)
    // Expo copies the Uint8Array into Data once, on the JavaScript thread.
    AsyncFunction("decodeBytesForView") { (tag: Int, bytes: Data, metadata: FrameMetadata) -> Bool in
      self.view(tag, PhoneDisplayView.self)?.decode(bytes, metadata) ?? false
    }.runOnQueue(.main)
    AsyncFunction("clearForView") { (tag: Int, generation: Int) -> Void in
      self.view(tag, PhoneDisplayPictureView.self)?.clear(generation)
    }.runOnQueue(.main)
    AsyncFunction("presentForView") { (tag: Int, bytes: Data, metadata: PictureMetadata, promise: Promise) in
      // Not mounted yet: dropped, and offered again when the view joins its window (onShown).
      guard let view = self.view(tag, PhoneDisplayPictureView.self) else {
        promise.resolve(PictureOutcome.dropped.rawValue)
        return
      }
      view.present(bytes, metadata.request) { promise.resolve($0.rawValue) }
    }.runOnQueue(.main)
    AsyncFunction("resetBrowserVideoForView") { (tag: Int, epoch: Int) -> Void in
      self.view(tag, PhoneBrowserVideoView.self)?.reset(epoch)
    }.runOnQueue(.main)
    AsyncFunction("clearBrowserVideoForView") { (tag: Int, epoch: Int) -> Void in
      self.view(tag, PhoneBrowserVideoView.self)?.clear(epoch)
    }.runOnQueue(.main)
    AsyncFunction("decodeBrowserVideoForView") { (tag: Int, bytes: Data, metadata: BrowserVideoMetadata) -> Bool in
      self.view(tag, PhoneBrowserVideoView.self)?.decode(bytes, metadata) ?? false
    }.runOnQueue(.main)
    // The first view stays the module's default view, which older JavaScript requires by module name.
    // Its functions are the ones above, by tag: none of ours takes a view as an argument.
    View(PhoneDisplayView.self) {
      Events("onReady", "onNeedsKeyframe")
    }
    View(PhoneDisplayPictureView.self) {
      ViewName("PhoneDisplayPicture")
      Events("onCleared", "onShown")
    }
    View(PhoneBrowserVideoView.self) {
      ViewName("PhoneBrowserVideo")
      Events("onFrameEnqueued", "onDecodeError", "onShown", "onCleared")
    }
  }

  /// The view with this tag, found on the main queue these functions run on: never by waiting for it.
  private func view<ViewType: UIView>(_ tag: Int, _ type: ViewType.Type) -> ViewType? {
    dispatchPrecondition(condition: .onQueue(.main))
    return appContext?.findView(withTag: tag, ofType: type)
  }
}

struct FramePacket: Record {
  @Field var epoch: String = ""
  @Field var data: String = ""
  @Field var width: Int = 0
  @Field var height: Int = 0
  @Field var pts: Double = 0
  @Field var key: Bool = false
  @Field var replayed: Bool = false
}

struct FrameMetadata: Record {
  @Field var epoch: String = ""
  @Field var width: Int = 0
  @Field var height: Int = 0
  @Field var pts: Double = 0
  @Field var key: Bool = false
  @Field var replayed: Bool = false

  init() {}
  init(_ packet: FramePacket) {
    epoch = packet.epoch
    width = packet.width
    height = packet.height
    pts = packet.pts
    key = packet.key
    replayed = packet.replayed
  }
}

struct PictureMetadata: Record {
  @Field var generation: Int = 0
  @Field var fence: String = ""
  @Field var width: Int = 0
  @Field var height: Int = 0
  @Field var regionWidth: Double = 0
  @Field var regionHeight: Double = 0
  @Field var upscale: Bool = true
  @Field var cornerRadius: Double = 0

  var request: PictureRequest {
    PictureRequest(generation: generation, fence: fence, width: width, height: height, regionWidth: regionWidth, regionHeight: regionHeight, upscale: upscale, cornerRadius: cornerRadius)
  }
}

struct BrowserVideoMetadata: Record {
  @Field var epoch: Int = 0
  @Field var seq: Int = 0
  @Field var width: Int = 0
  @Field var height: Int = 0
  @Field var pts: Double = 0
  @Field var key: Bool = false
  @Field var regionWidth: Double = 0
  @Field var regionHeight: Double = 0
  @Field var upscale: Bool = true
  @Field var cornerRadius: Double = 0

  var layoutRequest: PictureRequest {
    PictureRequest(generation: epoch, fence: String(epoch), width: width, height: height, regionWidth: regionWidth, regionHeight: regionHeight, upscale: upscale, cornerRadius: cornerRadius)
  }
}

final class PhoneDisplayView: ExpoView {
  let onReady = EventDispatcher()
  let onNeedsKeyframe = EventDispatcher()
  private let display = AVSampleBufferDisplayLayer()
  private var epoch = ""
  private var format: CMVideoFormatDescription?
  private var announced = false
  private var fence = KeyframeFence()
  private var recovering = false
  private var statusObservation: NSKeyValueObservation?
  /// The size of the first picture this epoch enqueued for display, awaiting the layer's readiness.
  private var awaiting: (width: Int, height: Int)?
  private var observers: [NSObjectProtocol] = []
  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .black
    display.videoGravity = .resizeAspect
    layer.addSublayer(display)
    observers.append(NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.recover() })
    for name in [NSNotification.Name.AVSampleBufferDisplayLayerFailedToDecode, NSNotification.Name.AVSampleBufferDisplayLayerRequiresFlushToResumeDecodingDidChange] {
      observers.append(NotificationCenter.default.addObserver(forName: name, object: display, queue: .main) { [weak self] _ in
        guard let self else { return }
        if name == NSNotification.Name.AVSampleBufferDisplayLayerFailedToDecode || self.display.requiresFlushToResumeDecoding { self.recover() }
      })
    }
    statusObservation = display.observe(\.status, options: [.new]) { [weak self] layer, _ in
      guard layer.status == .failed else { return }
      DispatchQueue.main.async {
        guard let self, self.display.status == .failed else { return }
        self.recover()
      }
    }
    if #available(iOS 17.4, *) {
      observers.append(NotificationCenter.default.addObserver(forName: .AVSampleBufferDisplayLayerReadyForDisplayDidChange, object: display, queue: .main) { [weak self] _ in self?.announceIfReady() })
    }
  }
  deinit { observers.forEach(NotificationCenter.default.removeObserver) }
  override func layoutSubviews() { super.layoutSubviews(); display.frame = bounds }
  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { recover() } else { onNeedsKeyframe(["epoch": epoch]) }
  }
  func reset(_ next: String, keepPicture: Bool = false) {
    epoch = next
    fence.lost()
    // A binding gap keeps the displayed image, but a privacy/lifecycle reset
    // removes it as well as every queued sample.
    if keepPicture {
      display.flush()
    } else {
      display.isHidden = true
      display.flushAndRemoveImage()
    }
    format = nil
    announced = false
    awaiting = nil
  }
  func lost(_ wanted: String) { if wanted == epoch { fence.lost() } }
  private func recover() {
    guard !recovering else { return }
    recovering = true
    reset(epoch)
    onNeedsKeyframe(["epoch": epoch, "pictureGone": true])
    recovering = false
  }
  /// Enqueueing admits a sample; it does not show it. Where the layer reports
  /// readiness, the picture is announced only once it can be seen.
  private func announceIfReady() {
    guard !announced, let size = awaiting, window != nil else { return }
    if #available(iOS 17.4, *), !display.isReadyForDisplay { return }
    display.isHidden = false
    announced = true
    awaiting = nil
    onReady(["epoch": epoch, "width": size.width, "height": size.height])
  }
  func decode(_ bytes: Data, _ frame: FrameMetadata) -> Bool {
    guard frame.epoch == epoch else { return false }
    var admitted = false
    defer { if !admitted { fence.lost() } }
    guard fence.allows(key: frame.key), window != nil, UIApplication.shared.applicationState == .active, bytes.count <= 4_194_306 else { return false }
    if display.status == .failed || display.requiresFlushToResumeDecoding { recover(); return false }
    let loss = fence.captureLoss()
    admitted = bytes.withUnsafeBytes { enqueue($0, frame) }
    if admitted { fence.enqueued(key: frame.key, lossAtAdmission: loss) }
    return admitted
  }
  private func enqueue(_ bytes: UnsafeRawBufferPointer, _ frame: FrameMetadata) -> Bool {
    let unit = H264AccessUnit(bytes)
    if frame.key {
      guard let sps = unit.sps, let pps = unit.pps else { return false }
      let base = bytes.baseAddress!.assumingMemoryBound(to: UInt8.self)
      let pointers = [UnsafePointer(base + sps.lowerBound), UnsafePointer(base + pps.lowerBound)]
      let sizes = [sps.count, pps.count]
      let result = CMVideoFormatDescriptionCreateFromH264ParameterSets(allocator: kCFAllocatorDefault, parameterSetCount: 2, parameterSetPointers: pointers, parameterSetSizes: sizes, nalUnitHeaderLength: 4, formatDescriptionOut: &format)
      guard result == noErr else { return false }
    }
    guard let format, display.isReadyForMoreMediaData, display.status != .failed else { return false }
    var size = unit.sampleLength
    guard size > 0 else { return false }
    var block: CMBlockBuffer?
    guard CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: size, blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0, dataLength: size, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block) == noErr, let block else { return false }
    var pointer: UnsafeMutablePointer<CChar>?
    var contiguous = 0
    guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: &contiguous, totalLengthOut: nil, dataPointerOut: &pointer) == noErr, let pointer, contiguous == size else { return false }
    unit.writeSample(from: bytes, into: UnsafeMutableRawBufferPointer(start: pointer, count: size))
    var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMTime(value: Int64(frame.pts), timescale: 1_000_000), decodeTimeStamp: .invalid)
    var sample: CMSampleBuffer?
    guard CMSampleBufferCreateReady(allocator: kCFAllocatorDefault, dataBuffer: block, formatDescription: format, sampleCount: 1, sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &sample) == noErr, let sample else { return false }
    // Reference pictures must be decoded, but replay never exposes an older image.
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true) {
      let item = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
      CFDictionarySetValue(item, Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(), Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
      if frame.replayed { CFDictionarySetValue(item, Unmanaged.passUnretained(kCMSampleAttachmentKey_DoNotDisplay).toOpaque(), Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()) }
    }
    let loss = fence.captureLoss()
    display.enqueue(sample)
    guard loss == fence.captureLoss() else { return false }
    guard display.status != .failed, !display.requiresFlushToResumeDecoding else { recover(); return false }
    if !frame.replayed && !announced && awaiting == nil {
      awaiting = (frame.width, frame.height)
      announceIfReady()
    }
    return true
  }
}

/// A browser picture surface: JPEG deliveries decode off the main thread and
/// only the newest finished image replaces the one shown. Pixels live only in
/// this view, and clear before anything else may aim input at them.
final class PhoneDisplayPictureView: ExpoView {
  let onCleared = EventDispatcher()
  let onShown = EventDispatcher()
  private static let decoder = DispatchQueue(label: "com.opensteer.display.picture", qos: .userInteractive)
  private let picture = CALayer()
  private let queue = PictureQueue<Data>()
  private var shown: PictureRequest?
  /// Counts every change of what is shown, so a commit learns whether its picture is still the one on screen.
  private var shownVersion = 0
  /// The shown picture's receipt until it settles after its commit. Anything that
  /// replaces or removes the picture first settles it at once, as dropped.
  private var undrawn: PictureReceipt?
  private var observers: [NSObjectProtocol] = []
  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    picture.contentsGravity = .resize
    picture.masksToBounds = true
    layer.addSublayer(picture)
    let center = NotificationCenter.default
    observers = [
      center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.blank() },
      center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.shownAgain() },
    ]
  }
  deinit {
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    queue.clear(queue.generation)
    undrawn?(.dropped)
  }
  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    place()
    CATransaction.commit()
  }
  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { blank() } else { shownAgain() }
  }
  private var showing: Bool { window != nil && UIApplication.shared.applicationState == .active }
  /// Why the view cannot show a picture now, as the development trace says it.
  private var hiddenReason: String { window == nil ? "no-window" : "app-not-active" }
  /// Development builds only: one line per picture answered, so a walk can tell a picture the
  /// view refused from one that never arrived. Nothing in a release build.
  private func trace(_ line: @autoclosure () -> String) {
    #if DEBUG
    NSLog("[opensteer-picture] native %@", line())
    #endif
  }
  func clear(_ generation: Int) {
    // Stale: this view already took a newer generation from a picture. Its picture stays.
    guard generation >= queue.generation else {
      trace("stale-clear generation=\(generation) queue=\(queue.generation)")
      return
    }
    queue.clear(generation)
    remove()
  }
  /// JavaScript may draw again what this view dropped while it could not show.
  private func shownAgain() {
    if showing {
      trace("shown-again generation=\(queue.generation)")
      onShown(["generation": queue.generation])
    }
  }
  /// Leaves the generation alone: the same deliveries may draw once the view is shown again.
  private func blank() {
    queue.clear(queue.generation)
    guard shown != nil else { return }
    remove()
    onCleared(["generation": queue.generation])
  }
  private func remove() {
    undrawn?(.dropped)
    undrawn = nil
    shown = nil
    shownVersion += 1
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    picture.contents = nil
    CATransaction.commit()
  }
  func present(_ bytes: Data, _ request: PictureRequest, settle: @escaping (PictureOutcome) -> Void) {
    let receipt = PictureReceipt(settle)
    guard showing else {
      trace("dropped generation=\(request.generation) size=\(request.width)x\(request.height) reason=\(hiddenReason)")
      receipt(.dropped)
      return
    }
    trace("offered generation=\(request.generation) size=\(request.width)x\(request.height) bytes=\(bytes.count) queue-generation=\(queue.generation)")
    if request.generation < queue.generation {
      trace("dropped generation=\(request.generation) reason=generation queue=\(queue.generation) offered=\(request.generation)")
    } else if request.generation > queue.generation {
      // The clear that would have said so never arrived: take it as that clear would have,
      // pixels and all, and draw this picture.
      trace("adopted generation=\(request.generation) queue=\(queue.generation)")
      clear(request.generation)
    }
    if let job = queue.submit(request, bytes, receipt) { decode(job) }
  }
  private func decode(_ job: PictureQueue<Data>.Job) {
    Self.decoder.async { [weak self] in
      let image = PictureDecoder.decode(job.payload, width: job.request.width, height: job.request.height)
      DispatchQueue.main.async {
        guard let self else { job.receipt(.dropped); return }
        if image == nil {
          self.trace("failed generation=\(job.request.generation) size=\(job.request.width)x\(job.request.height) bytes=\(job.payload.count) reason=undecodable-or-size-mismatch")
        }
        let result = self.queue.complete(decoded: image != nil)
        if image != nil, result.shown == nil {
          self.trace("dropped generation=\(job.request.generation) reason=superseded-or-cleared")
        }
        if let shown = result.shown, let image {
          if self.showing {
            self.draw(image, shown.request, shown.receipt)
          } else {
            self.trace("dropped generation=\(shown.request.generation) reason=\(self.hiddenReason)-before-draw")
            shown.receipt(.dropped)
          }
        }
        if let next = result.next { self.decode(next) }
      }
    }
  }
  /// Settles as presented once the picture is drawn and committed, on the main queue's next turn,
  /// if it is still the one shown: a clear or a newer draw queued before then drops it, so input
  /// never aims at a picture that was replaced or cleared. Not Core Animation's completion block:
  /// that waits for every animation committed with it, and a sheet dismissing as the page opened
  /// held the first picture hidden for seconds.
  private func draw(_ image: CGImage, _ request: PictureRequest, _ receipt: PictureReceipt) {
    undrawn?(.dropped)
    undrawn = receipt
    shown = request
    shownVersion += 1
    let version = shownVersion
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    picture.contents = image
    place()
    CATransaction.commit()
    DispatchQueue.main.async { [weak self] in
      let current = self?.shownVersion == version
      let showing = self?.showing == true
      self?.trace(
        current && showing
          ? "presented generation=\(request.generation)"
          : "dropped generation=\(request.generation) reason=\(current ? (self?.hiddenReason ?? "view-gone") : "replaced-before-commit")"
      )
      receipt(current && showing ? .presented : .dropped)
      if self?.undrawn === receipt { self?.undrawn = nil }
    }
  }
  private func place() {
    guard let shown, let rect = shown.rect(in: bounds.size) else {
      picture.isHidden = true
      return
    }
    picture.isHidden = false
    picture.frame = rect
    picture.cornerRadius = shown.radius(in: bounds.size)
  }
}

/// Hardware-accelerated H.264 browser video surface using `AVSampleBufferDisplayLayer`.
/// Transparent background, exact aspect-fit + rounded-corner placement matching
/// `PhoneDisplayPictureView`, per-frame `onFrameEnqueued` / `onDecodeError` reporting,
/// and zero spurious keyframe requests on initial mount.
final class PhoneBrowserVideoView: ExpoView {
  let onFrameEnqueued = EventDispatcher()
  let onDecodeError = EventDispatcher()
  let onShown = EventDispatcher()
  let onCleared = EventDispatcher()
  private let display = AVSampleBufferDisplayLayer()
  private var epoch = 0
  private var format: CMVideoFormatDescription?
  private var layoutRequest: PictureRequest?
  private var fence = KeyframeFence()
  private var hasEnqueued = false
  private var wasBlanked = false
  private var statusObservation: NSKeyValueObservation?
  private var observers: [NSObjectProtocol] = []

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    isOpaque = false
    clipsToBounds = true
    display.videoGravity = .resize
    display.masksToBounds = true
    display.isHidden = true
    layer.addSublayer(display)
    let center = NotificationCenter.default
    observers = [
      center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
        self?.blank()
      },
      center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
        self?.shownAgain()
      },
      center.addObserver(forName: .AVSampleBufferDisplayLayerFailedToDecode, object: display, queue: .main) { [weak self] _ in
        guard let self, self.showing, self.hasEnqueued else {
          self?.display.flush()
          return
        }
        self.reportDecodeFailure("layer-failed-to-decode")
      },
      center.addObserver(forName: .AVSampleBufferDisplayLayerRequiresFlushToResumeDecodingDidChange, object: display, queue: .main) { [weak self] _ in
        guard let self, self.display.requiresFlushToResumeDecoding else { return }
        guard self.showing, self.hasEnqueued else {
          self.display.flush()
          return
        }
        self.reportDecodeFailure("requires-flush")
      },
    ]
    statusObservation = display.observe(\.status, options: [.new]) { [weak self] layer, _ in
      guard layer.status == .failed else { return }
      DispatchQueue.main.async {
        guard let self, self.display.status == .failed else { return }
        guard self.showing, self.hasEnqueued else {
          self.display.flush()
          return
        }
        self.reportDecodeFailure("layer-status-failed")
      }
    }
  }

  deinit {
    observers.forEach(NotificationCenter.default.removeObserver)
  }

  private var showing: Bool {
    window != nil && UIApplication.shared.applicationState == .active
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    place()
    CATransaction.commit()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      blank()
    } else if wasBlanked {
      shownAgain()
    }
  }

  func reset(_ next: Int) {
    guard next >= epoch else { return }
    epoch = next
    fence.lost()
    format = nil
    hasEnqueued = false
    display.flush()
  }

  func clear(_ next: Int) {
    guard next >= epoch else { return }
    epoch = next
    fence.lost()
    format = nil
    layoutRequest = nil
    hasEnqueued = false
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    display.isHidden = true
    CATransaction.commit()
    display.flushAndRemoveImage()
  }

  private func blank() {
    fence.lost()
    format = nil
    let hadPixels = hasEnqueued
    hasEnqueued = false
    wasBlanked = true
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    display.isHidden = true
    CATransaction.commit()
    display.flushAndRemoveImage()
    if hadPixels {
      onCleared(["epoch": epoch])
    }
  }

  private func shownAgain() {
    guard showing else { return }
    let shouldNotify = wasBlanked
    wasBlanked = false
    if shouldNotify {
      onShown(["epoch": epoch])
    }
  }

  private func reportDecodeFailure(_ reason: String) {
    let currentEpoch = epoch
    fence.lost()
    format = nil
    hasEnqueued = false
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    display.isHidden = true
    CATransaction.commit()
    display.flushAndRemoveImage()
    onDecodeError(["epoch": currentEpoch, "reason": reason])
  }

  func decode(_ bytes: Data, _ frame: BrowserVideoMetadata) -> Bool {
    if frame.epoch < epoch { return false }
    if frame.epoch > epoch {
      // Adopt a newer epoch when an earlier reset/clear missed before the native view mounted.
      clear(frame.epoch)
    }
    guard showing, bytes.count <= 4_194_306 else {
      fence.lost()
      return false
    }
    if display.status == .failed || display.requiresFlushToResumeDecoding {
      reportDecodeFailure("layer-not-ready-failed")
      return false
    }
    guard fence.allows(key: frame.key) else { return false }
    // Clean backpressure: if the layer temporarily cannot accept more media data,
    // drop the current GOP fence without triggering a fatal decode error.
    guard display.isReadyForMoreMediaData else {
      fence.lost()
      return false
    }
    let loss = fence.captureLoss()
    let admitted = bytes.withUnsafeBytes { enqueue($0, frame) }
    if admitted {
      fence.enqueued(key: frame.key, lossAtAdmission: loss)
      hasEnqueued = true
      layoutRequest = frame.layoutRequest
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      place()
      CATransaction.commit()
      onFrameEnqueued([
        "epoch": epoch,
        "seq": frame.seq,
        "width": frame.width,
        "height": frame.height,
      ])
    } else {
      fence.lost()
    }
    return admitted
  }

  private func enqueue(_ bytes: UnsafeRawBufferPointer, _ frame: BrowserVideoMetadata) -> Bool {
    let unit = H264AccessUnit(bytes)
    if frame.key {
      guard let sps = unit.sps, let pps = unit.pps else {
        reportDecodeFailure("missing-sps-pps")
        return false
      }
      let base = bytes.baseAddress!.assumingMemoryBound(to: UInt8.self)
      let pointers = [UnsafePointer(base + sps.lowerBound), UnsafePointer(base + pps.lowerBound)]
      let sizes = [sps.count, pps.count]
      let result = CMVideoFormatDescriptionCreateFromH264ParameterSets(
        allocator: kCFAllocatorDefault,
        parameterSetCount: 2,
        parameterSetPointers: pointers,
        parameterSetSizes: sizes,
        nalUnitHeaderLength: 4,
        formatDescriptionOut: &format
      )
      guard result == noErr else {
        reportDecodeFailure("format-description-failed:\(result)")
        return false
      }
    }
    guard let format, display.isReadyForMoreMediaData, display.status != .failed else { return false }
    var size = unit.sampleLength
    guard size > 0 else { return false }
    var block: CMBlockBuffer?
    guard CMBlockBufferCreateWithMemoryBlock(
      allocator: kCFAllocatorDefault,
      memoryBlock: nil,
      blockLength: size,
      blockAllocator: kCFAllocatorDefault,
      customBlockSource: nil,
      offsetToData: 0,
      dataLength: size,
      flags: kCMBlockBufferAssureMemoryNowFlag,
      blockBufferOut: &block
    ) == noErr, let block else { return false }
    var pointer: UnsafeMutablePointer<CChar>?
    var contiguous = 0
    guard CMBlockBufferGetDataPointer(
      block,
      atOffset: 0,
      lengthAtOffsetOut: &contiguous,
      totalLengthOut: nil,
      dataPointerOut: &pointer
    ) == noErr, let pointer, contiguous == size else { return false }
    unit.writeSample(from: bytes, into: UnsafeMutableRawBufferPointer(start: pointer, count: size))
    var timing = CMSampleTimingInfo(
      duration: .invalid,
      presentationTimeStamp: CMTime(value: Int64(frame.pts), timescale: 1_000_000),
      decodeTimeStamp: .invalid
    )
    var sample: CMSampleBuffer?
    guard CMSampleBufferCreateReady(
      allocator: kCFAllocatorDefault,
      dataBuffer: block,
      formatDescription: format,
      sampleCount: 1,
      sampleTimingEntryCount: 1,
      sampleTimingArray: &timing,
      sampleSizeEntryCount: 1,
      sampleSizeArray: &size,
      sampleBufferOut: &sample
    ) == noErr, let sample else { return false }
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true) {
      let item = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
      CFDictionarySetValue(
        item,
        Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
        Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
      )
    }
    let loss = fence.captureLoss()
    display.enqueue(sample)
    guard loss == fence.captureLoss() else { return false }
    guard display.status != .failed, !display.requiresFlushToResumeDecoding else {
      reportDecodeFailure("enqueue-status-failed")
      return false
    }
    return true
  }

  private func place() {
    guard hasEnqueued, let req = layoutRequest, let rect = req.rect(in: bounds.size) else {
      display.isHidden = true
      return
    }
    display.isHidden = false
    display.frame = rect
    display.cornerRadius = req.radius(in: bounds.size)
  }
}
