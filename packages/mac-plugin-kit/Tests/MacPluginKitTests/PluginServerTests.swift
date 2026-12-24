import Darwin
import Foundation
import MacOSSigning
import OpensteerHelperWire
import XCTest

@testable import MacPluginKit

private final class FakePermission: PluginPermission, @unchecked Sendable {
  let name: String
  let sentence = "Calendar needs macOS full access to calendars for Opensteer Calendar."
  let held: Gate?
  private let lock = NSLock()
  private var now: PermissionState

  init(_ name: String, _ state: PermissionState, held: Gate? = nil) {
    self.name = name
    self.held = held
    now = state
  }
  func state() async -> PermissionState { lock.withLock { now } }
  func request() async {
    await held?.hold()
    lock.withLock { now = .granted }
  }
}

private struct Broken: Error {}

/// `look` reads and `change` writes, each held where a test says.
private struct FakePlugin: MacPlugin {
  var permissions: [any PluginPermission] = []
  var before = Gate()
  var during = Gate()
  var fails = false

  func call(_ tool: String, arguments: [String: JSONValue], budget: WorkBudget) async throws
    -> JSONValue
  {
    if arguments["held"] == .bool(true) { await before.hold() }
    if tool == "change" {
      try budget.startWrite()
      if arguments["slow"] == .bool(true) { await during.hold() }
    }
    if case .number(let size)? = arguments["size"] {
      return .string(String(repeating: "a", count: Int(size)))
    }
    if arguments["until-late"] == .bool(true) {
      while true {
        try budget.check()
        try await Task.sleep(for: .milliseconds(5))
      }
    }
    if arguments["wrong"] == .bool(true) { throw PluginArgumentsError("sql is required.") }
    if fails { throw Broken() }
    return .object(["tool": .string(tool)])
  }

  func request(_ method: String, params: [String: JSONValue], budget: WorkBudget) async throws
    -> JSONValue
  {
    if method == "fake/refuse" {
      throw HelperError(.deliveryUnconfirmed, "It may already have been sent.")
    }
    return .string(method)
  }
}

@MainActor
final class PluginServerTests: XCTestCase {
  private static let tools = ["look", "change"].map {
    PluginTool(
      name: $0, title: $0, description: $0, inputSchema: .object(["type": .string("object")]),
      readOnly: $0 == "look", files: $0 == "change" ? "send" : nil)
  }

  private var folder: URL!
  private var ended = 0
  private var clients: [PluginClient] = []
  private var server: PluginServer?

  override func setUp() async throws {
    // Short, because a Unix socket path is.
    folder = URL(fileURLWithPath: "/private/tmp/mp-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    ended = 0
  }

  override func tearDown() async throws {
    for client in clients { client.close() }
    clients = []
    server?.quit()
    server = nil
    try? FileManager.default.removeItem(at: folder)
  }

  private func start(
    _ plugin: FakePlugin = FakePlugin(), idle: TimeInterval = 60, longestCall: TimeInterval = 60,
    stopGrace: TimeInterval = 5
  ) throws {
    let server = PluginServer(
      pluginId: "apple-fake", plugin: plugin, tools: Self.tools, version: "7",
      idleSeconds: idle, longestCall: longestCall, stopGrace: stopGrace, ended: { [weak self] in self?.ended += 1 })
    try server.start(
      socketURL: folder.appendingPathComponent("s.sock"), verifier: PeerVerifier(rule: .sameUser))
    self.server = server
  }

  private func connect() throws -> PluginClient {
    let client = try PluginClient(folder.appendingPathComponent("s.sock"))
    clients.append(client)
    return client
  }

  private func untilEnded() async throws {
    let deadline = ContinuousClock.now + .seconds(5)
    while ended == 0, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
    XCTAssertEqual(ended, 1)
  }

  private func result(_ reply: [String: Any]?) -> [String: Any]? {
    reply?["result"] as? [String: Any]
  }
  private func refusal(_ reply: [String: Any]?) -> [String: String]? {
    XCTAssertEqual(result(reply)?["isError"] as? Bool, true)
    return (result(reply)?["structuredContent"] as? [String: Any])?["error"] as? [String: String]
  }

  func testServesPlainMCP() async throws {
    try start()
    let client = try connect()
    try client.request(1, "initialize", ["protocolVersion": "2025-11-25"])
    let info = result(try await client.next())
    XCTAssertEqual(
      info?["serverInfo"] as? [String: String], ["name": "apple-fake", "version": "7"])
    try client.send(["jsonrpc": "2.0", "method": "notifications/initialized"])
    try client.request("list", "tools/list")
    let listed = try await client.next()
    XCTAssertEqual(listed?["id"] as? String, "list")
    let tools = try XCTUnwrap(result(listed)?["tools"] as? [[String: Any]])
    XCTAssertEqual(tools.map { $0["name"] as? String }, ["look", "change"])
    XCTAssertEqual(
      tools[1]["_meta"] as? [String: String], ["opensteer/files": "send"])
    try client.call(2, "look")
    let called = try await client.next()
    XCTAssertEqual(result(called)?["structuredContent"] as? [String: String], ["tool": "look"])
  }

  func testAPermissionMacOSKeepsOffIsNamedAndNothingRuns() async throws {
    let calendars = FakePermission("calendars", .denied)
    try start(FakePlugin(permissions: [calendars]))
    let client = try connect()
    try client.call(1, "look")
    let refused = refusal(try await client.next())
    XCTAssertEqual(
      refused,
      [
        "code": "permission-required", "message": calendars.sentence, "permission": "calendars",
      ])
  }

  func testEachPermissionIsReportedAndAskedForByItself() async throws {
    let question = Gate()
    try start(
      FakePlugin(permissions: [
        FakePermission("contacts", .requestable, held: question),
        FakePermission("full-disk-access", .denied),
      ]))
    let client = try connect()
    try client.request(1, "opensteer/permissions")
    let before = result(try await client.next())
    XCTAssertEqual(
      before?["permissions"] as? [String: String],
      ["contacts": "requestable", "full-disk-access": "denied"])
    // A question on screen holds up nothing else.
    try client.request(2, "opensteer/permissions/request", ["permission": "contacts"])
    await question.waitUntilHeld()
    try client.request(3, "ping")
    let pinged = try await client.next()
    XCTAssertEqual(pinged?["id"] as? Int, 3)
    await question.open()
    let after = result(try await client.next())
    XCTAssertEqual((after?["permissions"] as? [String: String])?["contacts"], "granted")
    try client.request(4, "opensteer/permissions/request", ["permission": "camera"])
    let unknown = try await client.next()
    XCTAssertNotNil(unknown?["error"])
  }

  func testACallCancelledBeforeItsChangeIsAnsweredAtOnceAndNeverChanges() async throws {
    let plugin = FakePlugin()
    try start(plugin)
    let client = try connect()
    try client.call(1, "change", ["held": true])
    await plugin.before.waitUntilHeld()
    try client.cancel(1)
    let stopped = refusal(try await client.next())
    XCTAssertEqual(
      stopped,
      ["code": "failed", "message": "The call was stopped before anything was changed."])
    await plugin.before.open()
    // The work it had begun is refused its change, and answers nobody twice.
    try client.request(2, "ping")
    let pinged = try await client.next()
    XCTAssertEqual(pinged?["id"] as? Int, 2)
  }

  func testACallCancelledDuringItsChangeSaysHowItEnded() async throws {
    let plugin = FakePlugin()
    try start(plugin)
    let client = try connect()
    try client.call(1, "change", ["slow": true])
    await plugin.during.waitUntilHeld()
    try client.cancel(1)
    await plugin.during.open()
    let finished = try await client.next()
    XCTAssertEqual(result(finished)?["structuredContent"] as? [String: String], ["tool": "change"])
  }

  func testAChangeThatWillNotStopIsUnknown() async throws {
    let plugin = FakePlugin()
    try start(plugin, stopGrace: 0.05)
    let client = try connect()
    try client.call(1, "change", ["slow": true])
    await plugin.during.waitUntilHeld()
    try client.cancel(1)
    let unknown = refusal(try await client.next())
    XCTAssertEqual(unknown?["code"], "outcome-unknown")
    await plugin.during.open()
  }

  func testNothingChangesAfterItsDeadline() async throws {
    let plugin = FakePlugin()
    try start(plugin)
    let client = try connect()
    try client.call(1, "change", ["held": true], deadline: Date().addingTimeInterval(0.1))
    let late = refusal(try await client.next())
    XCTAssertEqual(late?["code"], "failed")
    await plugin.before.open()
    try client.call(2, "change", deadline: Date().addingTimeInterval(-1))
    let past = refusal(try await client.next())
    XCTAssertEqual(past?["code"], "failed")
  }

  func testNoCallOutlivesTheLongestOneWhateverItSays() async throws {
    let plugin = FakePlugin()
    try start(plugin, longestCall: 0.1)
    let client = try connect()
    for deadline in [nil, Date.distantFuture] {
      try client.call(1, "look", ["until-late": true], deadline: deadline)
      let late = refusal(try await client.next())
      XCTAssertEqual(late?["code"], "failed")
    }
    // Neither is still working, or the app would never go.
    try client.request(2, "opensteer/quit")
    try await untilEnded()
  }

  func testAFailureIsUnknownOnlyOnceAChangeBegan() async throws {
    try start(FakePlugin(fails: true))
    let client = try connect()
    try client.call(1, "look")
    let read = refusal(try await client.next())
    XCTAssertEqual(read?["code"], "failed")
    try client.call(2, "change")
    let write = refusal(try await client.next())
    XCTAssertEqual(write?["code"], "outcome-unknown")
  }

  func testWrongArgumentsAreSaidAsThat() async throws {
    try start()
    let client = try connect()
    try client.call(1, "look", ["wrong": true])
    let refused = refusal(try await client.next())
    XCTAssertEqual(refused, ["code": "invalid-arguments", "message": "sql is required."])
  }

  func testAnAnswerTheWireCannotCarryIsSaidAndTheSessionGoesOn() async throws {
    try start()
    let client = try connect()
    try client.call(1, "look", ["size": PluginServer.maxAnswerBytes])
    let tooLarge = refusal(try await client.next())
    XCTAssertEqual(tooLarge?["code"], "failed")
    try client.call(2, "change", ["size": PluginServer.maxAnswerBytes])
    let changed = refusal(try await client.next())
    XCTAssertEqual(changed?["code"], "outcome-unknown")
    try client.request(3, "ping")
    let pinged = try await client.next()
    XCTAssertEqual(pinged?["id"] as? Int, 3)
  }

  func testThePluginsOwnRequestsKeepTheirCodes() async throws {
    try start()
    let client = try connect()
    try client.request(1, "fake/method")
    let answered = try await client.next()
    XCTAssertEqual(answered?["result"] as? String, "fake/method")
    try client.request(2, "fake/refuse")
    let refused = try await client.next()?["error"] as? [String: Any]
    XCTAssertEqual(refused?["data"] as? [String: String], ["code": "delivery-unconfirmed"])
  }

  func testGoesOnlyWithNoSessionAndNoWork() async throws {
    let plugin = FakePlugin()
    try start(plugin, idle: 0.1)
    let client = try connect()
    try client.call(1, "change", ["slow": true])
    await plugin.during.waitUntilHeld()
    client.close()
    try await Task.sleep(for: .milliseconds(300))
    XCTAssertEqual(ended, 0, "a change is under way")
    await plugin.during.open()
    try await untilEnded()
  }

  func testAnOpenSessionKeepsItWhileIdle() async throws {
    try start(idle: 0.05)
    let client = try connect()
    try client.request(1, "ping")
    _ = try await client.next()
    try await Task.sleep(for: .milliseconds(200))
    XCTAssertEqual(ended, 0)
    client.close()
    try await untilEnded()
  }

  func testAskedToQuitItFinishesWhatIsUnderWayAndTakesNoMore() async throws {
    let plugin = FakePlugin()
    try start(plugin)
    let client = try connect()
    try client.call(1, "change", ["slow": true])
    await plugin.during.waitUntilHeld()
    try client.request(2, "opensteer/quit")
    let accepted = try await client.next()
    XCTAssertEqual(accepted?["id"] as? Int, 2)
    try client.call(3, "look")
    let refused = refusal(try await client.next())
    XCTAssertEqual(refused?["code"], "busy")
    XCTAssertEqual(ended, 0)
    await plugin.during.open()
    let finished = try await client.next()
    XCTAssertEqual(finished?["id"] as? Int, 1)
    try await untilEnded()
    let gone = try await client.next()
    XCTAssertNil(gone, "the connection closes behind the last answer")
  }
}

final class PluginAppIdentityTests: XCTestCase {
  func testAnAppLivesInTheFolderOfItsBundleIdentifier() throws {
    let home = URL(fileURLWithPath: "/Users/someone")
    let identity = try XCTUnwrap(
      PluginAppIdentity(bundleIdentifier: "com.opensteer.plugin.apple-calendar", home: home))
    let plugins = "/Users/someone/Library/Application Support/Opensteer/Plugins"
    XCTAssertEqual(identity.id, "apple-calendar")
    XCTAssertEqual(identity.folder.path, "\(plugins)/com.opensteer.plugin.apple-calendar")
    XCTAssertEqual(identity.files.path, "\(plugins)/com.opensteer.plugin.apple-calendar/Files")
    XCTAssertEqual(identity.socket.path, "\(plugins)/apple-calendar.sock")
    XCTAssertNil(PluginAppIdentity(bundleIdentifier: "com.opensteer.plugin."))
    XCTAssertNil(PluginAppIdentity(bundleIdentifier: "com.apple.dt.xctest.tool"))
  }

  /// Whoever starts the app chooses its environment, and Foundation's home folder with it.
  func testTheHomeFolderIsTheOneMacOSHas() throws {
    let before = PluginAppIdentity.systemHome
    let own = getenv("CFFIXED_USER_HOME").map { String(cString: $0) }
    setenv("CFFIXED_USER_HOME", "/tmp", 1)
    defer { if let own { setenv("CFFIXED_USER_HOME", own, 1) } else { unsetenv("CFFIXED_USER_HOME") } }
    XCTAssertEqual(FileManager.default.homeDirectoryForCurrentUser.path, "/tmp")
    XCTAssertEqual(PluginAppIdentity.systemHome, before)
    XCTAssertEqual(
      PluginAppIdentity(bundleIdentifier: "com.opensteer.plugin.apple-calendar")?.home, before)
  }

  func testOnlyFoldersReachedWithoutALinkAreTheApps() throws {
    let files = FileManager.default
    let root = URL(fileURLWithPath: "/private/tmp/mp-\(UUID().uuidString.prefix(8))")
    defer { try? files.removeItem(at: root) }
    let home = root.appendingPathComponent("home")
    let app = try XCTUnwrap(
      PluginAppIdentity(bundleIdentifier: "com.opensteer.plugin.apple-calendar", home: home))
    XCTAssertThrowsError(try app.secureFolders(), "nothing is there")
    try files.createDirectory(
      at: app.folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o755])
    try app.secureFolders()
    let plugins = app.folder.deletingLastPathComponent()
    for folder in [plugins, app.folder] {
      let mode = try files.attributesOfItem(atPath: folder.path)[.posixPermissions] as? Int
      XCTAssertEqual(mode, 0o700)
    }
    // Each in turn is moved away and a link left in its place.
    for folder in [app.folder, plugins, home.appendingPathComponent("Library")] {
      let away = root.appendingPathComponent("away")
      try files.moveItem(at: folder, to: away)
      try files.createSymbolicLink(at: folder, withDestinationURL: away)
      XCTAssertThrowsError(try app.secureFolders(), folder.lastPathComponent)
      try files.removeItem(at: folder)
      try files.moveItem(at: away, to: folder)
    }
  }

  /// The one place that says which Opensteer an app answers.
  func testTheCallerIsOpensteerItselfFromTheFirstReleaseThatRunsOnlyItsOwnCode() throws {
    let text = try XCTUnwrap(
      MacCodeIdentity.requirement(
        teamId: "AAAAAAAAAA", identifiers: ["com.opensteer.opensteer"],
        minimumVersion: PluginAppIdentity.minimumDesktopVersion))
    XCTAssertTrue(
      text.hasSuffix(
        "and (identifier \"com.opensteer.opensteer\") and info [CFBundleShortVersionString] >= \""
          + PluginAppIdentity.minimumDesktopVersion + "\""))
    var requirement: SecRequirement?
    XCTAssertEqual(
      SecRequirementCreateWithString(text as CFString, [], &requirement), errSecSuccess)
  }
}
