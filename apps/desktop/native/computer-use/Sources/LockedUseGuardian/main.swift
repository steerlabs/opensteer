import AppKit
import CoreGraphics
import Darwin
import Foundation
import LockedUseCore
import MacOSSigning
import Security

private let controlDescriptor: Int32 = 3
private let maximumControlBytes = 4_096
private let helperIdentifier = "com.opensteer.computer-use"

private struct Command: Decodable {
  let command: String
  let leaseID: String?
  let leaseDurationMs: Int?
  let parentPID: Int32?
  let console: LockedUseConsoleSession?
}

private struct Event: Encodable {
  let event: String
  var reason: String? = nil
  var console: LockedUseConsoleSession? = nil
}

@MainActor
private final class Guardian: NSObject, NSApplicationDelegate {
  private var readSource: DispatchSourceRead?
  private var physicalInputTimer: DispatchSourceTimer?
  private var physicalInputTap: CFMachPort?
  private var physicalInputTapSource: CFRunLoopSource?
  private var leaseTimer: DispatchSourceTimer?
  private var retryTimer: DispatchSourceTimer?
  private var buffer = Data()
  private var windows: [NSPanel] = []
  private var parentPID: pid_t = -1
  private var expectedConsole: LockedUseConsoleSession?
  private var started = false
  private var relocking = false
  private var sawUnlocked = false
  private var lockConfirmedAt: ContinuousClock.Instant?
  private var lockUIShownAt: ContinuousClock.Instant?
  private var lockUIObservers: [NSObjectProtocol] = []

  func applicationDidFinishLaunching(_ notification: Notification) {
    guard verifyControlPeer() else {
      exit(77)
    }
    NSApplication.shared.setActivationPolicy(.accessory)
    // The service verifies this process only after exec has completed. Until
    // this marker arrives, a socket audit token could still describe the
    // forked service image rather than the guardian image.
    send(Event(event: "booted"))
    startReading()
  }

  private func verifyControlPeer() -> Bool {
    var information = stat()
    var peerPID: pid_t = 0
    var peerPIDSize = socklen_t(MemoryLayout<pid_t>.size)
    guard fstat(controlDescriptor, &information) == 0,
      information.st_mode & S_IFMT == S_IFSOCK,
      getsockopt(controlDescriptor, SOL_LOCAL, LOCAL_PEERPID, &peerPID, &peerPIDSize) == 0,
      peerPID > 1,
      let requirement = MacCodeIdentity.requirement(
        teamId: MacCodeIdentity.ownTeamId(), identifiers: [helperIdentifier])
    else { return false }
    let valid = PeerVerifier(
      rule: .codeRequirement(requirement), subsystem: "com.opensteer.computer-use.guardian"
    ).verify(fileDescriptor: controlDescriptor)
    if valid { parentPID = peerPID }
    return valid
  }

  private func startReading() {
    let source = DispatchSource.makeReadSource(fileDescriptor: controlDescriptor, queue: .main)
    source.setEventHandler { [weak self] in self?.readAvailable() }
    source.setCancelHandler { Darwin.close(controlDescriptor) }
    readSource = source
    source.resume()
  }

  private func readAvailable() {
    var bytes = [UInt8](repeating: 0, count: 1_024)
    let count = Darwin.read(controlDescriptor, &bytes, bytes.count)
    if count <= 0 {
      readSource?.cancel()
      readSource = nil
      interruptControl(reason: "service-lost", report: false)
      return
    }
    buffer.append(bytes, count: count)
    guard buffer.count <= maximumControlBytes else {
      interruptControl(reason: "invalid-control-message", report: true)
      return
    }
    while let newline = buffer.firstIndex(of: 0x0A) {
      let line = buffer[..<newline]
      buffer.removeSubrange(...newline)
      guard let command = try? JSONDecoder().decode(Command.self, from: line) else {
        interruptControl(reason: "invalid-control-message", report: true)
        return
      }
      handle(command)
    }
  }

  private func handle(_ message: Command) {
    switch message.command {
    case "start":
      guard !started else {
        beginRelock(reason: "duplicate-start", report: true)
        return
      }
      guard let leaseID = message.leaseID, UUID(uuidString: leaseID) != nil,
        let duration = message.leaseDurationMs, (1...900_000).contains(duration),
        let parent = message.parentPID, parent == parentPID,
        let expected = message.console,
        case .locked(let observed) = SystemLock.snapshot(), observed == expected
      else {
        // No authorization can be triggered before `ready`, so a refused
        // start has no lease to recover. Exit instead of ever treating a
        // different locked login as proof for the requested console.
        send(Event(event: "relock-failed", reason: "invalid-start"))
        finish()
        return
      }
      expectedConsole = expected
      started = true
      observeLockUI()
      presentCover()
      startPhysicalInputMonitor()
      let timer = DispatchSource.makeTimerSource(queue: .main)
      timer.schedule(deadline: .now() + .milliseconds(duration), leeway: .milliseconds(100))
      timer.setEventHandler { [weak self] in
        self?.beginRelock(reason: "lease-expired", report: true)
      }
      leaseTimer = timer
      timer.resume()
      send(Event(event: "ready"))
    case "relock":
      guard started else {
        send(Event(event: "relock-failed", reason: "not-started"))
        finish()
        return
      }
      beginRelock(reason: "lease-ended", report: true)
    default:
      interruptControl(reason: "invalid-command", report: true)
    }
  }

  private func interruptControl(reason: String, report: Bool) {
    switch LockedUseGuardianControlPolicy.interruption(started: started) {
    case .exit:
      if report { send(Event(event: "relock-failed", reason: reason)) }
      finish()
    case .relock:
      beginRelock(reason: reason, report: report)
    }
  }

  private func presentCover() {
    rebuildWindows()
    NotificationCenter.default.addObserver(
      self, selector: #selector(screensChanged),
      name: NSApplication.didChangeScreenParametersNotification, object: nil)
  }

  @objc private func screensChanged() {
    rebuildWindows()
  }

  private func rebuildWindows() {
    for window in windows { window.close() }
    windows = NSScreen.screens.map { screen in
      let panel = NSPanel(
        contentRect: screen.frame,
        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false,
        screen: screen)
      panel.backgroundColor = .black
      panel.collectionBehavior = [
        .canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary,
      ]
      panel.hasShadow = false
      panel.hidesOnDeactivate = false
      panel.isMovable = false
      panel.isOpaque = true
      panel.level = NSWindow.Level(rawValue: Int(CGShieldingWindowLevel()))
      panel.title = "Opensteer Locked Use"
      let label = NSTextField(
        labelWithString: "Opensteer is using this Mac\nPress any key or click to take over")
      label.alignment = .center
      label.font = .systemFont(ofSize: 24, weight: .semibold)
      label.textColor = .white
      label.maximumNumberOfLines = 2
      label.translatesAutoresizingMaskIntoConstraints = false
      let content = NSView(frame: screen.frame)
      content.wantsLayer = true
      content.layer?.backgroundColor = NSColor.black.cgColor
      content.addSubview(label)
      NSLayoutConstraint.activate([
        label.centerXAnchor.constraint(equalTo: content.centerXAnchor),
        label.centerYAnchor.constraint(equalTo: content.centerYAnchor),
      ])
      panel.contentView = content
      panel.orderFrontRegardless()
      return panel
    }
  }

  private func observeLockUI() {
    let center = DistributedNotificationCenter.default()
    let names: [Notification.Name] = [
      Notification.Name("com.apple.screenLockUIIsShown"),
      Notification.Name("com.apple.sessionagent.screenLockUIIsShown"),
    ]
    lockUIObservers = names.map { name in
      center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated {
          guard let self, self.relocking, self.lockUIShownAt == nil else { return }
          self.lockUIShownAt = ContinuousClock.now
        }
      }
    }
  }

  private func startPhysicalInputMonitor() {
    // Combine two complementary physical-input signals:
    // 1. Cumulative hardware counters (`.hidSystemState`), which require no
    //    TCC grant, catch keys even during Secure Input, and are unaffected by
    //    the helper's `.privateState` / process-addressed events.
    // 2. A passive `.listenOnly` session event tap (when available) that gives
    //    sub-millisecond detection while ignoring events stamped with `parentPID`.
    let monitor = LockedUseInputMonitor()
    installPhysicalInputTap()
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(
      deadline: .now(), repeating: .milliseconds(50), leeway: .milliseconds(5))
    timer.setEventHandler { [weak self] in
      guard let self, !self.relocking else { return }
      if let expected = self.expectedConsole,
        case .unlocked(let observed) = SystemLock.snapshot(), observed == expected
      {
        self.sawUnlocked = true
      }
      switch monitor.sample() {
      case .healthy: break
      case .physicalInput: self.physicalInput()
      case .monitorUnavailable:
        self.send(Event(event: "input-monitor-lost"))
        self.beginRelock(reason: "input-monitor-lost", report: true)
      }
    }
    physicalInputTimer = timer
    timer.resume()
  }

  private func installPhysicalInputTap() {
    let types: [CGEventType] = [
      .keyDown, .keyUp, .flagsChanged, .mouseMoved, .scrollWheel,
      .leftMouseDown, .leftMouseUp, .leftMouseDragged,
      .rightMouseDown, .rightMouseUp, .rightMouseDragged,
      .otherMouseDown, .otherMouseUp, .otherMouseDragged,
      .tabletPointer, .tabletProximity,
    ]
    let mask = types.reduce(CGEventMask(0)) { partial, type in
      partial | (CGEventMask(1) << type.rawValue)
    }
    let selfPointer = Unmanaged.passUnretained(self).toOpaque()
    guard
      let tap = CGEvent.tapCreate(
        tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly,
        eventsOfInterest: mask,
        callback: { _, type, event, userInfo in
          guard let userInfo else { return Unmanaged.passUnretained(event) }
          let guardian = Unmanaged<Guardian>.fromOpaque(userInfo).takeUnretainedValue()
          MainActor.assumeIsolated {
            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
              if let tap = guardian.physicalInputTap {
                CGEvent.tapEnable(tap: tap, enable: true)
              }
              return
            }
            let sourcePID = pid_t(event.getIntegerValueField(.eventSourceUnixProcessID))
            if sourcePID == guardian.parentPID || sourcePID == getpid() {
              return
            }
            guardian.physicalInput()
          }
          return Unmanaged.passUnretained(event)
        },
        userInfo: selfPointer)
    else { return }
    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    physicalInputTap = tap
    physicalInputTapSource = source
  }

  private func stopPhysicalInputMonitor() {
    physicalInputTimer?.cancel()
    physicalInputTimer = nil
    if let tap = physicalInputTap {
      CGEvent.tapEnable(tap: tap, enable: false)
      CFMachPortInvalidate(tap)
      physicalInputTap = nil
    }
    if let source = physicalInputTapSource {
      CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
      physicalInputTapSource = nil
    }
  }

  private func physicalInput() {
    guard !relocking else { return }
    send(Event(event: "physical-input"))
    beginRelock(reason: "physical-input", report: true)
  }

  private func beginRelock(reason: String, report: Bool) {
    guard !relocking else { return }
    relocking = true
    leaseTimer?.cancel()
    leaseTimer = nil
    stopPhysicalInputMonitor()
    if let expectedConsole,
      case .unlocked(let observed) = SystemLock.snapshot(), observed == expectedConsole
    {
      sawUnlocked = true
    }
    SystemLock.request()
    waitForLock(reason: reason, report: report, attempts: 0)
  }

  private func waitForLock(reason: String, report: Bool, attempts: Int) {
    if let expectedConsole,
      case .locked(let observed) = SystemLock.snapshot(), observed == expectedConsole
    {
      if !sawUnlocked || lockUISettled() {
        if report { send(Event(event: "relocked", reason: reason, console: observed)) }
        finish()
        return
      }
      if lockConfirmedAt == nil { lockConfirmedAt = ContinuousClock.now }
      let timer = DispatchSource.makeTimerSource(queue: .main)
      timer.schedule(deadline: .now() + .milliseconds(50))
      timer.setEventHandler { [weak self] in
        self?.retryTimer?.cancel()
        self?.retryTimer = nil
        self?.waitForLock(reason: reason, report: report, attempts: attempts)
      }
      retryTimer = timer
      timer.resume()
      return
    }
    lockConfirmedAt = nil
    lockUIShownAt = nil
    if attempts == 50, report { send(Event(event: "relock-failed", reason: reason)) }
    if attempts >= 50 {
      // Keep every cover up and request another lock on every slow retry.
      // Releasing an unlocked display is never an error-recovery path.
      SystemLock.request()
    }
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + (attempts < 50 ? .milliseconds(100) : .seconds(1)))
    timer.setEventHandler { [weak self] in
      self?.retryTimer?.cancel()
      self?.retryTimer = nil
      self?.waitForLock(reason: reason, report: report, attempts: attempts + 1)
    }
    retryTimer = timer
    timer.resume()
  }

  private func lockUISettled() -> Bool {
    let now = ContinuousClock.now
    if let shown = lockUIShownAt, now >= shown.advanced(by: .milliseconds(150)) {
      return true
    }
    if let confirmed = lockConfirmedAt, now >= confirmed.advanced(by: .seconds(1)) {
      return true
    }
    return false
  }

  private func send(_ event: Event) {
    guard var data = try? JSONEncoder().encode(event), data.count < maximumControlBytes else {
      return
    }
    data.append(0x0A)
    data.withUnsafeBytes { bytes in
      guard let base = bytes.baseAddress else { return }
      _ = Darwin.send(controlDescriptor, base, bytes.count, MSG_NOSIGNAL)
    }
  }

  private func finish() {
    retryTimer?.cancel()
    readSource?.cancel()
    stopPhysicalInputMonitor()
    let center = DistributedNotificationCenter.default()
    for observer in lockUIObservers { center.removeObserver(observer) }
    lockUIObservers.removeAll()
    for window in windows { window.close() }
    windows.removeAll()
    NSApplication.shared.terminate(nil)
  }
}

private enum SystemLock {
  enum State: Equatable {
    case locked(LockedUseConsoleSession)
    case unlocked(LockedUseConsoleSession)
    case unavailable
  }

  typealias ImmediateLock = @convention(c) () -> Void

  static func request() {
    let path = "/System/Library/PrivateFrameworks/login.framework/Versions/A/login"
    if let handle = dlopen(path, RTLD_LAZY | RTLD_LOCAL),
      let symbol = dlsym(handle, "SACLockScreenImmediate")
    {
      unsafeBitCast(symbol, to: ImmediateLock.self)()
      return
    }
    // The input monitor stops before relocking. Keep covers up until confirmed.
    guard let source = CGEventSource(stateID: .privateState),
      let cmdDown = CGEvent(keyboardEventSource: source, virtualKey: 0x37, keyDown: true),
      let ctrlDown = CGEvent(keyboardEventSource: source, virtualKey: 0x3B, keyDown: true),
      let qDown = CGEvent(keyboardEventSource: source, virtualKey: 0x0C, keyDown: true),
      let qUp = CGEvent(keyboardEventSource: source, virtualKey: 0x0C, keyDown: false),
      let ctrlUp = CGEvent(keyboardEventSource: source, virtualKey: 0x3B, keyDown: false),
      let cmdUp = CGEvent(keyboardEventSource: source, virtualKey: 0x37, keyDown: false)
    else { return }
    cmdDown.flags = [.maskCommand]
    ctrlDown.flags = [.maskCommand, .maskControl]
    qDown.flags = [.maskCommand, .maskControl]
    qUp.flags = [.maskCommand, .maskControl]
    ctrlUp.flags = [.maskCommand]
    cmdUp.flags = []
    for event in [cmdDown, ctrlDown, qDown, qUp, ctrlUp, cmdUp] {
      event.post(tap: .cgSessionEventTap)
    }
  }

  static func snapshot() -> State {
    var securitySession: SecuritySessionId = noSecuritySession
    var attributes: SessionAttributeBits = []
    guard SessionGetInfo(callerSecuritySession, &securitySession, &attributes) == errSessionSuccess,
      securitySession != noSecuritySession,
      attributes.contains(.sessionHasGraphicAccess),
      !attributes.contains(.sessionIsRemote),
      let values = CGSessionCopyCurrentDictionary() as? [String: Any],
      let user = values[kCGSessionUserIDKey as String] as? NSNumber,
      user.uint32Value == UInt32(getuid()),
      values[kCGSessionOnConsoleKey as String] as? Bool == true,
      values[kCGSessionLoginDoneKey as String] as? Bool == true
    else { return .unavailable }
    let locked: Bool
    if let raw = values["CGSSessionScreenIsLocked"] {
      guard let boolean = raw as? NSNumber, CFGetTypeID(boolean) == CFBooleanGetTypeID() else {
        return .unavailable
      }
      locked = CFBooleanGetValue(boolean as CFBoolean)
    } else {
      locked = false
    }
    let session = LockedUseConsoleSession(
      userID: user.uint32Value, loginID: UInt32(securitySession))
    return locked ? .locked(session) : .unlocked(session)
  }
}

private let application = NSApplication.shared
private let delegate = Guardian()
application.delegate = delegate
application.run()
