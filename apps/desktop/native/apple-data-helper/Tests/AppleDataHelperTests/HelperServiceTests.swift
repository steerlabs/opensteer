import Darwin
import Foundation
import MacOSSigning
import OpensteerAppleData
import XCTest

@testable import AppleDataHelperKit

/// Waits until a test opens it.
private actor Gate {
  private var opened = false
  private var reached = false
  private var held: [CheckedContinuation<Void, Never>] = []
  private var arrivals: [CheckedContinuation<Void, Never>] = []

  func hold() async {
    reached = true
    for arrival in arrivals { arrival.resume() }
    arrivals = []
    if !opened { await withCheckedContinuation { held.append($0) } }
  }
  func waitUntilHeld() async {
    if !reached { await withCheckedContinuation { arrivals.append($0) } }
  }
  func open() {
    opened = true
    for waiter in held { waiter.resume() }
    held = []
  }
}

private struct GatedProvider: DataProvider {
  let gate: Gate
  let value: JSONValue
  func invoke(
    operation: String, arguments: [String: JSONValue], budget: WorkBudget
  ) async throws -> JSONValue {
    await gate.hold()
    return value
  }
}

/// Answers with what it was asked, and the folder it was lent.
private struct EchoProvider: DataProvider {
  func invoke(
    operation: String, arguments: [String: JSONValue], budget: WorkBudget
  ) async throws -> JSONValue {
    .object(arguments)
  }
  func invoke(
    operation: String, arguments: [String: JSONValue], scratchDirectory: String?, budget: WorkBudget
  ) async throws -> JSONValue {
    var answer = arguments
    answer["scratch"] = scratchDirectory.map(JSONValue.string)
    return .object(answer)
  }
}

private final class ByteCount: @unchecked Sendable {
  private let lock = NSLock()
  private var bytes = 0
  func add(_ count: Int) { lock.withLock { bytes += count } }
  var value: Int { lock.withLock { bytes } }
}

@MainActor
private final class Client {
  private var descriptor: Int32
  private var decoder = FrameDecoder(maxBytes: HelperService.maxFrameBytes)

  init(_ url: URL) throws {
    descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(url.path.utf8)) }
    let result = withUnsafePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    guard result == 0 else { throw Failure.connect }
    _ = fcntl(descriptor, F_SETFL, O_NONBLOCK)
    var one: Int32 = 1
    setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
  }

  /// Counts what arrives on another thread, beginning only after `delay`.
  func count(after delay: TimeInterval) -> ByteCount {
    let total = ByteCount()
    _ = fcntl(descriptor, F_SETFL, 0)
    Thread.detachNewThread { [descriptor] in
      Thread.sleep(forTimeInterval: delay)
      var bytes = [UInt8](repeating: 0, count: 65_536)
      while true {
        let count = Darwin.read(descriptor, &bytes, bytes.count)
        guard count > 0 else { return }
        total.add(count)
      }
    }
    return total
  }

  func close() {
    if descriptor >= 0 { Darwin.close(descriptor) }
    descriptor = -1
  }

  func send(_ id: Int, _ method: String, _ params: [String: Any] = [:]) throws {
    try send(raw: JSONSerialization.data(
      withJSONObject: ["id": id, "method": method, "params": params, "timeoutMs": 5_000]))
  }

  func send(raw: Data) throws {
    let framed = try Frame.encode(raw, maxBytes: HelperService.maxFrameBytes)
    let written = framed.withUnsafeBytes { Darwin.write(descriptor, $0.baseAddress, $0.count) }
    XCTAssertEqual(written, framed.count)
  }

  /// The next reply, or nil once the helper closed the connection.
  func next() async throws -> [String: Any]? {
    let deadline = ContinuousClock.now + .seconds(5)
    while ContinuousClock.now < deadline {
      if let frame = try decoder.next() {
        return try XCTUnwrap(JSONSerialization.jsonObject(with: frame) as? [String: Any])
      }
      var bytes = [UInt8](repeating: 0, count: 65_536)
      let count = Darwin.read(descriptor, &bytes, bytes.count)
      if count > 0 { decoder.append(Data(bytes.prefix(count))) }
      if count == 0 { return nil }
      if count < 0 { try await Task.sleep(for: .milliseconds(2)) }
    }
    throw Failure.timeout
  }

  enum Failure: Error { case connect, timeout }
}

/// The helper over its real socket, with every grant and app faked.
@MainActor
final class HelperServiceTests: XCTestCase {
  private var folder: URL!
  private var exits = 0
  private var onExit: () -> Void = {}
  private var clock = Date()
  private var service: HelperService?
  private var clients: [Client] = []

  override func setUp() async throws {
    // Short, because a Unix socket path is.
    // Spelled without its symlink, which the helper refuses in a lent folder.
    folder = URL(fileURLWithPath: "/private/tmp/ad-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    exits = 0
  }

  override func tearDown() async throws {
    for client in clients { client.close() }
    clients = []
    service?.stop()
    service = nil
    try? FileManager.default.removeItem(at: folder)
  }

  private func start(
    providers: [String: any DataProvider] = [:], grants: FakeGrants = FakeGrants([:])
  ) throws -> HelperService {
    let service = HelperService(
      plane: DataPlane(
        tools: providers.mapValues { _ in
          [
            PluginTool(
              name: "look", title: "Look", description: "Look at it.",
              inputSchema: .object(["type": .string("object")]), readOnly: true)
          ]
        },
        grants: providers.mapValues { _ in DataAppGrants(read: [.contacts], write: [.contacts]) },
        providers: providers, grantReader: grants),
      imessage: IMessageChannel(
        databasePath: "/nonexistent/messages.db",
        clock: DataClock(timeZone: TimeZone(identifier: "UTC")!), account: { nil },
        outbox: MessagesOutbox(run: { _ in OsascriptOutcome(exitCode: 1) }),
        sendRecords: folder.appendingPathComponent("sends.json")),
      version: "1.2.3", now: { [weak self] in self?.clock ?? Date() },
      terminate: { [weak self] in
        self?.exits += 1
        self?.onExit()
      })
    try service.start(
      socketURL: folder.appendingPathComponent("ipc.sock"), verifier: PeerVerifier(rule: .sameUser))
    self.service = service
    return service
  }

  private func connect() throws -> Client {
    let client = try Client(folder.appendingPathComponent("ipc.sock"))
    clients.append(client)
    return client
  }

  /// One call of an app's `look` tool, as the Home sends it through `plugins.mcp`.
  private func look(_ app: String) -> [String: Any] {
    [
      "pluginId": app,
      "message": [
        "jsonrpc": "2.0", "id": "look", "method": "tools/call",
        "params": ["name": "look", "arguments": [:] as [String: Any]] as [String: Any],
      ] as [String: Any],
    ]
  }

  /// What a `look` call answered with, when it answered with a result.
  private func looked(_ reply: [String: Any]?) -> Any? {
    let message = (reply?["result"] as? [String: Any])?["message"] as? [String: Any]
    return (message?["result"] as? [String: Any])?["structuredContent"]
  }

  private func untilExited(_ count: Int = 1) async throws {
    let deadline = ContinuousClock.now + .seconds(5)
    while exits < count, ContinuousClock.now < deadline {
      try await Task.sleep(for: .milliseconds(5))
    }
    XCTAssertEqual(exits, count)
  }

  /// macOS may hold one app's answer for as long as the person takes; nothing
  /// else waits behind it.
  func testEachAppIsItsOwnLane() async throws {
    let slow = Gate()
    let quick = Gate()
    await quick.open()
    _ = try start(
      providers: [
        "slow": GatedProvider(gate: slow, value: .string("slow")),
        "quick": GatedProvider(gate: quick, value: .string("quick")),
      ],
      grants: FakeGrants([.contacts: .granted]))
    let client = try connect()
    try client.send(1, "plugins.mcp", look("slow"))
    await slow.waitUntilHeld()
    try client.send(2, "data.status")
    let status = try await client.next()
    XCTAssertEqual(status?["id"] as? Int, 2)
    XCTAssertEqual(
      ((status?["result"] as? [String: Any])?["grants"] as? [String: String])?["contacts"],
      "granted")
    try client.send(3, "plugins.mcp", look("quick"))
    let answered = try await client.next()
    XCTAssertEqual(answered?["id"] as? Int, 3)
    await slow.open()
    let finished = try await client.next()
    XCTAssertEqual(finished?["id"] as? Int, 1)
    XCTAssertEqual(looked(finished) as? String, "slow")
  }

  /// `data.invoke` went with the Homes that used it: a plugin is reached only through MCP.
  func testUnknownMethodsAreUnsupportedAndInvokeIsGone() async throws {
    _ = try start(
      providers: ["app": GatedProvider(gate: Gate(), value: .null)],
      grants: FakeGrants([.contacts: .granted]))
    let client = try connect()
    try client.send(
      1, "data.invoke",
      [
        "access": "read", "arguments": [:] as [String: Any],
        "contract": String(repeating: "c", count: 43), "definitionId": "app", "effect": "read",
        "operation": "look",
      ])
    let refused = try await client.next()
    XCTAssertEqual(
      refused?["error"] as? [String: String],
      ["code": "unsupported", "message": "This helper has no data.invoke."])
    try client.send(2, "session.open")
    let unknown = try await client.next()
    XCTAssertEqual((unknown?["error"] as? [String: String])?["code"], "unsupported")
    try client.send(3, "data.request", ["grant": "everything"])
    let malformed = try await client.next()
    XCTAssertEqual((malformed?["error"] as? [String: String])?["code"], "failed")
  }

  func testAFrameThatIsNoRequestClosesItsConnection() async throws {
    _ = try start()
    let client = try connect()
    try client.send(raw: Data(#"{"hello":true}"#.utf8))
    let reply = try await client.next()
    XCTAssertNil(reply)
  }

  /// An answer too large for the wire is said as one, not a dropped connection.
  func testAnAnswerTooLargeForTheWireIsARefusal() async throws {
    let gate = Gate()
    await gate.open()
    _ = try start(
      providers: [
        "app": GatedProvider(
          gate: gate, value: .string(String(repeating: "x", count: HelperService.maxFrameBytes)))
      ],
      grants: FakeGrants([.contacts: .granted]))
    let client = try connect()
    try client.send(1, "plugins.mcp", look("app"))
    let reply = try await client.next()
    XCTAssertEqual((reply?["error"] as? [String: String])?["code"], "failed")
  }

  private func mcp(
    _ client: Client, _ id: Int, _ plugin: String, _ method: String, _ params: [String: Any]? = nil,
    scratch: String? = nil
  ) async throws -> [String: Any] {
    var message: [String: Any] = ["jsonrpc": "2.0", "id": "m\(id)", "method": method]
    message["params"] = params
    var request: [String: Any] = ["pluginId": plugin, "message": message]
    request["scratchDirectory"] = scratch
    try client.send(id, "plugins.mcp", request)
    let reply = try await client.next()
    XCTAssertEqual(reply?["id"] as? Int, id)
    let answer = try XCTUnwrap((reply?["result"] as? [String: Any])?["message"] as? [String: Any])
    XCTAssertEqual(answer["id"] as? String, "m\(id)")
    return answer
  }

  /// A plugin's whole session as a Home holds one: greeting, tools, a call and
  /// the files it names.
  func testAPluginSessionListsItsToolsAndCallsThem() async throws {
    _ = try start(
      providers: ["apple-messages": EchoProvider()],
      grants: FakeGrants([.contacts: .granted]))
    let client = try connect()
    let hello = try await mcp(
      client, 1, "apple-messages", "initialize",
      ["protocolVersion": "2025-06-18", "capabilities": [:] as [String: Any]])
    let greeting = try XCTUnwrap(hello["result"] as? [String: Any])
    XCTAssertEqual(
      greeting["serverInfo"] as? [String: String], ["name": "apple-messages", "version": "1.2.3"])

    try client.send(
      2, "plugins.mcp",
      [
        "pluginId": "apple-messages",
        "message": ["jsonrpc": "2.0", "method": "notifications/initialized"],
      ])
    let silent = try await client.next()
    XCTAssertTrue((silent?["result"] as? [String: Any])?["message"] is NSNull)

    let listed = try await mcp(client, 3, "apple-messages", "tools/list")
    let tools = try XCTUnwrap((listed["result"] as? [String: Any])?["tools"] as? [[String: Any]])
    XCTAssertEqual(tools.map { $0["name"] as? String }, ["look"])

    let scratch = folder.appendingPathComponent("run")
    try FileManager.default.createDirectory(
      at: scratch, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let called = try await mcp(
      client, 4, "apple-messages", "tools/call",
      ["name": "look", "arguments": ["q": "tea"]], scratch: scratch.path)
    let result = try XCTUnwrap(called["result"] as? [String: Any])
    XCTAssertNil(result["isError"])
    XCTAssertEqual(
      result["structuredContent"] as? [String: String], ["q": "tea", "scratch": scratch.path])
  }

  func testAMissingGrantIsAToolResultAndAnUnknownPluginAProtocolError() async throws {
    _ = try start(
      providers: ["apple-contacts": EchoProvider()],
      grants: FakeGrants([.contacts: .requestable]))
    let client = try connect()
    let refused = try await mcp(client, 1, "apple-contacts", "tools/call", ["name": "look"])
    let result = try XCTUnwrap(refused["result"] as? [String: Any])
    XCTAssertEqual(result["isError"] as? Bool, true)
    XCTAssertEqual(
      (result["structuredContent"] as? [String: Any])?["error"] as? [String: String],
      [
        "code": "permission-required",
        "message": "Reading Contacts needs macOS access to Contacts for Opensteer Apple Data.",
      ])
    let unknown = try await mcp(client, 2, "spotify", "tools/list")
    XCTAssertEqual((unknown["error"] as? [String: Any])?["code"] as? Int, -32602)
  }

  /// Every app the helper lists tools for is one its data plane holds to its grants.
  func testEveryBuiltinPluginHasItsGrants() {
    XCTAssertEqual(
      Set(BuiltinPlugins.standardTools.keys),
      ["apple-calendar", "apple-contacts", "apple-messages", "apple-reminders"])
    XCTAssertEqual(Set(DataPlane.standardGrants.keys), Set(BuiltinPlugins.standardTools.keys))
    XCTAssertEqual(DataPlane.standard().tools, BuiltinPlugins.standardTools)
  }

  /// The person has switched Full Disk Access on; the helper goes so that the
  /// next one can read, after the answer and after every call under way.
  func testAFullDiskAccessLookRestartsTheHelperOnceNothingIsUnderWay() async throws {
    let gate = Gate()
    _ = try start(
      providers: ["app": GatedProvider(gate: gate, value: .null)],
      grants: FakeGrants([.contacts: .granted, .fullDiskAccess: .denied]))
    let client = try connect()
    try client.send(1, "plugins.mcp", look("app"))
    await gate.waitUntilHeld()
    try client.send(2, "data.request", ["grant": "full-disk-access"])
    let answer = try await client.next()
    XCTAssertEqual(answer?["id"] as? Int, 2)
    try await Task.sleep(for: .seconds(HelperService.restartDelay + 0.2))
    XCTAssertEqual(exits, 0)
    await gate.open()
    let finished = try await client.next()
    XCTAssertEqual(finished?["id"] as? Int, 1)
    try await untilExited()
    let closed = try await client.next()
    XCTAssertNil(closed)
  }

  func testAGrantAlreadyHeldRestartsNothing() async throws {
    _ = try start(grants: FakeGrants([.fullDiskAccess: .granted]))
    let client = try connect()
    try client.send(1, "data.request", ["grant": "full-disk-access"])
    _ = try await client.next()
    try await Task.sleep(for: .seconds(HelperService.restartDelay + 0.2))
    XCTAssertEqual(exits, 0)
  }

  /// Stable and Beta share one helper: it stays for the one still running, and
  /// a call under way ends before the process does.
  func testTheLastDesktopToQuitEndsTheHelper() async throws {
    let gate = Gate()
    _ = try start(
      providers: ["app": GatedProvider(gate: gate, value: .null)],
      grants: FakeGrants([.contacts: .granted]))
    let stable = try connect()
    let beta = try connect()
    try stable.send(1, "data.status")
    _ = try await stable.next()
    try beta.send(1, "helper.exit")
    let staying = try await beta.next()
    XCTAssertEqual((staying?["result"] as? [String: Bool]), ["exiting": false])
    beta.close()

    try stable.send(2, "plugins.mcp", look("app"))
    await gate.waitUntilHeld()
    try stable.send(3, "helper.exit")
    let going = try await stable.next()
    XCTAssertEqual((going?["result"] as? [String: Bool]), ["exiting": true])
    try await Task.sleep(for: .milliseconds(50))
    XCTAssertEqual(exits, 0)
    await gate.open()
    try await untilExited()
  }

  /// The process ends with its queues, so it stays until the desktop has taken the last answer,
  /// here one far larger than the socket holds.
  func testTheLastAnswerIsWrittenBeforeTheProcessEnds() async throws {
    let size = 3 * 1_024 * 1_024
    let gate = Gate()
    _ = try start(
      providers: ["app": GatedProvider(gate: gate, value: .string(String(repeating: "x", count: size)))],
      grants: FakeGrants([.contacts: .granted]))
    let client = try connect()
    try client.send(1, "plugins.mcp", look("app"))
    await gate.waitUntilHeld()
    try client.send(2, "helper.exit")
    _ = try await client.next()
    let received = client.count(after: 0.2)
    var atExit = 0
    onExit = { atExit = received.value }
    await gate.open()
    try await untilExited()
    // What is in the socket itself outlives the process.
    XCTAssertGreaterThan(atExit, size - 256 * 1_024)
  }

  func testAnIdleHelperQuitsAndAConnectedOneDoesNot() async throws {
    let service = try start()
    let client = try connect()
    try client.send(1, "data.status")
    _ = try await client.next()
    service.tick()
    clock += HelperService.idleTimeout + 1
    service.tick()
    XCTAssertEqual(exits, 0)
    client.close()
    try await Task.sleep(for: .milliseconds(50))
    service.tick()
    clock += HelperService.idleTimeout + 1
    service.tick()
    XCTAssertEqual(exits, 1)
  }

  /// A desktop that launched a fresh instance removed this one's socket.
  func testAnInstanceWhoseSocketWasTakenQuits() async throws {
    let service = try start()
    let client = try connect()
    try client.send(1, "data.status")
    _ = try await client.next()
    try FileManager.default.removeItem(at: folder.appendingPathComponent("ipc.sock"))
    service.tick()
    XCTAssertEqual(exits, 1)
  }
}
