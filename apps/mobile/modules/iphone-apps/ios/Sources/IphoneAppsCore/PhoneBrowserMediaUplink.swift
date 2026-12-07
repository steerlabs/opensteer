import Foundation

/// A WebSocket to the Host's `/internal/v1/media`, opened with a single-use ticket as Bearer.
public protocol PhoneBrowserMediaSocket: AnyObject {
  /// Opens the socket: `opened` once it is up, `received` per binary record, `closed` once it ends.
  func start(opened: @escaping () -> Void, received: @escaping (Data) -> Void, closed: @escaping () -> Void)
  func send(_ record: Data, completion: @escaping (Bool) -> Void)
  func close()
}

/// What the phone's media producers hear over the uplink, on any thread.
public protocol PhoneBrowserMediaUplinkListener: AnyObject {
  /// The uplink opened, or opened again: every producer sends OPEN, CONFIG and a keyframe again.
  func mediaUplinkOpened()
  /// One binary record from the Host: ACK, KEYREQ, RATE or CLOSE.
  func mediaUplinkReceived(_ record: Data)
}

/// The phone's media uplink to the Host, as the Runner's `MediaUplink`
/// (packages/runner-client/src/media-uplink.ts). A single-use ticket that arrives on the browser
/// module stream opens it; when it closes while that stream lasts it asks for a fresh ticket
/// after backoff, and again when none arrives.
public final class PhoneBrowserMediaUplink: @unchecked Sendable {
  public static let maxBufferedBytes = 8 * 1_024 * 1_024
  static let reconnectBaseMs = 250
  static let reconnectMaxMs = 2_000
  static let ticketWatchdogMs = 10_000

  private let lock = NSLock()
  private let open: (String) -> PhoneBrowserMediaSocket?
  private let requestTicket: () -> Bool
  private let schedule: (Int, @escaping () -> Void) -> () -> Void
  private var active = false
  private var socket: PhoneBrowserMediaSocket?
  private var connected = false
  private var sessionGeneration = 0
  private var generation = 0
  private var attempts = 0
  private var buffered = 0
  private var reconnect: (() -> Void)?
  private var watchdog: (() -> Void)?
  private weak var listenerReference: PhoneBrowserMediaUplinkListener?

  /// - Parameters:
  ///   - open: opens `/internal/v1/media` with the ticket as Bearer.
  ///   - requestTicket: sends `browser.media.uplink.request` on the module stream; false when it cannot.
  ///   - schedule: runs the work after the milliseconds given; returns its cancellation.
  public init(open: @escaping (String) -> PhoneBrowserMediaSocket?, requestTicket: @escaping () -> Bool,
    schedule: @escaping (Int, @escaping () -> Void) -> () -> Void) {
    self.open = open
    self.requestTicket = requestTicket
    self.schedule = schedule
  }

  public var listener: PhoneBrowserMediaUplinkListener? {
    get { lock.lock(); defer { lock.unlock() }; return listenerReference }
    set { lock.lock(); listenerReference = newValue; lock.unlock() }
  }

  public var isConnected: Bool { lock.lock(); defer { lock.unlock() }; return connected }

  /// The browser module stream is up: the tickets it brings open the uplink.
  public func activate(generation session: Int? = nil) {
    lock.lock()
    var previous: PhoneBrowserMediaSocket?
    if let session {
      guard session >= sessionGeneration else { lock.unlock(); return }
      if session > sessionGeneration {
        sessionGeneration = session
        generation += 1
        cancelTimers()
        previous = takeSocket()
      }
    }
    active = true
    attempts = 0
    lock.unlock()
    previous?.close()
  }

  /// The module stream ended: the uplink closes and asks for nothing until the next one.
  public func release(generation session: Int? = nil) {
    lock.lock()
    if let session {
      guard session >= sessionGeneration else { lock.unlock(); return }
      sessionGeneration = session
    }
    active = false
    generation += 1
    cancelTimers()
    let previous = takeSocket()
    lock.unlock()
    previous?.close()
  }

  /// Opens the uplink with a fresh single-use ticket, replacing any open one.
  public func connect(ticket: String, generation session: Int? = nil, opener: ((String) -> PhoneBrowserMediaSocket?)? = nil) {
    lock.lock()
    if let session {
      guard session == sessionGeneration else { lock.unlock(); return }
    }
    guard active else { lock.unlock(); return }
    generation += 1
    let current = generation
    cancelTimers()
    let previous = takeSocket()
    lock.unlock()
    previous?.close()
    // Outside `lock`: opening the socket may take the connection lock.
    // A generation-tagged ticket must use only its stream's captured opener (never re-read a replacement stream's).
    let next = session != nil ? opener?(ticket) : (opener ?? open)(ticket)
    lock.lock()
    guard active, current == generation, session == nil || session == sessionGeneration else {
      lock.unlock()
      next?.close()
      return
    }
    socket = next
    lock.unlock()
    guard let next else { lost(current); return }
    next.start(opened: { [weak self] in self?.opened(current) },
      received: { [weak self] record in self?.received(record, current) },
      closed: { [weak self] in self?.lost(current) })
  }

  /// Sends one record; false while closed. A Host that stops reading is let go.
  @discardableResult public func send(_ record: Data) -> Bool {
    lock.lock()
    guard let socket, connected else { lock.unlock(); return false }
    guard buffered + record.count <= Self.maxBufferedBytes else {
      let current = generation
      lock.unlock()
      socket.close()
      lost(current)
      return false
    }
    buffered += record.count
    let current = generation
    lock.unlock()
    socket.send(record) { [weak self] sent in
      guard let self else { return }
      self.lock.lock()
      if self.generation == current { self.buffered -= record.count }
      self.lock.unlock()
      if !sent { self.lost(current) }
    }
    return true
  }

  private func opened(_ current: Int) {
    lock.lock()
    guard current == generation, active, socket != nil else { lock.unlock(); return }
    connected = true
    attempts = 0
    let listener = listenerReference
    lock.unlock()
    listener?.mediaUplinkOpened()
  }

  private func received(_ record: Data, _ current: Int) {
    lock.lock()
    let listener = current == generation && connected ? listenerReference : nil
    lock.unlock()
    listener?.mediaUplinkReceived(record)
  }

  private func lost(_ current: Int) {
    lock.lock()
    guard current == generation else { lock.unlock(); return }
    generation += 1
    let previous = takeSocket()
    scheduleReconnect()
    lock.unlock()
    previous?.close()
  }

  /// Under `lock`.
  private func scheduleReconnect() {
    guard active, reconnect == nil else { return }
    let delay = min(Self.reconnectMaxMs, Self.reconnectBaseMs << min(attempts, 4))
    attempts += 1
    reconnect = schedule(delay) { [weak self] in self?.askForTicket() }
  }

  private func askForTicket() {
    lock.lock()
    reconnect = nil
    guard active, socket == nil else { lock.unlock(); return }
    watchdog?()
    // A request that brings no ticket is asked again.
    watchdog = schedule(Self.ticketWatchdogMs) { [weak self] in
      guard let self else { return }
      self.lock.lock()
      self.watchdog = nil
      if self.socket == nil { self.scheduleReconnect() }
      self.lock.unlock()
    }
    lock.unlock()
    // Outside the lock: the module stream takes its own while sending.
    guard !requestTicket() else { return }
    lock.lock()
    watchdog?()
    watchdog = nil
    scheduleReconnect()
    lock.unlock()
  }

  /// Under `lock`.
  private func cancelTimers() {
    reconnect?()
    reconnect = nil
    watchdog?()
    watchdog = nil
  }

  /// Under `lock`.
  private func takeSocket() -> PhoneBrowserMediaSocket? {
    let previous = socket
    socket = nil
    connected = false
    buffered = 0
    return previous
  }
}
