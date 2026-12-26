import ApplicationServices
import XCTest

@testable import ComputerUseCore
@testable import ComputerUseTestSupport

/// What an agent types reaches the field it named, or nothing more is typed and it is told so.
/// Text went to a real person by mistake: into the message box that kept the focus.
///
/// The app here is a fake with a message box and other fields. Its focus moves when a test says,
/// and every key that goes out is recorded with the element that had the focus.
@WorkActor
final class TextReceiverTests: XCTestCase {
  private final class App: @unchecked Sendable {
    struct Element {
      let ref: AXUIElement
      var attributes: ElementAttributes
      var inside: String?
      var takesText = false
      var takesFocus = true
    }
    var elements: [String: Element] = [:]
    /// Nil when the app does not say.
    var focus: String?
    /// Focusing a field moves the app's focus there, as it should; an app can also only say so.
    var focusFollows = true
    var keys: [String] = []
    var writes: [String] = []
    var bundleId = "fixture"
    /// What the keys did, not told yet: a Chromium app tells it a few questions later.
    var untold: [() -> Void] = []
    var questions = 0
    var carets: [String: Int] = [:]
    func tell() {
      guard !covered else { return }
      questions += 1
      guard questions % 4 == 0 else { return }
      untold.forEach { $0() }
      untold = []
    }
    /// Another window covers this one: `real` has the focus, and `focus` is what was told last.
    var covered = false
    var real: String?
    func asked() {
      guard covered else { return }
      untold.forEach { $0() }
      untold = []
      focus = real
    }
    var prepared: (App) -> Void = { _ in }
    var afterKey: (App, String) -> Void = { _, _ in }

    static let frame = CGRect(x: 20, y: 20, width: 160, height: 24)

    /// Every field lies at the same place, as fields of a sheet and its window can.
    func add(
      _ name: String, role: String = "AXTextField", inside: String? = nil, takesText: Bool = false,
      takesFocus: Bool = true
    ) {
      elements[name] = Element(
        ref: AXUIElementCreateApplication(pid_t(1_000 + elements.count)),
        attributes: ElementAttributes(role: role, title: name, frame: Self.frame), inside: inside,
        takesText: takesText, takesFocus: takesFocus)
    }

    func name(_ ref: AXUIElement) -> String? { elements.first { CFEqual($0.value.ref, ref) }?.key }
  }

  private func app(focus: String?) -> App {
    let app = App()
    app.add("Search")
    app.add("Message", role: "AXTextArea", takesText: true)
    app.focus = focus
    return app
  }

  private func act(
    on fake: App, naming name: String? = nil,
    _ work: (ActionRunner.Binding, ActionRunner.Context)
      async throws -> String
  ) async -> Result<String, HelperError> {
    let focus = FocusSlot(make: { FakeFocusGuard(pid: $0, onGuard: { fake.prepared(fake) }) })
    let app = hostApp(
      identity: AppIdentity(bundleId: fake.bundleId, displayName: "Fixture", teamId: nil),
      path: "/tmp/Fixture.app", focus: focus)
    defer { app.focus.stop() }
    let frame = CGRect(x: 0, y: 0, width: 200, height: 200)
    app.latest = LatestObservation(
      observationId: "snapshot", processIdentifier: getpid(), windowID: 1, windowFrame: frame,
      coordinates: ObservationCoordinates(
        cropOrigin: .zero, scale: 1, geometry: Observation.Geometry(width: 200, height: 200)),
      elements: name.flatMap { fake.elements[$0] }.map {
        [
          ObservedElement(
            node: AXElementNode($0.ref), attributes: $0.attributes, frame: App.frame, depth: 0)
        ]
      } ?? [], takenAt: Date())
    var calls = hostAccessibility()
    calls.focusedElement = { _ in fake.focus.flatMap { fake.elements[$0]?.ref } }
    calls.caret = { ref in
      fake.tell()
      return fake.name(ref).flatMap { fake.carets[$0] }
    }
    calls.ask = { _, _ in fake.asked() }
    calls.window = { _ in 1 }
    calls.attributes = { ref in
      fake.name(ref).flatMap { fake.elements[$0]?.attributes }
        ?? ElementAttributes(role: "AXUnknown")
    }
    calls.parent = { ref in
      fake.name(ref).flatMap { fake.elements[$0]?.inside }.flatMap { fake.elements[$0]?.ref }
    }
    calls.isSettable = { ref, attribute in
      guard let element = fake.name(ref).flatMap({ fake.elements[$0] }) else { return false }
      return attribute == kAXFocusedAttribute ? element.takesFocus : element.takesText
    }
    calls.setAttribute = { ref, attribute, _ in
      let name = fake.name(ref) ?? "?"
      fake.asked()
      if fake.covered, attribute == kAXFocusedAttribute {
        fake.real = name
        return .success
      }
      if attribute != kAXFocusedAttribute {
        fake.writes.append(name)
      } else if fake.focusFollows {
        fake.focus = name
      }
      return .success
    }
    var context = hostContext(
      app: app, cancellation: SessionCancellation(), monitor: WindowMonitor(), overlay: nil,
      budget: .unlimited, accessibility: calls)
    context.requireUnlocked = {}
    context.input.press = { _, _, characters, _, _, gate in
      try gate()
      let key = characters ?? "?"
      fake.keys.append("\(fake.focus ?? "?"):\(key)")
      fake.afterKey(fake, key)
    }
    let binding = ActionRunner.Binding(
      processIdentifier: getpid(), stamp: hostStamp(getpid()), windowID: 1, windowFrame: frame,
      onScreen: false)
    do { return .success(try await work(binding, context)) } catch {
      return .failure((error as? HelperError) ?? HelperError(.failed, "\(error)"))
    }
  }

  private func type(_ text: String, into name: String?, of fake: App) async
    -> Result<String, HelperError>
  {
    await act(on: fake, naming: name) {
      try await ActionRunner.type(
        text: text, target: name == nil ? nil : .index(0), binding: $0, $1)
    }
  }

  private func refused(
    _ result: Result<String, HelperError>, _ code: HelperErrorCode, says parts: String...,
    line: UInt = #line
  ) {
    guard case .failure(let error) = result else {
      return XCTFail("It should not have been done: \(result)", line: line)
    }
    XCTAssertEqual(error.code, code, line: line)
    for part in parts {
      XCTAssertTrue(error.message.contains(part), "\(error.message) — \(part)", line: line)
    }
  }

  // MARK: - a. The element itself, never its place on the screen

  func testAFieldAtTheSamePlaceIsNotTheNamedOne() async {
    // The named field says it took the focus. The message box, in front of it, kept it.
    for text in ["Umma", "Umma\n"] {
      let fake = app(focus: "Message")
      fake.focusFollows = false
      refused(
        await type(text, into: "Search", of: fake), .unsupported,
        says: "did not take keyboard focus", #"it is in "Message""#, "Nothing was typed")
      XCTAssertEqual(fake.writes, [])
      XCTAssertEqual(fake.keys, [])
    }
  }

  func testTheEditorInsideTheNamedFieldIsKnownByTheAppsOwnTree() async throws {
    let fake = app(focus: "Message")
    fake.add("City", role: "AXComboBox")
    fake.add("Editor", inside: "City", takesText: true)
    fake.focusFollows = false
    fake.focus = "Editor"
    _ = try await type("Oslo", into: "City", of: fake).get()
    XCTAssertEqual(fake.writes, ["Editor"])
    // The list the combo box opened is inside it too, and is no editor.
    fake.add("Cities", role: "AXList", inside: "City", takesText: true)
    fake.focus = "Cities"
    refused(await type("Oslo", into: "City", of: fake), .unsupported)
    XCTAssertEqual(fake.writes, ["Editor"])
  }

  func testAPageThatHoldsManyFieldsIsNoField() async {
    let fake = app(focus: "Message")
    fake.add("Page", role: "AXWebArea")
    fake.add("Comment", role: "AXTextArea", inside: "Page", takesText: true)
    fake.focusFollows = false
    fake.focus = "Comment"
    refused(await type("hello", into: "Page", of: fake), .unsupported)
    XCTAssertEqual(fake.writes, [])
  }

  /// The page says it has the focus itself, and nobody knows which of its fields does.
  func testAFocusedPageIsNoFieldEvenWhenItIsTheOneNamed() async {
    for role in ["AXWebArea", "AXWindow", "AXGroup", "AXButton"] {
      let fake = app(focus: nil)
      fake.add("Page", role: role, takesText: true)
      fake.focus = "Page"
      refused(
        await type("Umma", into: "Page", of: fake), .unsupported,
        says: "takes no text itself", "Name the field by its index", "browser tools")
      XCTAssertEqual(fake.writes, [], role)
      XCTAssertEqual(fake.keys, [], role)
    }
  }

  func testAPointWhereNoFieldIsKnownIsRefusedBeforeAnyClick() async {
    let fake = app(focus: "Message")
    let result = await act(on: fake) {
      try await ActionRunner.type(
        text: "hello", target: .point(CGPoint(x: 100, y: 30)), binding: $0, $1)
    }
    XCTAssertEqual(result, .failure(ActionRunner.unknownPoint))
    XCTAssertEqual(fake.keys, [])
  }

  // MARK: - b. Every key, not only the first

  func testAFocusThatMovesWhileTheAppIsPreparedGetsNothing() async {
    let fake = app(focus: "Message")
    // The first guard focuses the field; the second prepares the app for the keys.
    var guards = 0
    fake.prepared = { app in
      guards += 1
      if guards == 2 { app.focus = "Message" }
    }
    refused(
      await type("Umma", into: "Search", of: fake), .unsupported, says: #"it is in "Message""#)
    XCTAssertEqual(guards, 2)
    XCTAssertEqual(fake.keys, [])
  }

  /// A background Safari names no focus until it is prepared for keys.
  func testAFieldWhoseAppNamesItsFocusOnlyOncePreparedIsTyped() async throws {
    let fake = app(focus: nil)
    fake.focusFollows = false
    var guards = 0
    fake.prepared = { app in
      guards += 1
      if guards == 2 { app.focus = "Search" }
    }
    let typed = try await type("Umma", into: "Search", of: fake).get()
    XCTAssertEqual(typed, #"Typed 4 characters into "Search""#)
    XCTAssertEqual(fake.keys.count, 4)
  }

  func testTypingStopsAtTheKeyThatFindsTheFocusGone() async {
    let fake = app(focus: "Message")
    fake.afterKey = { app, _ in if app.keys.count == 3 { app.focus = "Message" } }
    let result = await type("Umma, call me", into: "Search", of: fake)
    XCTAssertEqual(fake.keys, ["Search:U", "Search:m", "Search:m"])
    refused(
      result, .staleObservation, says: #"The first 3 of 13 characters went out to "Search""#,
      #"moved to "Message""#, "the rest was not typed", "type only what is missing",
      "one character for each box of a code")
    // As the batch reports it: never as done.
    if case .failure(let error) = result {
      XCTAssertEqual(
        ActionRunner.failureAfter(error, performed: [], delivered: true).code, .outcomeUnknown)
    }
  }

  func testAFocusTheAppNoLongerNamesStopsTypingToo() async {
    let fake = app(focus: "Message")
    fake.afterKey = { app, _ in app.focus = nil }
    refused(
      await type("Umma", into: "Search", of: fake), .staleObservation, says: "does not say where")
    XCTAssertEqual(fake.keys, ["Search:U"])
  }

  func testATabInTextForANamedFieldCarriesNothingIntoTheNext() async {
    let fake = app(focus: "Message")
    fake.afterKey = { app, key in if key == "\t" { app.focus = "Message" } }
    refused(
      await type("a\tb", into: "Search", of: fake), .staleObservation, says: "The first 2 of 3")
    XCTAssertEqual(fake.keys, ["Search:a", "Search:\t"])
  }

  func testTextWithoutATargetFollowsOnlyItsOwnTab() async throws {
    let fake = app(focus: "Search")
    fake.add("City")
    fake.afterKey = { app, key in if key == "\t" { app.focus = "City" } }
    let typed = try await type("a\tbc", into: nil, of: fake).get()
    XCTAssertEqual(fake.keys, ["Search:a", "Search:\t", "City:b", "City:c"])
    XCTAssertEqual(typed, #"Typed 4 characters, ending in "City""#)

    let moved = app(focus: "Search")
    moved.afterKey = { app, _ in app.focus = "Message" }
    refused(await type("abc", into: nil, of: moved), .staleObservation, says: #"to "Message""#)
    XCTAssertEqual(moved.keys, ["Search:a"])
  }

  func testTextTypedToTheEndNamesItsField() async throws {
    let fake = app(focus: "Message")
    let typed = try await type("Umma\n", into: "Search", of: fake).get()
    XCTAssertEqual(typed, #"Typed 5 characters into "Search""#)
    XCTAssertEqual(fake.keys.count, 5)
    // An app that never names a focus can still be typed into, and the receipt says so.
    let silent = app(focus: nil)
    let unnamed = try await type("hi", into: nil, of: silent).get()
    XCTAssertEqual(unnamed, "Typed 2 characters; what had the keyboard focus is not known")
  }

  /// Chromium names the new focus only with what the last keys did. Without waiting for that,
  /// three to six characters of a real Electron app's text went into the next field.
  func testAChromiumAppGetsTheNextKeyOnlyOnceTheLastOneShows() async {
    let fake = app(focus: "Message")
    fake.bundleId = "com.google.Chrome"
    fake.carets = ["Search": 0]
    var typing = "Search"
    fake.afterKey = { app, _ in
      // Where the key really went, before the app tells anyone.
      app.keys[app.keys.count - 1] = "\(typing):\(app.keys.last!.suffix(1))"
      let into = typing
      if app.keys.count == 3 { typing = "Message" }
      let focus = typing
      app.untold.append {
        app.carets[into, default: 0] += 1
        app.focus = focus
      }
    }
    refused(
      await type("Umma, call me", into: "Search", of: fake), .staleObservation,
      says: "The first 3 of 13", #"moved to "Message""#)
    XCTAssertEqual(fake.keys, ["Search:U", "Search:m", "Search:m"])
  }

  private func coveredApp() -> App {
    let fake = app(focus: "Message")
    fake.bundleId = "com.google.Chrome"
    fake.covered = true
    fake.real = "Message"
    fake.carets = ["Search": 0, "Message": 0]
    fake.afterKey = { app, key in
      let into = app.real!
      app.keys[app.keys.count - 1] = "\(into):\(key)"
      app.untold.append { app.carets[into, default: 0] += 1 }
    }
    return fake
  }

  /// A covered Electron window went on naming the message box while the search field had the focus,
  /// so a field that would have been typed into was refused.
  func testACoveredChromiumWindowIsAskedWhereItsFocusIs() async throws {
    let fake = coveredApp()
    let typed = try await type("Umma", into: "Search", of: fake).get()
    XCTAssertEqual(typed, #"Typed 4 characters into "Search""#)
    XCTAssertEqual(fake.keys, ["Search:U", "Search:m", "Search:m", "Search:a"])
    // Text and keys without a field go by what it says when asked, too.
    let free = coveredApp()
    free.real = "Search"
    _ = try await type("hi", into: nil, of: free).get()
    let pressed = await act(on: free) {
      try await ActionRunner.key(keys: "return", binding: $0, $1)
    }
    XCTAssertEqual(try pressed.get(), #"Pressed Return in "Search""#)
  }

  func testACoveredChromiumWindowWhoseFocusMovesGetsNoFurtherKey() async {
    let fake = coveredApp()
    let took = fake.afterKey
    fake.afterKey = { app, key in
      took(app, key)
      if app.keys.count == 3 { app.real = "Message" }
    }
    refused(
      await type("Umma, call me", into: "Search", of: fake), .staleObservation,
      says: "The first 3 of 13", #"moved to "Message""#)
    XCTAssertEqual(fake.keys, ["Search:U", "Search:m", "Search:m"])
  }

  /// Nothing shows that the field took a key: it has no caret, or one that stands still. The app
  /// went on naming it, and the rest of the text went into the message box unseen.
  func testACoveredFieldThatShowsNoKeyIsAskedBeforeEachOne() async {
    for (carets, after) in [([:], 1), (["Search": 0], 3)] as [([String: Int], Int)] {
      let fake = coveredApp()
      fake.carets = carets
      fake.afterKey = { app, key in
        app.keys[app.keys.count - 1] = "\(app.real!):\(key)"
        if app.keys.count == after { app.real = "Message" }
      }
      refused(
        await type("abcdef", into: "Search", of: fake), .staleObservation,
        says: "The first \(after) of 6", #"moved to "Message""#)
      XCTAssertEqual(fake.keys, ["Search:a", "Search:b", "Search:c"].prefix(after).map { $0 })
    }
  }

  /// A field with a caret that ignores the keys. One without a caret says nothing about it.
  func testAFieldThatNeverShowedTheTextIsNotCalledFilled() async throws {
    let fake = coveredApp()
    fake.afterKey = { _, _ in }
    let ignored = try await type("abc", into: "Search", of: fake).get()
    XCTAssertEqual(
      ignored,
      #"Typed 3 characters into "Search", but the field did not show the text: look before going on"#
    )
    let silent = coveredApp()
    silent.carets = [:]
    let typed = try await type("abc", into: "Search", of: silent).get()
    XCTAssertEqual(typed, #"Typed 3 characters into "Search""#)
    // A field that empties itself on its own Return did show the text before.
    let sends = coveredApp()
    let took = sends.afterKey
    sends.afterKey = { app, key in
      took(app, key)
      if key == "\r" { app.untold = [{ app.carets["Search"] = 0 }] }
    }
    let sent = try await type("abc\n", into: "Search", of: sends).get()
    XCTAssertEqual(sent, #"Typed 4 characters into "Search""#)
  }

  func testAnEditorWhoseCaretSaysNothingIsStillTypedInto() async throws {
    let fake = app(focus: "Message")
    fake.bundleId = "com.google.Chrome"
    fake.carets = ["Search": 0]
    var looks: [Int] = []
    fake.afterKey = { app, _ in looks.append(app.questions) }
    _ = try await type("abcdefghijklmnopqrstuvwxyz", into: "Search", of: fake).get()
    XCTAssertEqual(fake.keys.count, 26)
    // Its caret is watched after the first two keys, which never show. From then on it is looked at
    // once before each key and not waited for.
    let before = zip(looks.dropFirst(), looks).map { $0 - $1 }
    XCTAssertTrue(before.prefix(2).allSatisfy { $0 > 1 }, "\(before)")
    XCTAssertEqual(Array(before.dropFirst(2)), Array(repeating: 1, count: 23))
  }

  // MARK: - c. A single key

  func testAKeyNamesWhatHadTheFocusAsItWentOut() async throws {
    let fake = app(focus: "Search")
    fake.prepared = { $0.focus = "Message" }
    let pressed = await act(on: fake) {
      try await ActionRunner.key(keys: "return", binding: $0, $1)
    }
    XCTAssertEqual(try pressed.get(), #"Pressed Return in "Message""#)

    let silent = app(focus: "Search")
    silent.prepared = { $0.focus = nil }
    let unknown = await act(on: silent) {
      try await ActionRunner.key(keys: "return", binding: $0, $1)
    }
    XCTAssertEqual(try unknown.get(), "Pressed Return; what had the keyboard focus is not known")
  }
}
