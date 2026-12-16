import AVFoundation
import ExpoModulesCore

public final class PhoneDisplayModule: Module {
  private var backgroundObserver: NSObjectProtocol?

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
    OnCreate {
      self.backgroundObserver = NotificationCenter.default.addObserver(
        forName: UIApplication.didEnterBackgroundNotification,
        object: nil,
        queue: .main
      ) { _ in
        NativeMediaLinkPool.shared.closeIdleClients()
      }
    }
    OnDestroy {
      if let observer = self.backgroundObserver {
        NotificationCenter.default.removeObserver(observer)
        self.backgroundObserver = nil
      }
    }
    AsyncFunction("preconnectMediaLink") { (endpointUrl: String, authHeader: String, apiVersion: String?) -> Void in
      NativeMediaLinkPool.shared.preconnect(
        endpointUrl: endpointUrl,
        authHeader: authHeader,
        apiVersion: apiVersion ?? ""
      )
    }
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

extension AVSampleBufferDisplayLayer: SampleBufferDisplayTarget {
  var isFailed: Bool { status == .failed }
}

/// Non-UIView worker owning off-thread JPEG/poster decode queueing so `decodeQueue` and link
/// callbacks never retain `PhoneMediaSurfaceView` off the main thread.
private final class PictureDecodeWorker {
  enum Job {
    case frame(
      gen: UInt64,
      fence: UInt64,
      header: MediaFrameHeader,
      payload: Data,
      config: MediaConfigBody?,
      token: MediaSubscriptionToken?
    )
    case poster(gen: UInt64, fence: UInt64, header: MediaPosterHeader, payload: Data)
  }

  private let decodeQueue = DispatchQueue(label: "com.opensteer.media-surface.decode", qos: .userInteractive)
  private let lock = NSLock()
  private let gate = LatestPictureDecodeGate<Job>()
  private var currentGen: UInt64 = 0
  private var currentFence: UInt64 = 0
  private var hasLiveVideo = false

  var onPosterDecoded: ((UInt64, UInt64, MediaPosterHeader, CGImage) -> Void)?
  var onFrameDecoded: ((UInt64, UInt64, MediaFrameHeader, MediaConfigBody?, MediaSubscriptionToken?, CGImage) -> Void)?

  func updateState(
    gen: UInt64,
    fence: UInt64,
    hasLiveVideo: Bool,
    dropPending: Bool,
    dropPostersOnly: Bool = false
  ) {
    var dropped: Job?
    lock.lock()
    if gen > currentGen || (gen == currentGen && fence >= currentFence) {
      currentGen = gen
      currentFence = fence
      self.hasLiveVideo = hasLiveVideo
    }
    if dropPending || dropPostersOnly {
      dropped = gate.dropPending(postersOnly: !dropPending && dropPostersOnly)
    }
    lock.unlock()
    if case .frame(_, _, let header, _, _, let jobToken)? = dropped {
      jobToken?.released(header)
    }
  }

  func submit(_ job: Job, isPoster: Bool) {
    let outcome: LatestPictureDecodeGate<Job>.SubmitResult
    lock.lock()
    let rejected: Bool
    switch job {
    case .poster(let gen, let fence, _, _):
      rejected = hasLiveVideo || gen != currentGen || fence != currentFence
    case .frame(let gen, let fence, _, _, _, _):
      rejected = gen != currentGen || fence != currentFence
    }
    if !isPoster && rejected {
      lock.unlock()
      if case .frame(_, _, let header, _, _, let jobToken) = job {
        jobToken?.released(header)
      }
      return
    }
    outcome = gate.submit(job, isPoster: isPoster, hasLiveVideo: rejected)
    lock.unlock()

    switch outcome {
    case .dropped:
      if case .frame(_, _, let header, _, _, let jobToken) = job {
        jobToken?.released(header)
      }
    case .queued(let superseded):
      if case .frame(_, _, let oldHeader, _, _, let oldToken)? = superseded {
        oldToken?.released(oldHeader)
      }
    case .startNow:
      decodeQueue.async { [self] in
        self.runDecodeLoop(initial: job)
      }
    }
  }

  private func runDecodeLoop(initial: Job) {
    var current: Job? = initial
    while let job = current {
      execute(job)
      lock.lock()
      current = gate.finishActive()
      lock.unlock()
    }
  }

  private func execute(_ job: Job) {
    switch job {
    case .poster(let gen, let fence, let header, let payload):
      lock.lock()
      let valid = gen == currentGen && fence == currentFence && !hasLiveVideo
      lock.unlock()
      guard valid else { return }
      guard let image = PictureDecoder.decode(payload, width: Int(header.width), height: Int(header.height)) else {
        return
      }
      onPosterDecoded?(gen, fence, header, image)

    case .frame(let gen, let fence, let header, let payload, let frameConfig, let jobToken):
      lock.lock()
      let valid = gen == currentGen && fence == currentFence
      lock.unlock()
      guard valid else {
        jobToken?.released(header)
        return
      }
      guard let image = PictureDecoder.decode(payload, width: Int(header.width), height: Int(header.height)) else {
        jobToken?.released(header)
        return
      }
      onFrameDecoded?(gen, fence, header, frameConfig, jobToken, image)
    }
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
  private let videoWorker: VideoDisplayWorker
  private let pictureWorker = PictureDecodeWorker()
  private let steadyVideoGate = SteadyVideoGate()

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
  private var awaitingDisplay: (
    gen: UInt64,
    fence: UInt64,
    gateRev: UInt64,
    header: MediaFrameHeader,
    config: MediaConfigBody?,
    token: MediaSubscriptionToken?
  )?
  private var subscriptionGen: UInt64 = 0
  private var token: MediaSubscriptionToken?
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

  private var observers: [NSObjectProtocol] = []
  private var statusObservation: NSKeyValueObservation?

  required init(appContext: AppContext? = nil) {
    self.videoWorker = VideoDisplayWorker(displayTarget: displayLayer)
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

    let pictures = pictureWorker
    let steadyGate = steadyVideoGate
    videoWorker.onJpegFrame = { gen, fence, header, payload, frameConfig, frameToken in
      steadyGate.invalidate()
      pictures.submit(
        .frame(gen: gen, fence: fence, header: header, payload: payload, config: frameConfig, token: frameToken),
        isPoster: false
      )
    }
    videoWorker.onSamplesEnqueued = { [weak self] entries in
      var pendingForMain: [VideoReadinessQueue<CMSampleBuffer>.Entry] = []
      for entry in entries {
        if steadyGate.matches(gen: entry.gen, fence: entry.fence, config: entry.config) {
          entry.token?.decoded(entry.header)
        } else {
          pendingForMain.append(entry)
        }
      }
      guard !pendingForMain.isEmpty else { return }
      let gateRev = steadyGate.currentRev()
      DispatchQueue.main.async { [weak self] in
        guard let self else {
          for entry in pendingForMain {
            entry.token?.released(entry.header)
          }
          return
        }
        for entry in pendingForMain {
          self.onVideoSampleEnqueued(
            gen: entry.gen,
            fence: entry.fence,
            gateRev: gateRev,
            header: entry.header,
            frameConfig: entry.config,
            frameToken: entry.token
          )
        }
      }
    }
    videoWorker.onRecoveryStarted = { [weak self] gen in
      steadyGate.invalidate()
      DispatchQueue.main.async { [weak self] in
        guard let self, self.subscriptionGen == gen else { return }
        self.releaseAwaitingDisplay()
      }
    }
    videoWorker.onRecoveryClearedPicture = { [weak self] gen in
      DispatchQueue.main.async { [weak self] in
        guard let self, self.subscriptionGen == gen else { return }
        self.clearPictureVisuals()
        self.publishState()
      }
    }
    pictureWorker.onPosterDecoded = { [weak self] gen, fence, header, image in
      DispatchQueue.main.async { [weak self] in
        guard let self, self.subscriptionGen == gen, self.pictureFence == fence,
          !self.hasFrame, !self.showingVideo
        else { return }
        self.steadyVideoGate.invalidate()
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
    pictureWorker.onFrameDecoded = { [weak self] gen, fence, header, frameConfig, jobToken, image in
      DispatchQueue.main.async { [weak self] in
        guard let self, self.subscriptionGen == gen, self.pictureFence == fence else {
          jobToken?.released(header)
          return
        }
        jobToken?.decoded(header)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        self.stillLayer.contents = image
        self.showFrame(frameConfig, video: false)
        CATransaction.commit()
      }
    }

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
        self?.recoverVideoDecoder(expectedGen: nil, onlyIfFailedOrNeedsFlush: false)
      },
      center.addObserver(forName: .AVSampleBufferDisplayLayerRequiresFlushToResumeDecodingDidChange, object: displayLayer, queue: .main) { [weak self] _ in
        self?.recoverVideoDecoder(expectedGen: nil, onlyIfFailedOrNeedsFlush: true)
      },
    ]
    if #available(iOS 17.4, *) {
      observers.append(center.addObserver(forName: .AVSampleBufferDisplayLayerReadyForDisplayDidChange,
        object: displayLayer, queue: .main) { [weak self] _ in
          guard let self else { return }
          if !self.displayLayer.isReadyForDisplay {
            self.steadyVideoGate.invalidate()
          }
          self.showReadyVideoFrame()
        })
    }
    statusObservation = displayLayer.observe(\.status, options: [.new]) { [weak self] _, change in
      guard change.newValue == .failed else { return }
      DispatchQueue.main.async { [weak self] in
        self?.recoverVideoDecoder(expectedGen: nil, onlyIfFailedOrNeedsFlush: true)
      }
    }
  }

  deinit {
    steadyVideoGate.invalidate()
    observers.forEach(NotificationCenter.default.removeObserver)
    statusObservation?.invalidate()
    statusObservation = nil
    token?.unsubscribe()
    videoWorker.shutdown()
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
    videoWorker.setCanRender(canRender)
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
    steadyVideoGate.invalidate()
    releaseAwaitingDisplay()
    token?.unsubscribe()
    token = nil
    subscriptionKey = nextKey
    subscriptionGen &+= 1
    let gen = subscriptionGen
    pictureFence = 0
    pictureWorker.updateState(gen: gen, fence: 0, hasLiveVideo: false, dropPending: true)
    let canRender = window != nil && !inBackground
    let shouldClearPicture = nextKey != nil && !(preserve && (showingVideo || showingStill))
    let flushMode: VideoDisplayWorker.FlushMode = shouldClearPicture ? .flushAndRemoveImage : .flush
    // Strictly serialize generation reset + flush/flushAndRemoveImage on `videoQueue` before
    // starting the next subscription so no old frame can enqueue after target switch.
    videoWorker.resetForNewGeneration(gen: gen, canRender: canRender, flushMode: flushMode)
    // Nothing on screen is from a subscription that has not decoded a frame yet.
    phase = MediaViewPhase.connecting.rawValue
    reason = nil
    stale = true

    if shouldClearPicture {
      config = nil
      clearPictureVisuals()
    }
    publishState()

    guard let nextKey else { return }

    // Callbacks run in order on the link queue. Capture only non-UIView workers on background
    // queues so `PhoneMediaSurfaceView` is never retained or deallocated off the main thread.
    var receivedPictureFence: UInt64 = 0
    let video = videoWorker
    let pictures = pictureWorker
    let steadyGate = steadyVideoGate
    let callbacks = MediaSubscriptionCallbacks(
      onAttached: { attachedToken in
        video.attachToken(gen: gen, token: attachedToken)
      },
      onState: { [weak self] state in
        if state.phase == .protected {
          steadyGate.invalidate()
          receivedPictureFence &+= 1
          let protectedFence = receivedPictureFence
          pictures.updateState(gen: gen, fence: protectedFence, hasLiveVideo: false, dropPending: true)
          video.applyProtectedFence(gen: gen, fence: protectedFence)
        }
        let fence = receivedPictureFence
        DispatchQueue.main.async { [weak self] in
          guard let self, self.subscriptionGen == gen else { return }
          self.phase = state.phase.rawValue
          self.reason = state.reason
          self.stale = state.stale
          if state.phase == .protected {
            self.pictureFence = fence
            self.clearPictureVisuals()
          }
          self.publishState()
        }
      },
      onConfig: { [weak self] cfg in
        video.handleConfig(gen: gen, config: cfg)
        DispatchQueue.main.async { [weak self] in
          guard let self, self.subscriptionGen == gen else { return }
          self.config = cfg
          // A poster takes the page's shape until a frame brings its own CONFIG.
          if !self.hasFrame { self.placeLayers() }
        }
      },
      onFrame: { header, payload in
        let fence = receivedPictureFence
        video.handleFrame(gen: gen, fence: fence, header: header, payload: payload)
      },
      onPoster: { header, payload in
        let fence = receivedPictureFence
        pictures.submit(
          .poster(gen: gen, fence: fence, header: header, payload: payload),
          isPoster: true
        )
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

  /// Main-thread visual clearing only; `AVSampleBufferDisplayLayer` media flushes run strictly on `videoQueue`.
  private func clearPictureVisuals() {
    steadyVideoGate.invalidate()
    releaseAwaitingDisplay()
    pictureWorker.updateState(gen: subscriptionGen, fence: pictureFence, hasLiveVideo: false, dropPending: true)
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
  }

  private func flushDisplayForHidden() {
    steadyVideoGate.invalidate()
    releaseAwaitingDisplay()
    videoWorker.flushForHidden()
  }

  private func handleBackground() {
    inBackground = true
    flushDisplayForHidden()
    syncSubscription()
  }

  private func handleForeground() {
    inBackground = false
    videoWorker.setCanRender(window != nil)
    syncSubscription()
  }

  /// Unified first-frame readiness for both browser and Mac window video: hold the still layer
  /// until `AVSampleBufferDisplayLayer.isReadyForDisplay` confirms pixels are ready to show.
  private func onVideoSampleEnqueued(
    gen: UInt64,
    fence: UInt64,
    gateRev: UInt64,
    header: MediaFrameHeader,
    frameConfig: MediaConfigBody?,
    frameToken: MediaSubscriptionToken?
  ) {
    guard subscriptionGen == gen, pictureFence == fence, window != nil, !inBackground else {
      frameToken?.released(header)
      return
    }
    releaseAwaitingDisplay()
    awaitingDisplay = (gen, fence, gateRev, header, frameConfig, frameToken)
    showReadyVideoFrame()
  }

  /// A frame enqueued but superseded/cleared before display: return its credit so other views go on.
  private func releaseAwaitingDisplay() {
    guard let pending = awaitingDisplay else { return }
    awaitingDisplay = nil
    pending.token?.released(pending.header)
  }

  private func showReadyVideoFrame() {
    guard let pending = awaitingDisplay, window != nil, !inBackground else { return }
    guard pending.gen == subscriptionGen, pending.fence == pictureFence else {
      awaitingDisplay = nil
      pending.token?.released(pending.header)
      return
    }
    if #available(iOS 17.4, *), !displayLayer.isReadyForDisplay { return }
    awaitingDisplay = nil
    showVideoFrame(
      pending.header,
      config: pending.config,
      token: pending.token,
      gateRev: pending.gateRev
    )
  }

  private func showVideoFrame(
    _ header: MediaFrameHeader,
    config: MediaConfigBody?,
    token frameToken: MediaSubscriptionToken?,
    gateRev: UInt64
  ) {
    frameToken?.decoded(header)
    pictureWorker.updateState(
      gen: subscriptionGen,
      fence: pictureFence,
      hasLiveVideo: true,
      dropPending: false,
      dropPostersOnly: true
    )
    let canArmGate: Bool
    if #available(iOS 17.4, *) {
      canArmGate = displayLayer.isReadyForDisplay
    } else {
      canArmGate = true
    }
    if hasFrame && showingVideo && !showingStill && posterSize == nil && displayedConfig == config {
      if canArmGate {
        steadyVideoGate.markLive(
          gen: subscriptionGen,
          fence: pictureFence,
          config: displayedConfig,
          expectedRev: gateRev
        )
      }
      return
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    stillLayer.contents = nil
    showFrame(config, video: true)
    CATransaction.commit()
    if canArmGate {
      steadyVideoGate.markLive(
        gen: subscriptionGen,
        fence: pictureFence,
        config: displayedConfig,
        expectedRev: gateRev
      )
    }
  }

  /// A decoded frame is on screen, in the video layer or (JPEG) the still layer.
  private func showFrame(_ frameConfig: MediaConfigBody?, video: Bool) {
    if !video {
      steadyVideoGate.invalidate()
    }
    hasFrame = true
    displayedConfig = frameConfig
    showingVideo = video
    showingStill = !video
    posterSize = nil
    placeLayers()
    publishState()
  }

  /// Generation-aware decoder recovery: checks status/flush state and flushes strictly on `videoQueue`.
  private func recoverVideoDecoder(expectedGen: UInt64?, onlyIfFailedOrNeedsFlush: Bool) {
    if let expectedGen, expectedGen != subscriptionGen { return }
    guard subscriptionKey != nil, active, !inBackground, window != nil else { return }
    steadyVideoGate.invalidate()
    videoWorker.recover(gen: subscriptionGen, onlyIfFailedOrNeedsFlush: onlyIfFailedOrNeedsFlush)
  }

  private func placeLayers() {
    let activeConfig = displayedConfig ?? config
    let browserPage: Bool
    if case .browser? = target { browserPage = mode == "control" } else { browserPage = false }
    let rasterW = Int(activeConfig?.captureWidth ?? posterSize.map { Double($0.width) } ?? Double(bounds.width))
    let rasterH = Int(activeConfig?.captureHeight ?? posterSize.map { Double($0.height) } ?? Double(bounds.height))
    let layout = PictureLayout(
      width: max(1, rasterW),
      height: max(1, rasterH),
      config: activeConfig,
      upscale: upscale,
      cornerRadius: cornerRadius,
      browserPage: browserPage
    )
    guard let rect = layout.rect(in: bounds.size) else {
      if !displayLayer.isHidden { displayLayer.isHidden = true }
      if !stillLayer.isHidden { stillLayer.isHidden = true }
      return
    }
    let rad = layout.radius(in: bounds.size)
    // Keep `displayLayer` framed even while hidden awaiting `isReadyForDisplay` for first frame.
    if displayLayer.frame != rect { displayLayer.frame = rect }
    if displayLayer.cornerRadius != rad { displayLayer.cornerRadius = rad }
    if showingVideo {
      if displayLayer.isHidden { displayLayer.isHidden = false }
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
      // Browser page layout and touch mapping use viewport/crop geometry rather than adaptive
      // raster pixels, so omit captureWidth/Height to avoid redundant JS-bridge events.
      if cfg.displayWindow == true || cfg.viewportWidth <= 0 || cfg.viewportHeight <= 0 {
        payload["captureWidth"] = cfg.captureWidth
        payload["captureHeight"] = cfg.captureHeight
      }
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
