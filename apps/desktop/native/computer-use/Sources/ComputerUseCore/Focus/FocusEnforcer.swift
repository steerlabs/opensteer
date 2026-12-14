// Maintains the target app's synthetic activation state during guarded input.
// The transaction and timing below are Opensteer's current implementation;
// they are not a public macOS API contract.
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

protocol FocusGuard: AnyObject, Sendable {
  var pid: pid_t { get }
  func stop()
  @WorkActor func act<Result>(
    cancellation: SessionCancellation, deliveryProgress: Locked<Bool>,
    _ body: () async throws -> Result
  ) async throws -> Result
  @WorkActor func guarded<Result>(
    window: AXUIElement?, prepare: Bool, keys: Bool, afterInputWatch: TimeInterval,
    finalCheck: @escaping @Sendable () throws -> Void,
    deliveryCheck: @escaping @Sendable () throws -> Void,
    check: () throws -> Void, prepared: (Bool) -> Void,
    deliver: (@escaping @Sendable () throws -> Void) async throws -> Result
  ) async throws -> Result
}

/// One app the agent types into, believing it is the active app with the
/// observed window key, while the person's app stays in front.
///
/// The app's belief is kept apart from the truth: `believesActive` and
/// `believesFocus` follow the activation notices the app itself receives,
/// `isActive` follows the real front app. While the app believes it is active
/// but is not, a click the person makes into it would not activate it — the app
/// thinks it already is — so such a click is turned into a real activation.
final class FocusEnforcer: FocusGuard, @unchecked Sendable {
  let pid: pid_t

  /// The app's belief, the truth, and what follows from both — one lock, so a
  /// belief change and the click tap it calls for are one step.
  private struct State {
    var active: Bool
    var focus: Bool
    var isActive: Bool
    var stopped = false
    var clickTap: EventTap?
    var act: ActKeeper?
  }

  private struct PersonDelivery {
    let inGroup: @Sendable (CGWindowID) -> Bool
    var lost = false
    var keyMoved = false
  }

  private let state: Locked<State>
  private let suppression = Locked<(@Sendable (UInt32, Int64) -> Bool)?>(nil)
  private let foregroundKeys = PersonKeyOrder.ForegroundWatch()
  private let personRound = Locked<Round?>(nil)
  private let personDelivery = Locked<PersonDelivery?>(nil)
  private var activationTap: EventTap?
  private var registration: FocusStealPreventer.Registration?
  private var observers: [any NSObjectProtocol] = []

  static let activationTypes = [
    FocusEvents.appKitDefined, FocusEvents.appActivated, FocusEvents.appDeactivated,
  ]
  static let afterInputWatch: TimeInterval = 0.25
  static let settleDuration: TimeInterval = 2

  static func ownerRestorationBudget(started: TimeInterval,
    now: @escaping @Sendable () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
  ) -> OwnerInputAXBudget {
    OwnerInputAXBudget(deadline: started + settleDuration, limit: 0.1, now: now, check: {})
  }

  static func restorationAcknowledged(
    restored: Bool, originalActivated: Bool, targetDeactivated: Bool, afterAgentInput: Bool
  ) -> Bool {
    // After agent input the window server's verified foreground and window order are enough.
    !restored || afterAgentInput || originalActivated && targetDeactivated
  }

  /// Nil when macOS refuses the taps that guard the person's focus; no input
  /// is then sent.
  init?(pid: pid_t) {
    self.pid = pid
    let active = NSRunningApplication(processIdentifier: pid)?.isActive ?? false
    state = Locked(
      State(active: active, focus: PrivateAPI.focusPID(front: false) == pid, isActive: active))
    guard
      let tap = EventTap(
        .process(pid), place: .tailAppendEventTap, options: .defaultTap,
        types: Self.activationTypes,
        handler: { [weak self] type, event in
          guard let self else { return event }
          return self.noteActivation(type, event)
        }),
      let registration = FocusStealPreventer.register(
        pid, lost: { [weak self] in self?.update { $0.focus = false } },
        gained: { [weak self] in self?.update { $0.focus = true } })
    else { return nil }
    activationTap = tap
    self.registration = registration
    let center = NSWorkspace.shared.notificationCenter
    for name in [
      NSWorkspace.didActivateApplicationNotification,
      NSWorkspace.didDeactivateApplicationNotification,
      NSWorkspace.didTerminateApplicationNotification,
    ] {
      observers.append(
        center.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
          guard let self,
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
          else { return }
          if name == NSWorkspace.didTerminateApplicationNotification {
            self.foregroundKeys.forget(app.processIdentifier)
            return
          }
          let active = name == NSWorkspace.didActivateApplicationNotification
          if active { _ = self.state.current.act?.observeFront() }
          if app.processIdentifier == self.pid { self.update { $0.isActive = active } }
        })
    }
  }

  deinit { stop() }

  /// The app no longer pretends: one left believing it is active would not
  /// come forward when the person clicks it. An activation still on its way
  /// takes itself back (`enforce`).
  func stop() {
    let (wasStopped, believedActive, clickTap) = state.withLock {
      current -> (Bool, Bool, EventTap?) in
      defer {
        current.stopped = true
        if current.act == nil { current.clickTap = nil }
      }
      return (current.stopped, current.active, current.act == nil ? current.clickTap : nil)
    }
    guard !wasStopped else { return }
    foregroundKeys.stop()
    clickTap?.stop()
    for observer in observers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    observers = []
    activationTap?.stop()
    registration?.stop()
    if believedActive { Self.undoActivation(of: pid) }
  }

  /// Unless the app really is active now, it hears it no longer is.
  private static func undoActivation(of pid: pid_t) {
    let send: @MainActor @Sendable () -> Void = {
      guard NSRunningApplication(processIdentifier: pid)?.isActive != true else { return }
      FocusEvents.sendDeactivated(to: pid)
    }
    if Thread.isMainThread {
      MainActor.assumeIsolated { send() }
    } else {
      DispatchQueue.main.async { send() }
    }
  }

  // MARK: - Guarded input

  @WorkActor
  func act<Result>(
    cancellation: SessionCancellation, deliveryProgress: Locked<Bool>,
    _ body: () async throws -> Result
  ) async throws -> Result {
    try cancellation.check()
    let act = ActKeeper(
      target: pid, front: { PrivateAPI.focusPID(front: true) },
      cancellation: cancellation, deliveryProgress: deliveryProgress)
    update { if !$0.stopped { $0.act = act } }
    defer { update { $0.act = nil } }
    try cancellation.check()
    guard state.current.clickTap != nil else { throw Self.unguarded }
    await withCheckedContinuation { ready in
      EventTapThread.shared.perform { ready.resume() }
    }
    try cancellation.check()
    return try await act.run(putBack: { act in
      await OwnerFocusGate.shared.acquire()
      defer { OwnerFocusGate.shared.release() }
      return await self.putBack(act)
    }, body)
  }

  private func putBack(_ act: ActKeeper, isolation: isolated (any Actor)? = #isolation) async -> Bool {
    guard let original = act.originalToRestore() else { return true }
    guard let app = NSRunningApplication(processIdentifier: original), foregroundKeys.keep(original),
      let round = try? Round(target: pid, original: app, act: act)
    else { return false }
    suppression.withLock { $0 = round.suppress }
    defer {
      suppression.withLock { $0 = nil }
      round.end()
    }
    return await putBack(round)
  }

  /// Input to the app after preparation restores the person's front app
  /// and keyboard ownership, before delivery.
  ///
  /// When `prepare` asks and the app does not already believe its window has
  /// the keyboard, it is first told it is active with `window` key. While that
  /// settles, and only then, screen updates are held, a key on its way to the
  /// app that the helper did not send goes to the person's app instead, and
  /// the notices that would tell either app of the round trip are dropped: an
  /// app that comes forward is sent back before it is drawn in front, and
  /// keeps believing it is active. `prepared` hears, before any input, whether
  /// it came forward only while the screen was held, so the person never saw it.
  ///
  /// While the person has another app in front (any app, Opensteer included),
  /// the act keeps that app's round from preparation to after the input: a key
  /// the person types that would reach the app goes to their app, and an app
  /// the input brings forward is sent back (`agentGuard`). Nothing the person
  /// does stops or fails the input once it has started; a person who clicks
  /// into the app chooses it, and it stays.
  ///
  /// Keys and menu commands go to the app's key window, whichever window
  /// their events name: with `keys`, an app that believes it is active with
  /// another window key has the keyboard moved to `window`, and the input is
  /// refused unless it then is there. The key window of an app the person is
  /// using is never moved.
  ///
  /// `check` runs while the app is prepared, before anything is posted, and
  /// `finalCheck` immediately before the activation notices; a failure there
  /// puts the person's app back and nothing is sent. `deliver` is given
  /// `proceed` to run between parts of the input: it stops only for a session
  /// that ended and what `deliveryCheck` refuses.
  @WorkActor
  func guarded<Result>(
    window: AXUIElement?, prepare: Bool, keys: Bool,
    afterInputWatch: TimeInterval = FocusEnforcer.afterInputWatch,
    finalCheck: @escaping @Sendable () throws -> Void = {},
    deliveryCheck: @escaping @Sendable () throws -> Void = {},
    check: () throws -> Void,
    prepared: (_ unseen: Bool) -> Void = { _ in },
    deliver: (_ proceed: @escaping @Sendable () throws -> Void) async throws -> Result
  ) async throws -> Result {
    await OwnerFocusGate.shared.acquire()
    defer { OwnerFocusGate.shared.release() }
    let target = keys && prepare ? window.flatMap(KeyWindow.windowID) : nil
    // An app that believes it is active keeps its key window until told
    // otherwise; one that does not is activated with `window` key.
    let keyWindow =
      target != nil && state.current.active ? keyWindowID(timeout: axMessagingTimeout) : nil
    let switching = target != nil && state.current.active && keyWindow != target
    let preparing = prepare && (!state.current.focus || switching)
    let act = state.current.act
    let front: pid_t?
    if let act {
      front = try await act.recover { await self.putBack($0) }
    } else {
      front = PrivateAPI.focusPID(front: true)
    }
    if switching, front == pid { throw Self.personsWindow }
    func ready() throws { try gate(check, switching: switching) }
    let plan = Self.agentGuard(front: front, target: pid, preparing: preparing)
    guard let person = plan.original else {
      if preparing {
        try await enforce(
          window, switching: switching, resigning: keyWindow, finalCheck: finalCheck, gate: ready)
        await waitUntilBelievedFrontmost(timeout: 0.25)
        if switching, let target { try await requireKey(target, gate: ready) }
      }
      try ready()
      prepared(false)
      return try await deliver {
        try deliveryCheck()
        try self.proceed()
      }
    }
    guard let original = NSRunningApplication(processIdentifier: person) else {
      throw Self.unguarded
    }
    if act != nil, !foregroundKeys.keep(person) { throw Self.unguarded }
    // One round for the whole act: the person's keys meant for the app go to their own app,
    // and the app is sent back if the input brings it forward. A person who clicks into the
    // app chooses it (`relinquish`): it then stays, and their keys reach it.
    let round = try Round(target: pid, original: original, act: act)
    suppression.withLock { $0 = round.suppress }
    defer {
      suppression.withLock { $0 = nil }
      round.end()
    }
    var unseen = false
    if plan.holdsScreen {
      unseen = try await safelyEnforce(
        window, switching: switching, resigning: keyWindow, target: target, round: round,
        finalCheck: finalCheck, check: check, gate: ready)
    } else {
      try ready()
    }
    prepared(unseen)
    round.begin()
    let result: Result
    do {
      result = try await deliver {
        try deliveryCheck()
        try self.proceed()
      }
    } catch {
      if plan.watchesAfterInput { _ = await putBack(round, watch: afterInputWatch) }
      throw error
    }
    if plan.watchesAfterInput {
      let restored = await putBack(round, watch: afterInputWatch)
      try act?.checkRecovery(restored)
      if !restored { throw Self.leftInFront }
    }
    return result
  }

  /// Restore the person's app even when delivery throws.
  private func putBack(
    _ round: Round, watch: TimeInterval = FocusEnforcer.afterInputWatch,
    isolation: isolated (any Actor)? = #isolation
  ) async -> Bool {
    do {
      _ = try await round.settle(check: {}, enforcement: nil, afterInput: true, watch: watch)
      return true
    } catch let error as HelperError
      where error == Self.personSwitched || round.act?.cancellation.reason?.error == error
    {
      return true
    } catch {
      Log.focus.notice(
        "After the input, app \(self.pid, privacy: .public) was not settled behind the person's app.")
      return false
    }
  }

  /// How one agent act guards the person's front app.
  struct AgentGuard: Equatable {
    /// The app kept in front, and given the person's keys meant for the target, for the act:
    /// whichever app the person has in front. None when the target itself is in front.
    let original: pid_t?
    /// Screen updates are held while the target is prepared.
    let holdsScreen: Bool
    /// After the input, the target coming forward is watched for and the person's app is put back.
    let watchesAfterInput: Bool
  }

  /// Every act while the person has another app in front is guarded from preparation to after
  /// its input: an app already prepared (it believes it is active) is guarded too, and an app
  /// that comes forward on the input is sent back, whichever app the person had in front.
  static func agentGuard(front: pid_t?, target: pid_t, preparing: Bool) -> AgentGuard {
    let original = front == target ? nil : front
    return AgentGuard(
      original: original, holdsScreen: preparing && original != nil,
      watchesAfterInput: original != nil)
  }

  enum PersonDeliveryTransition: Equatable { case keep, keyMoved, lost }

  static func personNeedsWindowSwitch(
    target: CGWindowID?, active: Bool, keyWindow: CGWindowID?,
    inGroup: (CGWindowID) -> Bool
  ) -> Bool {
    guard target != nil, active else { return false }
    guard let keyWindow else { return true }
    return !inGroup(keyWindow)
  }

  static func personDeliveryTransition(
    kind: UInt32, subtype: Int64, window: CGWindowID,
    inGroup: (CGWindowID) -> Bool
  ) -> PersonDeliveryTransition {
    if FocusEvents.isDeactivation(kind, subtype) { return .lost }
    if FocusEvents.isActivation(kind, subtype), window != 0, !inGroup(window) { return .lost }
    if kind == FocusEvents.appKitDefined, subtype == FocusEvents.resignedKey,
      window == 0 || inGroup(window)
    {
      return .keyMoved
    }
    return .keep
  }

  /// Resolves a pending `resignedKey` notice recorded by the activation tap with
  /// one bounded `AXFocusedWindow` read off the main thread.
  func verifyPersonDeliveryFocus(axBudget: OwnerInputAXBudget? = nil) throws {
    guard let delivery = personDelivery.current else { return }
    if delivery.lost { throw Self.personTookOver }
    guard delivery.keyMoved else { return }
    let focused = OwnerInputAXBudget.$current.withValue(axBudget) {
      keyWindowID(timeout: axMessagingTimeout)
    }
    let lost = personDelivery.withLock { current -> Bool in
      guard let activeDelivery = current else { return false }
      if activeDelivery.lost { return true }
      guard let focused else { return !state.current.active }
      if activeDelivery.inGroup(focused) {
        current?.keyMoved = false
        return false
      }
      current?.lost = true
      return true
    }
    if lost { throw Self.personTookOver }
  }

  /// Remote person input protects each bounded burst through its delivery and
  /// watches for an input-caused activation afterwards, as agent input above
  /// does. The shared gate keeps either lane's preparation from overlapping the
  /// other lane's burst.
  func guardedPerson<Result>(
    isolation: isolated (any Actor)? = #isolation,
    window: AXUIElement?, prepare: Bool, keys: Bool,
    inGroup: (@Sendable (CGWindowID) -> Bool)? = nil,
    axBudget: OwnerInputAXBudget? = nil,
    finalCheck: @escaping @Sendable () throws -> Void = {},
    check: () throws -> Void,
    hasPendingInput: () -> Bool = { false },
    canWakeForInput: () -> Bool = { false },
    waitForInput: ((UInt64) async -> Void)? = nil,
    releaseIfStopped: () async -> Void = {},
    deliver: (_ proceed: @escaping @Sendable () throws -> Void) async throws -> Result
  ) async throws -> (result: Result, unseen: Bool) {
    await OwnerFocusGate.shared.acquire()
    defer { OwnerFocusGate.shared.release() }
    try check(); try finalCheck()
    let prepareCheck: @Sendable () throws -> Void = {
      try finalCheck()
      if let axBudget, axBudget.timeout() == nil { throw MacOwnerInput.Refusal("unavailable") }
    }
    let target = OwnerInputAXBudget.$current.withValue(axBudget) {
      keys && prepare ? window.flatMap(KeyWindow.windowID) : nil
    }
    let accepts: @Sendable (CGWindowID) -> Bool = { id in
      if let inGroup { return inGroup(id) }
      return target.map { id == $0 } ?? false
    }
    // An app that believes it is active keeps its key window until told
    // otherwise; one that does not is activated with `window` key.
    let keyWindow = OwnerInputAXBudget.$current.withValue(axBudget) {
      target != nil && state.current.active ? keyWindowID(timeout: axMessagingTimeout) : nil
    }
    try prepareCheck()
    let switching = Self.personNeedsWindowSwitch(
      target: target, active: state.current.active, keyWindow: keyWindow, inGroup: accepts)
    let preparing = prepare && (!state.current.focus || switching)
    defer { personDelivery.withLock { $0 = nil } }
    func deliverGuarded(_ round: Round?) async throws -> Result {
      if target != nil {
        personDelivery.withLock { if $0 == nil { $0 = PersonDelivery(inGroup: accepts) } }
      }
      return try await deliver {
        try self.proceed()
        if round?.relinquished == true || self.personDelivery.current?.lost == true {
          throw Self.personTookOver
        }
        try finalCheck()
      }
    }
    let front = PrivateAPI.focusPID(front: true)
    guard let front, front != pid, let original = NSRunningApplication(processIdentifier: front)
    else {
      if switching, front == pid { throw Self.personsWindow }
      func ready() throws { try gate(check, switching: switching) }
      if preparing {
        try await OwnerInputAXBudget.$current.withValue(axBudget) {
          try await enforce(
            window, switching: switching, resigning: keyWindow, finalCheck: prepareCheck, gate: ready)
          await waitUntilBelievedFrontmost(timeout: 0.25)
          if switching, target != nil { try await requireKey(accepts: accepts, gate: ready) }
        }
      }
      try ready()
      return (try await deliverGuarded(nil), false)
    }
    let round = try OwnerInputAXBudget.$current.withValue(axBudget) {
      try Round(target: pid, original: original)
    }
    suppression.withLock { $0 = round.suppress }
    self.personRound.withLock { $0 = round }
    defer {
      self.personRound.withLock { $0 = nil }
      suppression.withLock { $0 = nil }
      round.end()
    }
    // Screen updates are held only while the app is prepared.
    var release: () -> Void = {}
    if preparing {
      guard let held = PrivateAPI.holdScreenUpdates() else { throw Self.unguarded }
      release = held
    }
    defer { release() }
    func ready() throws {
      if round.relinquished { throw Self.personSwitched }
      try gate(check, switching: switching)
    }
    var unseen = false
    do {
      if preparing {
        var enforcement: (any Error)?
        do {
          try await OwnerInputAXBudget.$current.withValue(axBudget) {
            try await enforce(
              window, switching: switching, resigning: keyWindow, round: round,
              finalCheck: prepareCheck, gate: ready)
          }
        } catch {
          enforcement = error
        }
        unseen = try await round.settle(check: check, enforcement: enforcement, afterInput: false,
          ownerBudget: axBudget, releaseIfStopped: releaseIfStopped)
        if let enforcement { throw enforcement }
        if switching, target != nil {
          try await OwnerInputAXBudget.$current.withValue(axBudget) {
            try await requireKey(accepts: accepts, gate: ready)
          }
        }
      }
      try ready()
    } catch {
      await releaseIfStopped()
      // Settling that failed has already tried; anything else stopped first.
      let tried = [Self.unsettled, Self.notRestored].contains { $0 == error as? HelperError }
      if preparing, !tried {
        _ = try await round.settle(check: {}, enforcement: error, afterInput: false,
          ownerBudget: axBudget, releaseIfStopped: releaseIfStopped)
      }
      throw error
    }
    release()
    release = {}
    round.begin()
    var result: Result
    do {
      result = try await deliverGuarded(round)
    } catch {
      _ = try? await round.settle(check: {}, enforcement: nil, afterInput: true,
        ownerBudget: axBudget, releaseIfStopped: releaseIfStopped)
      throw error
    }
    // Input is out: nothing stops the person's app being put back, and an app
    // left in front is reported, never passed off as delivered quietly.
    do {
      if try await round.settle(check: {}, enforcement: nil, afterInput: true,
        ownerBudget: axBudget, releaseIfStopped: releaseIfStopped, waitForInput: waitForInput,
        canWakeOnInput: {
          // Only wake on mailbox arrivals when the burst is eligible for more input AND
          // the mailbox is currently empty; expired bursts or queued unconsumable input sleep normally.
          self.personDelivery.current?.lost != true
            && !OwnerFocusGate.shared.hasWaiters
            && canWakeForInput()
        },
        additionalInput: {
        guard self.personDelivery.current?.lost != true,
          !OwnerFocusGate.shared.hasWaiters, hasPendingInput() else { return false }
        result = try await deliverGuarded(round)
        return true
      }) {
        unseen = false
      }
    } catch let error as HelperError where error == Self.personSwitched {
      unseen = false
    } catch {
      throw Self.leftInFront
    }
    return (result, unseen)
  }

  /// Preparing the app while the person's app is in front, inside the act's
  /// round: the screen hold lasts until the app is prepared and the person's
  /// app is back, and ends before any input.
  private func safelyEnforce(
    _ window: AXUIElement?, switching: Bool, resigning: CGWindowID?, target: CGWindowID?,
    round: Round, isolation: isolated (any Actor)? = #isolation,
    finalCheck: @escaping @Sendable () throws -> Void,
    check: () throws -> Void, gate: () throws -> Void
  ) async throws -> Bool {
    guard let release = PrivateAPI.holdScreenUpdates() else { throw Self.unguarded }
    defer { release() }
    do {
      var enforcement: (any Error)?
      do {
        try await enforce(
          window, switching: switching, resigning: resigning, finalCheck: finalCheck, gate: gate)
      } catch {
        enforcement = error
      }
      let unseen = try await round.settle(check: check, enforcement: enforcement)
      if let enforcement { throw enforcement }
      if switching, let target { try await requireKey(target, gate: gate) }
      try gate()
      return unseen
    } catch {
      // Settling that failed has already tried; anything else stopped first.
      let tried = [Self.unsettled, Self.notRestored].contains { $0 == error as? HelperError }
      if !tried { _ = try? await round.settle(check: {}, enforcement: error) }
      throw error
    }
  }

  /// Before anything is posted: the check, and `mayPost`.
  private func gate(_ check: () throws -> Void, switching: Bool) throws {
    try check()
    try mayPost(switching: switching)
  }

  /// The session is open and, for a window switch, the person has not
  /// brought the app forward. Safe on any thread, so it also has the last
  /// word on the main thread, right before events are posted.
  private func mayPost(switching: Bool) throws {
    guard !state.current.stopped else { throw Self.ended }
    if switching, PrivateAPI.focusPID(front: true) == pid { throw Self.personsWindow }
  }

  /// Between parts of an input already under way.
  private func proceed() throws {
    guard !state.current.stopped else { throw Self.endedPartWay }
  }

  /// What the app is told: nothing when it already believes its window has
  /// the keyboard, that the keyboard is back when it believes it is active,
  /// else that it was activated with `window` key. A window is named only
  /// with the point a click activates it at. `switching` moves the keyboard
  /// to `window` from `resigning`, the app's key window, which needs it named.
  /// `gate` runs once everything is read, just before anything is posted.
  private func enforce(
    _ window: AXUIElement?, switching: Bool, resigning: CGWindowID?, round: Round? = nil,
    isolation: isolated (any Actor)? = #isolation,
    finalCheck: @Sendable () throws -> Void, gate: () throws -> Void
  ) async throws {
    let current = state.current
    guard !current.stopped else { throw Self.ended }
    let lastWord: @Sendable () throws -> Void = { [self] in
      try finalCheck()
      if round?.relinquished == true { throw Self.personSwitched }
      try mayPost(switching: switching)
    }
    if !switching {
      if current.focus { return }
      if current.active {
        try gate()
        guard try await FocusEvents.sendKeyFocusReturned(to: pid, gate: lastWord) else {
          throw Self.unbuilt
        }
        update { $0.focus = true }
        return
      }
    }
    let named = window.flatMap { window -> (CGWindowID, CGRect?, CGPoint)? in
      guard let id = KeyWindow.windowID(of: window), let point = Self.activationPoint(of: window)
      else { return nil }
      return (id, AXValueReader.copyFrame(window), point)
    }
    if switching, named == nil { throw WindowKey.unconfirmed }
    try gate()
    guard
      try await FocusEvents.sendActivated(
        to: pid, resigning: switching ? resigning : nil, window: named?.0 ?? 0, frame: named?.1,
        activationPoint: named?.2, gate: lastWord)
    else { throw Self.unbuilt }
    let stopped = state.withLock { current -> Bool in
      current.active = true
      current.focus = true
      return current.stopped
    }
    // The session ended while this was on its way: take it back.
    if stopped {
      await FocusEvents.sendDeactivated(to: pid)
      throw Self.ended
    }
    update { _ in }
  }

  /// The window the app's keys go to now.
  private func keyWindowID(timeout: Float) -> CGWindowID? {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, timeout)
    return AXValueReader.copyElement(app, kAXFocusedWindowAttribute, maximum: timeout).flatMap(KeyWindow.windowID)
  }

  /// Keys are sent only once a window accepted by `accepts` has the keyboard, within half a second.
  private func requireKey(
    accepts: (CGWindowID) -> Bool,
    isolation: isolated (any Actor)? = #isolation,
    gate: () throws -> Void
  ) async throws {
    let deadline = ProcessInfo.processInfo.systemUptime + 0.5
    while true {
      try gate()
      let remaining = deadline - ProcessInfo.processInfo.systemUptime
      guard remaining > 0 else { throw WindowKey.unconfirmed }
      if let focused = keyWindowID(timeout: Float(min(0.1, remaining))), accepts(focused) { return }
      try? await Task.sleep(nanoseconds: 10_000_000)
    }
  }

  /// Keys are sent only once `window` has the keyboard, within half a second.
  private func requireKey(_ window: CGWindowID, isolation: isolated (any Actor)? = #isolation, gate: () throws -> Void) async throws {
    try await requireKey(accepts: { $0 == window }, gate: gate)
  }

  private func waitUntilBelievedFrontmost(timeout: TimeInterval, isolation: isolated (any Actor)? = #isolation) async {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.1)
    let budget = OwnerInputAXBudget.current
    let deadline = min(ProcessInfo.processInfo.systemUptime + timeout, budget?.deadline ?? .infinity)
    while ProcessInfo.processInfo.systemUptime < deadline, budget == nil || budget?.timeout() != nil {
      if AXValueReader.copy(app, "AXFrontmost", maximum: 0.1) as? Bool == true { return }
      let remaining = deadline - ProcessInfo.processInfo.systemUptime
      guard remaining > 0, budget == nil || budget?.timeout() != nil else { return }
      try? await Task.sleep(nanoseconds: UInt64(min(remaining, 0.01) * 1_000_000_000))
    }
  }

  // MARK: - Belief (the tap thread and the work lane)

  private func noteActivation(_ type: CGEventType, _ event: CGEvent) -> CGEvent? {
    let kind = type.rawValue
    let subtype = event.getIntegerValueField(FocusEvents.appKitSubtypeField)
    let fromHelper = pid_t(exactly: event.getIntegerValueField(FocusEvents.sourcePIDField)) == getpid()
    let window = CGWindowID(
      truncatingIfNeeded: event.getIntegerValueField(FocusEvents.windowNumberField))
    guard case .pass(let believesActive, let endsDelivery) = Self.notice(fromHelper: fromHelper,
      kind, subtype, window: window, suppress: suppression.current) else { return nil }
    personDelivery.withLock { delivery in
      guard endsDelivery, let expected = delivery else { return }
      switch Self.personDeliveryTransition(
        kind: kind, subtype: subtype, window: window, inGroup: expected.inGroup)
      {
      case .keep: break
      case .keyMoved: delivery?.keyMoved = true
      case .lost: delivery?.lost = true
      }
    }
    if let active = believesActive {
      update {
        $0.active = active
        $0.focus = active
      }
    }
    return event
  }

  enum Notice: Equatable { case drop, pass(believesActive: Bool?, endsDelivery: Bool) }
  /// No round drops what the helper sends — `enforce` and `undoActivation`
  /// must reach the app — but every enforcer for the app records it. Another
  /// view's enforcer ending (`undoActivation`, app-level) really deactivates
  /// the app this one serves, so it also ends a live delivery. A helper key
  /// switch never does: taps may see it late, during a later round's delivery
  /// (its own or a sibling's), yet it was posted to the app before that
  /// round's own preparation. Person and app focus changes are never the
  /// helper's and keep full loss detection.
  static func notice(fromHelper: Bool, _ kind: UInt32, _ subtype: Int64, window: CGWindowID,
                     suppress: ((UInt32, Int64) -> Bool)?) -> Notice {
    if !fromHelper, let suppress, suppress(kind, subtype) { return .drop }
    let appLevelUndo = FocusEvents.isDeactivation(kind, subtype) && window == 0
    let believesActive: Bool? = FocusEvents.isActivation(kind, subtype) ? true
      : FocusEvents.isDeactivation(kind, subtype) && (!fromHelper || appLevelUndo) ? false : nil
    return .pass(believesActive: believesActive, endsDelivery: !fromHelper || appLevelUndo)
  }

  private func update(_ change: (inout State) -> Void) {
    let removed = state.withLock { current -> EventTap? in
      change(&current)
      let watching = ActKeeper.watchesClicks(
        acting: current.act != nil,
        pretending: !current.stopped && current.active && !current.isActive)
      if watching, current.clickTap == nil {
        current.clickTap = EventTap(
          .session, place: .headInsertEventTap, options: .listenOnly,
          types: [CGEventType.leftMouseDown.rawValue],
          handler: { [weak self] _, event in
            self?.personClicked(event)
            return event
          })
      } else if !watching, let tap = current.clickTap {
        current.clickTap = nil
        return tap
      }
      return nil
    }
    removed?.stop()
  }

  private func personClicked(_ event: CGEvent) {
    guard pid_t(exactly: event.getIntegerValueField(FocusEvents.sourcePIDField)) != getpid()
    else { return }
    let addressedTo = pid_t(exactly: event.getIntegerValueField(FocusEvents.targetPIDField))
    var windowOwner: pid_t?
    if let window = CGWindowID(exactly: event.getIntegerValueField(FocusEvents.windowNumberField)),
      window != 0,
      let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow, .excludeDesktopElements], window)
        as? [[String: Any]])?.first,
      ((info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1) > 0 {
      windowOwner = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
    }
    let act = state.current.act
    if let act { act.noteClick(windowOwner: windowOwner, addressedTo: addressedTo) }
    guard (windowOwner ?? addressedTo) == pid else { return }
    personRound.current?.relinquish()
    guard addressedTo != pid else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      let current = self.state.current
      guard !current.stopped, current.active, !current.isActive, act?.choseTarget != false else { return }
      _ = NSRunningApplication(processIdentifier: self.pid)?.activate(options: [])
    }
  }

  // MARK: - Helpers

  private static func activationPoint(of window: AXUIElement) -> CGPoint? {
    var value: CFTypeRef?
    guard OwnerInputAXBudget.prepare(window),
      OwnerInputAXBudget.received(
        AXUIElementCopyAttributeValue(window, "AXActivationPoint" as CFString, &value)) == .success,
      let value, CFGetTypeID(value) == AXValueGetTypeID()
    else { return nil }
    var point = CGPoint.zero
    return AXValueGetValue(unsafeBitCast(value, to: AXValue.self), .cgPoint, &point)
      ? point : nil
  }

  static func raiseOriginalWindow(
    _ window: AXUIElement, originalPID: pid_t, relinquished: () -> Bool,
    frontPID: () -> pid_t? = { PrivateAPI.focusPID(front: true) },
    focusedWindow: (pid_t) -> AXUIElement? = { pid in
      let app = AXUIElementCreateApplication(pid)
      AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
      return AXValueReader.copyElement(app, kAXFocusedWindowAttribute)
    },
    raise: (AXUIElement) -> AXError = { window in
      guard OwnerInputAXBudget.prepare(window) else { return .cannotComplete }
      return AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    }
  ) throws -> AXError {
    guard let focused = focusedWindow(originalPID), CFEqual(focused, window),
      frontPID() == originalPID, !relinquished() else { throw personSwitched }
    return raise(window)
  }

  static let personsWindow = HelperError(
    .unsupported,
    "The person is using this app in another of its windows, and Opensteer does not move their "
      + "keyboard, so no keys were sent.")
  static let personTookOver = HelperError(
    .outcomeUnknown,
    "The person started using this app, so Opensteer stopped part way through the input.")
  static let endedPartWay = HelperError(
    .noSession, "This session ended part way through the input.")
  static let leftInFront = HelperError(
    .outcomeUnknown,
    "The input was sent, but this app came to the front and the person's app could not be put "
      + "back.")
  static let unguarded = HelperError(
    .unsupported,
    "This Mac would not let Opensteer guard the person's keyboard, so nothing was sent.")
  static let unbuilt = HelperError(
    .failed, "This Mac could not prepare the app for input, so nothing was sent.")
  static let ended = HelperError(.noSession, "This session ended, so nothing was sent.")
  static let notRestored = HelperError(
    .failed,
    "This app came to the front and the person's app could not be brought back; nothing was sent.")
  static let personSwitched = HelperError(
    .failed, "The person switched apps while this app was being prepared; nothing was sent.")
  static let unsettled = HelperError(
    .failed, "This app did not settle in the background in time, so nothing was sent.")
}

/// The person's choice and the input boundary shared by every round of one action.
final class ActKeeper: Sendable {
  private struct Owner {
    var app: pid_t?
    var pendingTargetClick = false
  }

  let target: pid_t
  let cancellation: SessionCancellation
  private let front: @Sendable () -> pid_t?
  private let deliveryProgress: Locked<Bool>
  private let owner: Locked<Owner>

  init(target: pid_t, front: @escaping @Sendable () -> pid_t?, cancellation: SessionCancellation,
       deliveryProgress: Locked<Bool>) {
    self.target = target
    self.front = front
    self.cancellation = cancellation
    self.deliveryProgress = deliveryProgress
    owner = Locked(Owner(app: front()))
  }

  static func watchesClicks(acting: Bool, pretending: Bool) -> Bool { acting || pretending }

  var choseTarget: Bool { owner.withLock { $0.pendingTargetClick || $0.app == target } }

  func noteClick(windowOwner: pid_t?, addressedTo: pid_t?) {
    guard (windowOwner ?? addressedTo) == target else { return }
    owner.withLock { $0.pendingTargetClick = true }
  }

  @discardableResult func observeFront() -> pid_t? {
    owner.withLock { owner in
      guard let now = front() else { return nil }
      if now == target {
        if owner.pendingTargetClick { owner = Owner(app: target) }
      } else if now != owner.app {
        owner = Owner(app: now)
      }
      return now
    }
  }

  func permitsRestoring(_ app: pid_t) -> Bool {
    owner.withLock { $0.app == app && !$0.pendingTargetClick }
  }

  func originalToRestore() -> pid_t? {
    guard observeFront() == target else { return nil }
    return backgroundOwner
  }

  private var backgroundOwner: pid_t? {
    owner.withLock { $0.pendingTargetClick || $0.app == target ? nil : $0.app }
  }

  func checkRecovery(_ restored: Bool) throws {
    try cancellation.check()
    if !restored { throw deliveryProgress.current ? FocusEnforcer.leftInFront : FocusEnforcer.notRestored }
  }

  // One restore request is enough when the user stops. The activation tap can already be gone.
  func checkCancellation(front: pid_t?, original: pid_t, attemptedRestore: Bool) throws {
    if front == target && permitsRestoring(original) && !attemptedRestore { return }
    try cancellation.check()
  }

  @discardableResult
  @WorkActor func recover(_ putBack: (ActKeeper) async -> Bool) async throws -> pid_t? {
    try cancellation.check()
    let current = observeFront()
    guard current == target, backgroundOwner != nil else { return current }
    let restored = await putBack(self)
    let after = observeFront()
    try checkRecovery(backgroundOwner == nil || (restored && after != nil && after != target))
    return after
  }

  @WorkActor func run<Result>(
    putBack: (ActKeeper) async -> Bool, _ body: () async throws -> Result
  ) async throws -> Result {
    let result: Result
    do {
      result = try await body()
    } catch {
      try cancellation.check()
      if let failure = error as? HelperError,
        failure == FocusEnforcer.leftInFront || failure == FocusEnforcer.notRestored {
        throw failure
      }
      if originalToRestore() != nil { _ = await putBack(self) }
      try cancellation.check()
      throw error
    }
    try await recover(putBack)
    return result
  }
}

/// One act's protection of the person's front app, in both lanes: from
/// preparation through the input to its after-input watch.
private final class Round: @unchecked Sendable {
  private struct Seen {
    var realActivationObserved = false
    var originalActivated = false
    var targetDeactivated = false
    var lastEventTime = ProcessInfo.processInfo.systemUptime
    /// The person chose the target themselves: nothing is undone or redirected.
    var relinquished = false
  }

  let target: pid_t
  let original: NSRunningApplication
  let act: ActKeeper?
  private let originalWindow: AXUIElement?
  private let originalWindowID: CGWindowID?
  private let seen = Locked(Seen())
  private var taps: [EventTap] = []

  init(target: pid_t, original: NSRunningApplication, act: ActKeeper? = nil) throws {
    self.target = target
    self.original = original
    self.act = act
    let originalPID = original.processIdentifier
    let app = AXUIElementCreateApplication(originalPID)
    AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
    originalWindow = AXValueReader.copyElement(app, kAXFocusedWindowAttribute)
    originalWindowID = originalWindow.flatMap(KeyWindow.windowID)
    let seen = self.seen
    // Watched before any of the person's keys can be sent on, so they stay in
    // order (`PersonKeyOrder`).
    guard PersonKeyOrder.shared.hold(originalPID) else { throw FocusEnforcer.unguarded }
    guard
      let originalTap = EventTap(
        .process(originalPID), place: .headInsertEventTap, options: .defaultTap,
        types: FocusEnforcer.activationTypes,
        handler: { type, event in
          let kind = type.rawValue
          let subtype = event.getIntegerValueField(FocusEvents.appKitSubtypeField)
          return seen.withLock { state -> CGEvent? in
            guard !state.relinquished, act?.permitsRestoring(originalPID) != false else { return event }
            state.lastEventTime = Round.now()
            if FocusEvents.isActivation(kind, subtype) {
              state.realActivationObserved = true
              state.originalActivated = true
              return nil
            }
            if FocusEvents.isDeactivation(kind, subtype) {
              state.realActivationObserved = true
              return nil
            }
            return FocusEvents.isResign(kind, subtype) ? nil : event
          }
        }),
      let redirect = EventTap(
        .process(target), place: .headInsertEventTap, options: .defaultTap,
        types: FocusStealPreventer.keyboardTypes,
        handler: { _, event in
          guard
            pid_t(truncatingIfNeeded: event.getIntegerValueField(FocusEvents.sourcePIDField))
              != getpid(),
            pid_t(truncatingIfNeeded: event.getIntegerValueField(FocusEvents.targetPIDField))
              == target,
            !seen.current.relinquished, act?.permitsRestoring(originalPID) != false
          else { return event }
          return PersonKeyOrder.shared.sendOn(event, to: originalPID) ? nil : event
        })
    else {
      PersonKeyOrder.shared.release(originalPID)
      throw FocusEnforcer.unguarded
    }
    taps = [originalTap, redirect]
  }

  /// What the target's own activation tap drops: its deactivation and
  /// resign notices, so it keeps believing it is active.
  var suppress: @Sendable (UInt32, Int64) -> Bool {
    let seen = self.seen, act = self.act, originalPID = original.processIdentifier
    return { kind, subtype in
      seen.withLock { state in
        guard !state.relinquished, act?.permitsRestoring(originalPID) != false else { return false }
        state.lastEventTime = Round.now()
        if kind == FocusEvents.appActivated {
          state.realActivationObserved = true
          return false
        }
        if FocusEvents.isDeactivation(kind, subtype) {
          state.realActivationObserved = true
          state.targetDeactivated = true
          return true
        }
        return FocusEvents.isResign(kind, subtype)
      }
    }
  }

  /// The input is about to go out; only what it causes counts from here.
  func begin() { seen.withLock { $0 = Seen(relinquished: $0.relinquished) } }

  /// The person clicked into the target to use it: it stays in front, and
  /// their keys reach it.
  func relinquish() { seen.withLock { $0.relinquished = true } }

  var relinquished: Bool {
    seen.current.relinquished || act?.permitsRestoring(original.processIdentifier) == false
  }

  func end() {
    guard !taps.isEmpty else { return }
    for tap in taps { tap.stop() }
    taps = []
    PersonKeyOrder.shared.release(original.processIdentifier)
  }

  /// Until both apps are where the person left them. Before the input, until
  /// the target reports itself frontmost; after it, for `afterInputWatch`. If
  /// the target came forward, the person's app is activated again — at most
  /// every 50 ms — their window is raised over the target's, and the round
  /// ends once both apps heard of it and 100 ms passed without a notice.
  /// Returns whether the person's app had to be put back. A person who chose
  /// the target is never sent back; before the input that ends the round.
  func settle(isolation: isolated (any Actor)? = #isolation, check: () throws -> Void, enforcement: (any Error)?, afterInput: Bool = false,
              watch: TimeInterval = FocusEnforcer.afterInputWatch,
              ownerBudget: OwnerInputAXBudget? = nil, releaseIfStopped: () async -> Void = {},
              waitForInput: ((UInt64) async -> Void)? = nil,
              canWakeOnInput: () -> Bool = { true },
              additionalInput: () async throws -> Bool = { false })
    async throws -> Bool
  {
    seen.withLock { $0.lastEventTime = Round.now() }
    var started = Round.now()
    var lastRestore = 0.0
    var restored = false
    let targetApp = AXUIElementCreateApplication(target)
    AXUIElementSetMessagingTimeout(targetApp, 0.1)
    while true {
      if ownerBudget != nil { await releaseIfStopped() }
      try check()
      let front = act?.observeFront() ?? PrivateAPI.focusPID(front: true)
      try act?.checkCancellation(
        front: front, original: original.processIdentifier, attemptedRestore: restored)
      if relinquished {
        if afterInput { return false }
        throw FocusEnforcer.personSwitched
      }
      let time = Round.now()
      let elapsed = time - started
      if elapsed >= FocusEnforcer.settleDuration { throw FocusEnforcer.unsettled }
      var allowInputWake = false
      // Reads above and below wait on apps; a person's choice made meanwhile wins.
      if front == target {
        if time - lastRestore >= 0.05, !relinquished {
          seen.withLock {
            $0.originalActivated = false
            $0.targetDeactivated = false
            $0.lastEventTime = time
          }
          if let act, act.observeFront() != target || relinquished { continue }
          guard original.activate(options: []) else { throw FocusEnforcer.notRestored }
          restored = true
          lastRestore = time
        }
      } else {
        guard front == original.processIdentifier else { throw FocusEnforcer.personSwitched }
        let ready =
          afterInput
          ? elapsed >= watch
          : enforcement != nil || OwnerInputAXBudget.$current.withValue(ownerBudget) {
            AXValueReader.copy(targetApp, "AXFrontmost", maximum: 0.1) as? Bool == true
          }
        var raised = false
        if let originalWindow, let originalWindowID,
          Self.targetWindowIsAbove(originalWindowID, target: target)
        {
          // A raise that keeps failing leaves the target over the person's
          // window: that is not settled.
          // Restoring the person's own window uses the round's time and may continue after Stop.
          let restorationBudget = ownerBudget.map { _ in FocusEnforcer.ownerRestorationBudget(started: started) }
          let status: AXError
          if original.processIdentifier == getpid() {
            // In-process AX invokes AppKit directly; window ordering needs its main thread.
            let token = AXWindowToken(element: originalWindow)
            status = try await MainActor.run {
              try OwnerInputAXBudget.$current.withValue(restorationBudget) {
                try FocusEnforcer.raiseOriginalWindow(token.element,
                  originalPID: original.processIdentifier, relinquished: { self.relinquished })
              }
            }
          } else {
            status = try OwnerInputAXBudget.$current.withValue(restorationBudget) {
              try FocusEnforcer.raiseOriginalWindow(originalWindow,
                originalPID: original.processIdentifier, relinquished: { self.relinquished })
            }
          }
          if status == .success {
            seen.withLock { $0.lastEventTime = time }
          } else if elapsed >= 1 {
            throw FocusEnforcer.notRestored
          }
          raised = status != .success || elapsed < 1
        }
        // The reads above wait on apps; the front app is read again before
        // the round can end.
        let currentFront = act?.observeFront() ?? PrivateAPI.focusPID(front: true)
        try act?.checkCancellation(
          front: currentFront, original: original.processIdentifier, attemptedRestore: restored)
        if !raised, currentFront == original.processIdentifier {
          let state = seen.current
          let acknowledged = FocusEnforcer.restorationAcknowledged(
            restored: restored, originalActivated: state.originalActivated,
            targetDeactivated: state.targetDeactivated, afterAgentInput: afterInput && act != nil)
          let quiet = !(enforcement != nil || restored || state.realActivationObserved)
            || Round.now() - state.lastEventTime >= 0.1
          if acknowledged && quiet {
            // The same guarded round can deliver another queued batch while
            // watching for activation. The final input still gets a full watch.
            if afterInput, !relinquished, try await additionalInput() {
              started = Round.now()
              continue
            }
            if ready || elapsed >= 1 { break }
            if afterInput && !relinquished && canWakeOnInput() { allowInputWake = true }
          }
        }
      }
      if allowInputWake, let waitForInput {
        await waitForInput(10_000_000)
      } else {
        try? await Task.sleep(nanoseconds: 10_000_000)
      }
    }
    if restored {
      Log.focus.notice(
        "App \(self.target, privacy: .public) came forward and was sent back.")
    }
    return restored
  }

  static func now() -> TimeInterval { ProcessInfo.processInfo.systemUptime }

  /// A window of the target drawn in front of the person's window, at its level.
  private static func targetWindowIsAbove(_ windowID: CGWindowID, target: pid_t) -> Bool {
    let windows =
      CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
      as? [[String: Any]] ?? []
    guard
      let index = windows.firstIndex(where: {
        ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowID
      })
    else { return false }
    let layer = windows[index][kCGWindowLayer as String] as? Int
    return windows[..<index].contains {
      ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == target
        && (($0[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1) > 0
        && $0[kCGWindowLayer as String] as? Int == layer
    }
  }
}

/// An app's enforcer, for the process the app runs in now. A restarted app
/// gets a new one; the old process is no longer pretended for.
public final class FocusSlot: @unchecked Sendable {
  private let current = Locked<(enforcer: (any FocusGuard)?, closed: Bool)>((nil, false))

  private let make: @Sendable (pid_t) -> (any FocusGuard)?

  public convenience init() { self.init(make: { FocusEnforcer(pid: $0) }) }

  init(make: @escaping @Sendable (pid_t) -> (any FocusGuard)?) { self.make = make }

  /// Nil once the slot is stopped, or when the taps cannot be made.
  func enforcer(for pid: pid_t) -> (any FocusGuard)? {
    current.withLock { slot in
      guard !slot.closed else { return nil }
      if let existing = slot.enforcer, existing.pid == pid { return existing }
      slot.enforcer?.stop()
      slot.enforcer = make(pid)
      return slot.enforcer
    }
  }

  /// The person lane deliberately stays outside the FocusGuard seam: nil, so
  /// the caller refuses, unless this slot holds the live FocusEnforcer.
  func personEnforcer(for pid: pid_t) -> FocusEnforcer? { enforcer(for: pid) as? FocusEnforcer }

  public func stop() {
    current.withLock { slot in
      slot.enforcer?.stop()
      slot = (nil, true)
    }
  }
}
