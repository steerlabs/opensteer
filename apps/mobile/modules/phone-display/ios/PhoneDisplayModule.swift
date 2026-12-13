import AVFoundation
import ExpoModulesCore

public final class PhoneDisplayModule: Module {
  public func definition() -> ModuleDefinition {
    Name("PhoneDisplay")
    // JavaScript reads this before using decodeBytes: an older binary keeps the base64 path.
    Constant("binaryPresentationVersion") { 1 }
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
    AsyncFunction("decodeForView") { (tag: Int, frame: FramePacket, promise: Promise) in
      guard let view = self.view(tag, PhoneDisplayView.self) else { promise.resolve(false); return }
      let data = frame.data
      view.decode(FrameMetadata(frame), promise: promise) {
        data.utf8.count <= 5_592_408 ? Data(base64Encoded: data) : nil
      }
    }.runOnQueue(.main)
    // Expo copies the Uint8Array into Data once, on the JavaScript thread.
    AsyncFunction("decodeBytesForView") { (tag: Int, bytes: Data, metadata: FrameMetadata, promise: Promise) in
      guard let view = self.view(tag, PhoneDisplayView.self) else { promise.resolve(false); return }
      view.decode(metadata, promise: promise) { bytes }
    }.runOnQueue(.main)
    // The first view stays the module's default view, which older JavaScript requires by module name.
    // Its functions are the ones above, by tag: none of ours takes a view as an argument.
    View(PhoneDisplayView.self) {
      Events("onReady", "onNeedsKeyframe")
    }
    View(PhoneMediaSurfaceView.self) {
      ViewName("PhoneMediaSurface")
      Events("onMediaState")
      Prop("endpointUrl") { (view: PhoneMediaSurfaceView, value: String) in view.setEndpointUrl(value) }
      Prop("authHeader") { (view: PhoneMediaSurfaceView, value: String) in view.setAuthHeader(value) }
      Prop("apiVersion") { (view: PhoneMediaSurfaceView, value: String) in view.setApiVersion(value) }
      Prop("target") { (view: PhoneMediaSurfaceView, value: [String: Any]?) in view.setTarget(value) }
      Prop("mode") { (view: PhoneMediaSurfaceView, value: String) in view.setMode(value) }
      Prop("active") { (view: PhoneMediaSurfaceView, value: Bool) in view.setActive(value) }
      Prop("preserve") { (view: PhoneMediaSurfaceView, value: Bool) in view.setPreserve(value) }
      Prop("upscale") { (view: PhoneMediaSurfaceView, value: Bool) in view.setUpscale(value) }
      Prop("zoomScale") { (view: PhoneMediaSurfaceView, value: Double?) in view.setZoomScale(value ?? 1) }
      Prop("cornerRadius") { (view: PhoneMediaSurfaceView, value: Double) in view.setCornerRadius(value) }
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

final class PhoneDisplayView: ExpoView {
  let onReady = EventDispatcher()
  let onNeedsKeyframe = EventDispatcher()
  private let display = AVSampleBufferDisplayLayer()
  private var epoch = ""
  private let prepQueue = DispatchQueue(label: "com.opensteer.phone-display.prepare", qos: .userInitiated)
  private var builder = H264SampleBuilder()
  private var pending = 0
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
    builder = H264SampleBuilder()
    announced = false
    awaiting = nil
  }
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
  func decode(_ frame: FrameMetadata, promise: Promise, read: @escaping () -> Data?) {
    guard frame.epoch == epoch else { promise.resolve(false); return }
    guard pending < 4, window != nil, UIApplication.shared.applicationState == .active else {
      fence.lost()
      builder = H264SampleBuilder()
      promise.resolve(false)
      return
    }
    pending += 1
    let current = builder
    let key = frame.key, pts = Int64(frame.pts), replayed = frame.replayed
    prepQueue.async { [weak self] in
      let sample = read().flatMap { data -> CMSampleBuffer? in
        guard data.count <= 4_194_306 else { return nil }
        return data.withUnsafeBytes { current.build($0, key: key, pts: pts, replayed: replayed) }
      }
      // Serial preparation preserves decode order. Only a main-thread enqueue
      // returns credit, and even a same-epoch reset retires the old builder.
      DispatchQueue.main.async { [weak self] in
        guard let self else { promise.resolve(false); return }
        self.pending -= 1
        guard self.builder === current, frame.epoch == self.epoch else { promise.resolve(false); return }
        let admitted = sample.map { self.enqueue($0, frame) } ?? false
        if !admitted { self.fence.lost() }
        promise.resolve(admitted)
      }
    }
  }
  private func enqueue(_ sample: CMSampleBuffer, _ frame: FrameMetadata) -> Bool {
    guard fence.allows(key: frame.key), window != nil, UIApplication.shared.applicationState == .active else { return false }
    if display.status == .failed || display.requiresFlushToResumeDecoding { recover(); return false }
    guard display.isReadyForMoreMediaData else { return false }
    let loss = fence.captureLoss()
    display.enqueue(sample)
    guard loss == fence.captureLoss() else { return false }
    guard display.status != .failed, !display.requiresFlushToResumeDecoding else { recover(); return false }
    fence.enqueued(key: frame.key, lossAtAdmission: loss)
    if !frame.replayed && !announced && awaiting == nil {
      awaiting = (frame.width, frame.height)
      announceIfReady()
    }
    return true
  }
}

/// Unified native `/v1/media` surface for iOS: subscribes through the shared `NativeMediaLinkPool`,
/// decodes hardware H.264 into `AVSampleBufferDisplayLayer` (and JPEG frames and posters into a
/// `CALayer`), tells the link each frame it decoded, and emits ONLY lightweight state events to
/// React Native — zero video/image bytes cross the JS bridge.
final class PhoneMediaSurfaceView: ExpoView {
  let onMediaState = EventDispatcher()

  private let displayLayer = AVSampleBufferDisplayLayer()
  private let stillLayer = CALayer()
  private let decodeQueue = DispatchQueue(label: "com.opensteer.media-surface.decode", qos: .userInteractive)
  private let videoQueue = DispatchQueue(label: "com.opensteer.media-surface.video", qos: .userInteractive)

  private var endpointUrl = ""
  private var authHeader = ""
  private var apiVersion = ""
  private var target: MediaSubscribeTarget?
  private var mode = "control"
  private var active = false
  private var inBackground = false
  private var preserve = false
  private var upscale = true
  private var zoomScale: Double = 1
  private var cornerRadius: Double = 0

  private struct SubscriptionKey: Equatable {
    let endpoint: String
    let apiVersion: String
    let target: MediaSubscribeTarget
    let mode: String
  }

  private var subscriptionKey: SubscriptionKey?
  private var pictureFence: UInt64 = 0
  private var awaitingDisplay: (MediaFrameHeader, MediaConfigBody)?
  private var subscriptionGen: UInt64 = 0
  private var token: MediaSubscriptionToken?
  /// Main-thread atomic keyframe gate so samples already queued from `videoQueue`
  /// cannot enqueue deltas after main rejects a sample or flushes `displayLayer`.
  private var mainWaitingForKey = true
  /// What the media link last said about this view's subscription.
  private var phase = MediaViewPhase.connecting.rawValue
  private var reason: String?
  private var stale = true
  private var config: MediaConfigBody?
  /// The CONFIG of the decoded frame on screen, which input maps onto.
  private var displayedConfig: MediaConfigBody?
  /// A decoded frame is on screen, from this subscription or (kept by `preserve`) an earlier one.
  private var hasFrame = false
  private var showingVideo = false
  /// The still layer shows a JPEG frame or the poster.
  private var showingStill = false
  private var posterSize: CGSize?
  private var published: NSDictionary?

  // Owned exclusively by `videoQueue` so Annex-B parsing, CMSampleBuffer creation,
  // and link-token keyframe requests run off main without cross-thread ARC races.
  private var workerGen: UInt64 = 0
  private var workerToken: MediaSubscriptionToken?
  private let workerBuilder = H264SampleBuilder()
  private var workerConfig: MediaConfigBody?
  private var workerWaitingForKey = true
  private var workerLastKeyReqAt: TimeInterval = 0
  private var workerCanRender = false
  private var observers: [NSObjectProtocol] = []
  private var statusObservation: NSKeyValueObservation?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    isOpaque = false
    clipsToBounds = true

    stillLayer.contentsGravity = .resize
    stillLayer.masksToBounds = true
    stillLayer.isHidden = true
    layer.addSublayer(stillLayer)

    displayLayer.videoGravity = .resize
    displayLayer.masksToBounds = true
    displayLayer.isHidden = true
    layer.addSublayer(displayLayer)

    let center = NotificationCenter.default
    inBackground = UIApplication.shared.applicationState == .background
    observers = [
      // Unsubscribe on real backgrounding (not `willResignActive` for Control Center/banners)
      // so Control Center never flushes the video and backgrounding releases the Host producer promptly.
      center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
        self?.handleBackground()
      },
      center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
        self?.handleForeground()
      },
      center.addObserver(forName: .AVSampleBufferDisplayLayerFailedToDecode, object: displayLayer, queue: .main) { [weak self] _ in
        self?.recoverVideoDecoder()
      },
      center.addObserver(forName: .AVSampleBufferDisplayLayerRequiresFlushToResumeDecodingDidChange, object: displayLayer, queue: .main) { [weak self] _ in
        if self?.displayLayer.requiresFlushToResumeDecoding == true {
          self?.recoverVideoDecoder()
        }
      },
    ]
    if #available(iOS 17.4, *) {
      observers.append(center.addObserver(forName: .AVSampleBufferDisplayLayerReadyForDisplayDidChange,
        object: displayLayer, queue: .main) { [weak self] _ in self?.showReadyWindowFrame() })
    }
    statusObservation = displayLayer.observe(\.status, options: [.new]) { [weak self] layer, _ in
      guard layer.status == .failed else { return }
      DispatchQueue.main.async { [weak self] in
        if self?.displayLayer.status == .failed {
          self?.recoverVideoDecoder()
        }
      }
    }
  }

  deinit {
    observers.forEach(NotificationCenter.default.removeObserver)
    token?.unsubscribe()
  }

  func setEndpointUrl(_ value: String) { endpointUrl = value; syncSubscription() }
  func setAuthHeader(_ value: String) {
    authHeader = value
    if !endpointUrl.isEmpty {
      NativeMediaLinkPool.shared.updateAuthHeader(
        endpointUrl: endpointUrl,
        apiVersion: apiVersion,
        authHeader: value
      )
    }
    syncSubscription()
  }
  func setApiVersion(_ value: String) { apiVersion = value; syncSubscription() }
  func setTarget(_ value: [String: Any]?) {
    target = value.flatMap { object in
      guard let data = try? JSONSerialization.data(withJSONObject: object) else { return nil }
      return try? JSONDecoder().decode(MediaSubscribeTarget.self, from: data)
    }
    syncSubscription()
  }
  func setMode(_ value: String) { mode = value; syncSubscription() }
  func setActive(_ value: Bool) { active = value; syncSubscription() }
  func setPreserve(_ value: Bool) { preserve = value }
  func setUpscale(_ value: Bool) { upscale = value; placeLayers() }
  func setZoomScale(_ value: Double) {
    guard zoomScale != value else { return }
    zoomScale = value
    token?.setViewLongSide(viewLongSide())
  }
  func setCornerRadius(_ value: Double) { cornerRadius = value; placeLayers() }

  override func layoutSubviews() {
    super.layoutSubviews()
    placeLayers()
    if !bounds.isEmpty {
      token?.setViewLongSide(viewLongSide())
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    let canRender = window != nil && !inBackground
    videoQueue.async { [weak self] in
      self?.workerCanRender = canRender
    }
    if window == nil {
      flushDisplayForHidden()
    }
    syncSubscription()
  }

  /// The magnified long side in pixels; before the first layout, use the screen's long side.
  private func viewLongSide() -> Int {
    let screen = window?.screen ?? UIScreen.main
    let points = bounds.isEmpty
      ? max(screen.bounds.width, screen.bounds.height)
      : max(bounds.width, bounds.height)
    return PictureLayout.viewLongSide(pixels: Double(points) * max(1, Double(screen.scale)), zoomScale: zoomScale)
  }

  private func syncSubscription() {
    // Auth header rotates in-place on the pooled link without tearing down the subscription.
    let nextKey = active && !inBackground && window != nil && !endpointUrl.isEmpty
      ? target.map { SubscriptionKey(endpoint: endpointUrl, apiVersion: apiVersion, target: $0, mode: mode) }
      : nil
    if nextKey == subscriptionKey { return }

    // A Retry is this too: the old subscription goes, then a new one starts.
    token?.unsubscribe()
    token = nil
    mainWaitingForKey = true
    awaitingDisplay = nil
    pictureFence = 0
    subscriptionKey = nextKey
    subscriptionGen &+= 1
    let gen = subscriptionGen
    let canRender = window != nil && !inBackground
    videoQueue.async { [weak self] in
      guard let self else { return }
      self.workerGen = gen
      self.workerToken = nil
      self.workerBuilder.format = nil
      self.workerConfig = nil
      self.workerWaitingForKey = true
      self.workerCanRender = canRender
    }
    // Nothing on screen is from a subscription that has not decoded a frame yet.
    phase = MediaViewPhase.connecting.rawValue
    reason = nil
    stale = true

    guard let nextKey else {
      publishState()
      return
    }

    // Preserve the last shown picture across session rebinds when `preserve` is enabled;
    // otherwise clear immediately before subscribing to a different surface.
    if preserve && (showingVideo || showingStill) {
      displayLayer.flush()
    } else {
      config = nil
      clearPicture()
    }
    publishState()

    // Callbacks run in order on the link queue. Async decode results carry this fence back to main.
    var receivedPictureFence: UInt64 = 0
    let callbacks = MediaSubscriptionCallbacks(
      onAttached: { [weak self] attachedToken in
        self?.videoQueue.async { [weak self] in
          guard let self, self.workerGen == gen else { return }
          self.workerToken = attachedToken
        }
      },
      onState: { [weak self] state in
        if state.phase == .protected {
          receivedPictureFence &+= 1
          self?.videoQueue.async { [weak self] in
            guard let self, self.workerGen == gen else { return }
            self.workerBuilder.format = nil
            self.workerWaitingForKey = true
          }
        }
        let fence = receivedPictureFence
        DispatchQueue.main.async {
          guard let self, self.subscriptionGen == gen else { return }
          self.phase = state.phase.rawValue
          self.reason = state.reason
          self.stale = state.stale
          if state.phase == .protected {
            self.pictureFence = fence
            self.clearPicture()
          }
          self.publishState()
        }
      },
      onConfig: { [weak self] cfg in
        self?.videoQueue.async { [weak self] in
          guard let self, self.workerGen == gen else { return }
          self.handleConfigOnVideoQueue(cfg)
        }
        DispatchQueue.main.async {
          guard let self, self.subscriptionGen == gen else { return }
          self.config = cfg
          // A poster takes the page's shape until a frame brings its own CONFIG.
          if !self.hasFrame { self.placeLayers() }
        }
      },
      onFrame: { [weak self] header, payload in
        let fence = receivedPictureFence
        self?.videoQueue.async { [weak self] in
          guard let self, self.workerGen == gen else { return }
          self.handleFrameOnVideoQueue(gen: gen, fence: fence, header: header, payload: payload)
        }
      },
      onPoster: { [weak self] header, payload in
        let fence = receivedPictureFence
        DispatchQueue.main.async {
          guard let self, self.subscriptionGen == gen else { return }
          self.handlePoster(header, payload: payload, fence: fence)
        }
      }
    )

    token = NativeMediaLinkPool.shared.subscribe(
      endpointUrl: endpointUrl,
      authHeader: authHeader,
      apiVersion: apiVersion,
      target: nextKey.target,
      mode: mode,
      viewLongSide: viewLongSide(),
      callbacks: callbacks
    )
  }

  private func clearPicture() {
    releaseAwaitingDisplay()
    mainWaitingForKey = true
    displayedConfig = nil
    hasFrame = false
    showingVideo = false
    showingStill = false
    posterSize = nil
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    displayLayer.isHidden = true
    stillLayer.isHidden = true
    stillLayer.contents = nil
    CATransaction.commit()
    displayLayer.flushAndRemoveImage()
  }

  private func flushDisplayForHidden() {
    mainWaitingForKey = true
    videoQueue.async { [weak self] in
      guard let self else { return }
      self.workerWaitingForKey = true
      self.workerBuilder.format = nil
      self.workerConfig = nil
      self.workerCanRender = false
    }
    displayLayer.flush()
  }

  private func handleBackground() {
    inBackground = true
    flushDisplayForHidden()
    syncSubscription()
  }

  private func handleForeground() {
    inBackground = false
    let canRender = window != nil
    videoQueue.async { [weak self] in
      self?.workerCanRender = canRender
    }
    syncSubscription()
  }

  private func handleConfigOnVideoQueue(_ cfg: MediaConfigBody) {
    let prev = workerConfig
    workerConfig = cfg
    let changed =
      prev == nil
      || prev?.epoch != cfg.epoch
      || prev?.codec != cfg.codec
      || prev?.captureWidth != cfg.captureWidth
      || prev?.captureHeight != cfg.captureHeight
    if workerBuilder.format == nil || changed {
      workerWaitingForKey = true
    }
  }

  private func handlePoster(_ header: MediaPosterHeader, payload: Data, fence: UInt64) {
    guard !hasFrame, fence == pictureFence else { return }
    let gen = subscriptionGen
    decodeQueue.async { [weak self] in
      guard let image = PictureDecoder.decode(payload, width: Int(header.width), height: Int(header.height)) else {
        return
      }
      DispatchQueue.main.async {
        guard let self, self.subscriptionGen == gen, self.pictureFence == fence, !self.hasFrame else { return }
        self.posterSize = CGSize(width: Int(header.width), height: Int(header.height))
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        self.stillLayer.contents = image
        self.showingStill = true
        self.placeLayers()
        CATransaction.commit()
        self.publishState()
      }
    }
  }

  /// Asks for a keyframe at most once a second while the decoder waits for one.
  private func requestKeyframeOnVideoQueue() {
    let now = CACurrentMediaTime()
    guard now - workerLastKeyReqAt >= 1.0 else { return }
    workerLastKeyReqAt = now
    workerToken?.requestKeyframe()
  }

  private func handleFrameOnVideoQueue(gen: UInt64, fence: UInt64, header: MediaFrameHeader, payload: Data) {
    let frameConfig = workerConfig.flatMap { $0.epoch == header.epoch ? $0 : nil }
    if header.codec == .jpeg {
      handleJpegFrameOnWorker(gen: gen, fence: fence, header: header, payload: payload, frameConfig: frameConfig)
      return
    }

    guard workerCanRender else {
      workerWaitingForKey = true
      workerToken?.released(header)
      return
    }

    if workerWaitingForKey && !header.isKey {
      workerToken?.released(header)
      requestKeyframeOnVideoQueue()
      return
    }

    let sample = payload.withUnsafeBytes {
      workerBuilder.build($0, key: header.isKey, pts: Int64(header.ptsMicros))
    }
    guard let sample else {
      workerToken?.released(header)
      workerWaitingForKey = true
      workerBuilder.format = nil
      workerLastKeyReqAt = CACurrentMediaTime()
      workerToken?.requestKeyframe()
      DispatchQueue.main.async { [weak self] in
        guard let self, self.subscriptionGen == gen else { return }
        self.mainWaitingForKey = true
        self.displayLayer.flush()
      }
      return
    }

    workerWaitingForKey = false
    DispatchQueue.main.async { [weak self] in
      guard let self, self.subscriptionGen == gen else { return }
      guard self.pictureFence == fence else {
        self.token?.released(header)
        return
      }
      self.enqueuePreparedH264Sample(sample: sample, header: header, frameConfig: frameConfig)
    }
  }

  private func enqueuePreparedH264Sample(
    sample: CMSampleBuffer,
    header: MediaFrameHeader,
    frameConfig: MediaConfigBody?
  ) {
    guard window != nil, !inBackground, !(mainWaitingForKey && !header.isKey) else {
      token?.released(header)
      return
    }
    if displayLayer.status == .failed || displayLayer.requiresFlushToResumeDecoding {
      token?.released(header)
      recoverVideoDecoder()
      return
    }
    if !displayLayer.isReadyForMoreMediaData {
      token?.released(header)
      mainWaitingForKey = true
      let gen = subscriptionGen
      videoQueue.async { [weak self] in
        guard let self, self.workerGen == gen else { return }
        self.workerWaitingForKey = true
        self.requestKeyframeOnVideoQueue()
      }
      return
    }

    // The picture on screen stays until this frame is displayed: a Mac window's geometry, and
    // input, move with `displayedConfig` only then.
    displayLayer.enqueue(sample)
    if displayLayer.status == .failed || displayLayer.requiresFlushToResumeDecoding {
      token?.released(header)
      recoverVideoDecoder()
      return
    }
    mainWaitingForKey = false
    if let frameConfig, frameConfig.displayWindow == true {
      releaseAwaitingDisplay()
      awaitingDisplay = (header, frameConfig)
      showReadyWindowFrame()
    } else {
      showVideoFrame(header, config: frameConfig)
    }
  }

  /// A window frame enqueued but not yet displayed never will be: its acknowledgement goes on.
  private func releaseAwaitingDisplay() {
    guard let (header, _) = awaitingDisplay else { return }
    awaitingDisplay = nil
    token?.released(header)
  }

  private func showReadyWindowFrame() {
    guard let (header, config) = awaitingDisplay, window != nil, !inBackground else { return }
    if #available(iOS 17.4, *), !displayLayer.isReadyForDisplay { return }
    awaitingDisplay = nil
    showVideoFrame(header, config: config)
  }

  private func showVideoFrame(_ header: MediaFrameHeader, config: MediaConfigBody?) {
    token?.decoded(header)
    if hasFrame && showingVideo && !showingStill && posterSize == nil && displayedConfig == config {
      return
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    stillLayer.contents = nil
    showFrame(config, video: true)
    CATransaction.commit()
  }

  private func handleJpegFrameOnWorker(
    gen: UInt64,
    fence: UInt64,
    header: MediaFrameHeader,
    payload: Data,
    frameConfig: MediaConfigBody?
  ) {
    decodeQueue.async { [weak self] in
      let image = PictureDecoder.decode(payload, width: Int(header.width), height: Int(header.height))
      DispatchQueue.main.async {
        guard let self, self.subscriptionGen == gen else { return }
        guard self.pictureFence == fence, let image else {
          self.token?.released(header)
          return
        }
        self.token?.decoded(header)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        self.stillLayer.contents = image
        self.showFrame(frameConfig, video: false)
        CATransaction.commit()
      }
    }
  }

  /// A decoded frame is on screen, in the video layer or (JPEG) the still layer.
  private func showFrame(_ frameConfig: MediaConfigBody?, video: Bool) {
    hasFrame = true
    displayedConfig = frameConfig
    showingVideo = video
    showingStill = !video
    posterSize = nil
    placeLayers()
    publishState()
  }

  private func recoverVideoDecoder() {
    if case .display? = target {
      clearPicture()
      publishState()
    }
    mainWaitingForKey = true
    let gen = subscriptionGen
    videoQueue.async { [weak self] in
      guard let self, self.workerGen == gen else { return }
      self.workerWaitingForKey = true
      self.workerBuilder.format = nil
      self.workerLastKeyReqAt = CACurrentMediaTime()
    }
    displayLayer.flush()
    token?.requestKeyframe()
  }

  private func placeLayers() {
    let activeConfig = displayedConfig ?? config
    let rasterW = Int(activeConfig?.captureWidth ?? posterSize.map { Double($0.width) } ?? Double(bounds.width))
    let rasterH = Int(activeConfig?.captureHeight ?? posterSize.map { Double($0.height) } ?? Double(bounds.height))
    let layout = PictureLayout(
      width: max(1, rasterW),
      height: max(1, rasterH),
      config: activeConfig,
      upscale: upscale,
      cornerRadius: cornerRadius
    )
    guard let rect = layout.rect(in: bounds.size) else {
      if !displayLayer.isHidden { displayLayer.isHidden = true }
      if !stillLayer.isHidden { stillLayer.isHidden = true }
      return
    }
    let rad = layout.radius(in: bounds.size)
    if showingVideo {
      if displayLayer.isHidden { displayLayer.isHidden = false }
      if displayLayer.frame != rect { displayLayer.frame = rect }
      if displayLayer.cornerRadius != rad { displayLayer.cornerRadius = rad }
    } else if !displayLayer.isHidden {
      displayLayer.isHidden = true
    }
    if showingStill && !showingVideo {
      if stillLayer.isHidden { stillLayer.isHidden = false }
      if stillLayer.frame != rect { stillLayer.frame = rect }
      if stillLayer.cornerRadius != rad { stillLayer.cornerRadius = rad }
    } else if !stillLayer.isHidden {
      stillLayer.isHidden = true
    }
  }

  /// Reports what the browser view rules read (`media-picture.ts`), the same keys as Android:
  /// the subscription's phase and reason, whether no frame of it is decoded yet, whether a poster
  /// or frame is on screen, and the geometry of the decoded frame on screen.
  private func publishState() {
    var payload: [String: Any] = [
      "phase": phase,
      "stale": stale,
      "hasPicture": showingVideo || showingStill,
    ]
    if let reason { payload["reason"] = reason }
    if let posterSize {
      payload["posterWidth"] = posterSize.width
      payload["posterHeight"] = posterSize.height
    }
    if hasFrame, let cfg = displayedConfig {
      if cfg.displayWindow == true { payload["displayWindow"] = true }
      payload["geometryRevision"] = cfg.geometryRevision
      payload["viewportWidth"] = cfg.viewportWidth
      payload["viewportHeight"] = cfg.viewportHeight
      payload["captureWidth"] = cfg.captureWidth
      payload["captureHeight"] = cfg.captureHeight
      if let crop = cfg.crop {
        payload["cropWidth"] = crop.width
        payload["cropHeight"] = crop.height
      }
      if let rev = cfg.captureRevision { payload["captureRevision"] = rev }
    }
    let next = payload as NSDictionary
    guard next != published else { return }
    published = next
    onMediaState(payload)
  }
}
