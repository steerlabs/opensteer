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
  private var clock = Date()
  private var service: HelperService?
  private var clients: [Client] = []

  override func setUp() async throws {
    // Short, because a Unix socket path is.
    folder = URL(fileURLWithPath: "/tmp/ad-\(UUID().uuidString.prefix(8))")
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

  private let contract = String(repeating: "c", count: 43)

  private func start(
    providers: [String: any DataProvider] = [:], grants: FakeGrants = FakeGrants([:]),
    respond: @escaping PluginMessageHandler = { _, _ in nil }
  ) throws -> HelperService {
    let read = DataOperationContract(contract: contract, effect: .read)
    let service = HelperService(
      plane: DataPlane(
        contracts: providers.mapValues { _ in ["look": read] },
        grants: providers.mapValues { _ in DataAppGrants(read: [.contacts], write: [.contacts]) },
        providers: providers, grantReader: grants),
      imessage: IMessageChannel(
        databasePath: "/nonexistent/messages.db",
        clock: DataClock(timeZone: TimeZone(identifier: "UTC")!), account: { nil },
        outbox: MessagesOutbox(run: { _ in OsascriptOutcome(exitCode: 1) }),
        sendRecords: folder.appendingPathComponent("sends.json")),
      respond: respond, now: { [weak self] in self?.clock ?? Date() },
      terminate: { [weak self] in self?.exits += 1 })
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

  private func look(_ app: String) -> [String: Any] {
    [
      "access": "read", "arguments": [:] as [String: Any], "contract": contract,
      "definitionId": app, "effect": "read", "operation": "look",
    ]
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
    try client.send(1, "data.invoke", look("slow"))
    await slow.waitUntilHeld()
    try client.send(2, "data.status")
    let status = try await client.next()
    XCTAssertEqual(status?["id"] as? Int, 2)
    XCTAssertEqual(
      ((status?["result"] as? [String: Any])?["grants"] as? [String: String])?["contacts"],
      "granted")
    try client.send(3, "data.invoke", look("quick"))
    let answered = try await client.next()
    XCTAssertEqual(answered?["id"] as? Int, 3)
    await slow.open()
    let finished = try await client.next()
    XCTAssertEqual(finished?["id"] as? Int, 1)
    XCTAssertEqual((finished?["result"] as? [String: Any])?["value"] as? String, "slow")
  }

  func testARefusalCarriesItsCodeAndUnknownMethodsAreUnsupported() async throws {
    _ = try start(
      providers: ["app": GatedProvider(gate: Gate(), value: .null)],
      grants: FakeGrants([.contacts: .requestable]))
    let client = try connect()
    try client.send(1, "data.invoke", look("app"))
    let refused = try await client.next()
    XCTAssertEqual(
      refused?["error"] as? [String: String],
      [
        "code": "permission-required",
        "message": "Reading Contacts needs macOS access to Contacts for Opensteer Apple Data.",
      ])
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
    try client.send(1, "data.invoke", look("app"))
    let reply = try await client.next()
    XCTAssertEqual((reply?["error"] as? [String: String])?["code"], "failed")
  }

  func testAPluginMessageReachesTheResponderAndANotificationAnswersNull() async throws {
    _ = try start(respond: { params, _ in
      guard case .object(let message) = params.message, let id = message["id"] else { return nil }
      return .object([
        "id": id, "jsonrpc": .string("2.0"),
        "result": .object([
          "plugin": .string(params.pluginId),
          "scratch": params.scratchDirectory.map(JSONValue.string) ?? .null,
        ]),
      ])
    })
    let client = try connect()
    try client.send(
      1, "plugins.mcp",
      [
        "pluginId": "apple-messages", "scratchDirectory": "/private/run",
        "message": ["jsonrpc": "2.0", "id": "a", "method": "ping"],
      ])
    let reply = try await client.next()
    let message = (reply?["result"] as? [String: Any])?["message"] as? [String: Any]
    XCTAssertEqual(message?["id"] as? String, "a")
    XCTAssertEqual(
      message?["result"] as? [String: String],
      ["plugin": "apple-messages", "scratch": "/private/run"])
    try client.send(
      2, "plugins.mcp",
      [
        "pluginId": "apple-messages",
        "message": ["jsonrpc": "2.0", "method": "notifications/initialized"],
      ])
    let silent = try await client.next()
    XCTAssertTrue((silent?["result"] as? [String: Any])?["message"] is NSNull)
  }

  /// The person has switched Full Disk Access on; the helper goes so that the
  /// next one can read, after the answer and after every call under way.
  func testAFullDiskAccessLookRestartsTheHelperOnceNothingIsUnderWay() async throws {
    let gate = Gate()
    _ = try start(
      providers: ["app": GatedProvider(gate: gate, value: .null)],
      grants: FakeGrants([.contacts: .granted, .fullDiskAccess: .denied]))
    let client = try connect()
    try client.send(1, "data.invoke", look("app"))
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

    try stable.send(2, "data.invoke", look("app"))
    await gate.waitUntilHeld()
    try stable.send(3, "helper.exit")
    let going = try await stable.next()
    XCTAssertEqual((going?["result"] as? [String: Bool]), ["exiting": true])
    try await Task.sleep(for: .milliseconds(50))
    XCTAssertEqual(exits, 0)
    await gate.open()
    try await untilExited()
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
