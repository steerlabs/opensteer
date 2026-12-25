import ApplicationServices
import Foundation

/// The one element typed text is for, held by identity from before the first key to after the last.
///
/// Every key an agent types as text passes `hold` first. The app alone says where its keyboard focus
/// is, so a key goes out only while the app still names this element. Otherwise nothing more is
/// sent, and the agent is told how much was and where the focus is now.
///
/// An app takes a key a moment after it is sent, and nothing can call a sent key back: a focus that
/// moves in that moment takes what is already on its way. The message says so. Chromium also tells
/// late where its focus went, together with what its last keys did, so there, and for a password,
/// a key has to show in the field before the next one goes out. In Electron that is one character
/// in the wrong field at most, and three to six without it.
///
/// A Chromium window that another one covers tells nothing new at all until somebody asks it
/// something: it went on naming the field that had the focus before. So it is asked each time.
@WorkActor
struct TextReceiver {
  /// How long an app gets to show where a click, a Tab or a Return left its focus.
  static let arrival: TimeInterval = 0.25
  static let departure: TimeInterval = 0.06
  static let poll: TimeInterval = 0.01
  /// How long an app that was asked gets to tell what has changed.
  static let telling: TimeInterval = 0.05
  /// How long the last keys get to show in the field.
  static let showing: TimeInterval = 0.15

  let calls: AccessibilityCalls
  let application: AXUIElement
  /// Whether an element is in the window the act is bound to.
  let inWindow: (AXUIElement) -> Bool
  /// The field the act named: the text goes there alone, also after a Tab or Return in it.
  let field: AXUIElement?
  /// A Chromium app, which tells late what changed, and only when asked while it is covered.
  let tellsLate: Bool
  /// What the keys go to. Nil until the app names its focus. For text without a target it may
  /// never do so; for a named field no key goes out before.
  private(set) var element: AXUIElement?
  /// Where the caret is once every key sent has shown; nil before the first look.
  private var expected: Int?
  /// Keys that did not show, in a row. An editor whose caret says nothing is not waited for.
  private var unseen = 0
  /// Where the caret was before the first key, and whether it was ever seen anywhere else.
  private var start: Int?
  private var moved = false
  /// A Tab or Return in the text led on to another element.
  private(set) var movedOn = false

  init(
    calls: AccessibilityCalls, application: AXUIElement, element: AXUIElement?,
    field: AXUIElement?, tellsLate: Bool, inWindow: @escaping (AXUIElement) -> Bool
  ) {
    self.calls = calls
    self.application = application
    self.element = element
    self.field = field
    self.tellsLate = tellsLate
    self.inWindow = inWindow
  }

  /// The app's focus, waiting up to `limit` for one that satisfies `wanted`.
  func focus(within limit: TimeInterval, until wanted: (AXUIElement?) -> Bool) async
    -> AXUIElement?
  {
    let end = Date().addingTimeInterval(limit)
    while true {
      let now = calls.focusedElement(application)
      if wanted(now) || Date() >= end || Task.isCancelled { return now }
      askAgain()
      try? await Task.sleep(nanoseconds: UInt64(Self.poll * 1_000_000_000))
    }
  }

  private func askAgain() {
    guard tellsLate, let about = element ?? field ?? calls.focusedElement(application) else {
      return
    }
    calls.ask(application, about)
  }

  /// Before the first key: what the app says now may be from before the act.
  private func settle() async {
    guard tellsLate else { return }
    // The same request once more, which cannot take the focus anywhere the first one did not.
    if let field, calls.isSettable(field, kAXFocusedAttribute) {
      _ = calls.setAttribute(field, kAXFocusedAttribute, kCFBooleanTrue)
    }
    askAgain()
    try? await Task.sleep(nanoseconds: UInt64(Self.telling * 1_000_000_000))
  }

  /// What has the keyboard focus right before a single key.
  static func focused(
    in application: AXUIElement, tellsLate: Bool, calls: AccessibilityCalls
  ) async -> AXUIElement? {
    let look = TextReceiver(
      calls: calls, application: application, element: nil, field: nil, tellsLate: tellsLate,
      inWindow: { _ in true })
    await look.settle()
    return calls.focusedElement(application)
  }

  /// Whether `focused` is the field `field` names: that element, the editor inside it, or the
  /// editor around a part of it, such as its placeholder. By the app's own tree, never by where
  /// they are on the screen: a field of a sheet or another window can lie at the same place. A
  /// page, a group or a window is never the field, not even when the app names it as its focus:
  /// what has the focus inside it can change unseen.
  static func isField(_ focused: AXUIElement, _ field: AXUIElement, calls: AccessibilityCalls)
    -> Bool
  {
    func writes(_ element: AXUIElement) -> Bool {
      ActionDescription.writingRoles.contains(calls.attributes(element).role)
    }
    func holds(_ outer: AXUIElement, _ inner: AXUIElement) -> Bool {
      var next = calls.parent(inner)
      for _ in 0..<16 {
        guard let element = next else { return false }
        if CFEqual(element, outer) { return true }
        next = calls.parent(element)
      }
      return false
    }
    guard writes(focused) else { return false }
    return CFEqual(focused, field) || holds(focused, field)
      || (writes(field) && holds(field, focused))
  }

  /// Text goes as keys only into an element of this window that answers and is not secure.
  private mutating func adopt(_ now: AXUIElement, _ progress: Progress) throws {
    guard inWindow(now) else { throw lost(to: now, progress) }
    let live = calls.attributes(now)
    let unreadable = ActionDescription.readable([live]).isEmpty
    if unreadable || ActionDescription.isSecure(live) {
      guard progress.sent == 0 else { throw lost(to: now, progress) }
      throw unreadable ? ActionRunner.unreadableFocus : ActionRunner.unreceived
    }
    element = now
  }

  /// Immediately before a key. `progress` says what was sent so far. With `confirming`, the keys
  /// before it have to show in the field first.
  mutating func hold(_ progress: Progress, confirming: Bool = false) async throws {
    if progress.sent == 0 { await settle() } else if confirming { await arrive() }
    defer { if confirming { expected = caret() } }
    guard let element else {
      guard let field else {
        if let now = calls.focusedElement(application) { try adopt(now, progress) }
        return
      }
      // Asked only now that the app is prepared for keys: a background Safari takes the focus into
      // the field and names no focus at all before that.
      let now = await focus(within: Self.arrival) { now in
        now.map { Self.isField($0, field, calls: calls) } == true
      }
      guard let now, Self.isField(now, field, calls: calls) else { throw lost(to: now, progress) }
      try adopt(now, progress)
      return
    }
    // One read that gets no answer, from an app busy with the last key, is not a moved focus.
    let now = await focus(within: Self.departure) { $0 != nil }
    guard let now, CFEqual(now, element) else { throw lost(to: now, progress) }
  }

  /// A key went out, which moves the caret by `units` once the field has taken it.
  mutating func sent(_ units: Int) { expected = expected.map { $0 + units } }

  /// Waits for the last key to show in the field. Where nothing shows it, an app that tells late is
  /// asked and gets its time to tell, or it would go on naming a field that lost the focus.
  private mutating func arrive() async {
    guard element != nil else { return }
    if let expected, unseen < 2 {
      let end = Date().addingTimeInterval(Self.showing)
      while let now = caret() {
        if now >= expected {
          unseen = 0
          return
        }
        guard Date() < end, !Task.isCancelled else {
          unseen += 1
          return
        }
        askAgain()
        try? await Task.sleep(nanoseconds: 2_000_000)
      }
    }
    guard tellsLate else { return }
    askAgain()
    try? await Task.sleep(nanoseconds: UInt64(Self.telling * 1_000_000_000))
  }

  private mutating func caret() -> Int? {
    guard let now = element.flatMap(calls.caret) else { return nil }
    start = start ?? now
    if now != start { moved = true }
    return now
  }

  /// After the last key: whether the field has a caret and never moved it, so that nothing shows
  /// it took the text. Not known, and so not said, where no caret can be read.
  mutating func showsNothing() async -> Bool {
    guard start != nil, !moved else { return false }
    await arrive()
    return !moved
  }

  /// After a Tab or Return with more text behind it. The app moves its focus a moment after the
  /// key. Text without a target asked for that move, so it goes on where the key led; text for a
  /// named field finds the focus gone at the next `hold`.
  mutating func follow(_ progress: Progress) async throws {
    guard let element else { return }
    let now = await focus(within: Self.departure) { now in
      now.map { !CFEqual($0, element) } == true
    }
    guard field == nil, let now, !CFEqual(now, element) else { return }
    try adopt(now, progress)
    movedOn = true
  }

  /// How much of the text has been sent. A saved value's length is never told.
  struct Progress {
    var sent = 0
    let total: Int
    let saved: Bool
  }

  /// Why nothing, or nothing more, was typed.
  func lost(to now: AXUIElement?, _ progress: Progress) -> HelperError {
    let place = now.flatMap { ActionDescription.object(calls.attributes($0)) }
    guard progress.sent > 0 else {
      let missing =
        field != nil ? "That field did not take keyboard focus" : "The keyboard focus moved"
      return HelperError(
        field != nil ? .unsupported : .staleObservation,
        "\(missing); \(place.map { "it is in \($0)" } ?? "this app does not say where it is"). "
          + "Nothing was typed. Click the field and look before typing.")
    }
    let sent =
      progress.saved
      ? "Part of the saved value" : "The first \(progress.sent) of \(progress.total) characters"
    let into = element.flatMap { ActionDescription.object(calls.attributes($0)) }
    return HelperError(
      .staleObservation,
      "\(sent) went out\(into.map { " to \($0)" } ?? ""). Then the keyboard focus moved"
        + "\(place.map { " to \($0)" } ?? ", and this app does not say where"), so the rest was not "
        + "typed. The last keys may have gone there: look again, then type only what is missing, one "
        + "character for each box of a code.")
  }
}
