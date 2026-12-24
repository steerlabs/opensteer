import Darwin
import XCTest
import OpensteerAppleData

@testable import AppleMessagesKit
@testable import MacPluginKit

final class MessagesFilesTests: XCTestCase {
  private struct Fixture {
    let database: URL
    let root: URL
    /// The app's one folder, and the call in it these tests put files in.
    let folder: URL
    let call: URL
    let attachments: URL
    let staging: URL
    let files: MessagesFiles
    init() throws {
      database = try MessagesFixture.create()
      let canonical = try XCTUnwrap(realpath(database.deletingLastPathComponent().path, nil))
      root = URL(fileURLWithPath: String(cString: canonical))
      free(canonical)
      folder = root.appendingPathComponent("Files")
      call = folder.appendingPathComponent(UUID().uuidString)
      attachments = root.appendingPathComponent("Attachments")
      staging = root.appendingPathComponent("staging")
      for url in [folder, call, attachments] {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
      }
      files = MessagesFiles(databasePath: database.path, attachmentRoots: [attachments], stagingRoot: staging, folder: folder)
    }
    func given(_ name: String) -> String { call.appendingPathComponent(name).path }
    func point(_ path: String, name: String? = nil) throws {
      try MessagesFixture.write(database, "UPDATE attachment SET filename = ?, transfer_name = ? WHERE guid = 'att-1'", [.text(path), name.map(MessagesFixture.Value.text) ?? .null])
    }
    func clean() { try? FileManager.default.removeItem(at: root) }
  }

  func testOriginalBytesAndSafeTransferName() throws {
    let fixture = try Fixture()
    defer { fixture.clean() }
    let original = Data((0...255).map(UInt8.init))
    let source = fixture.attachments.appendingPathComponent("photo.HEIC")
    try original.write(to: source)
    try fixture.point(source.path, name: "../../photo.HEIC")
    let result = try fixture.files.export("att-1")
    guard case .object(let value) = result, let file = value["file"]?.stringValue, let name = value["name"]?.stringValue else { return XCTFail() }
    XCTAssertTrue(MessagesFiles.validName(name))
    XCTAssertTrue(file.hasPrefix(fixture.folder.path + "/"))
    XCTAssertTrue(file.hasSuffix("/" + name))
    XCTAssertEqual(value["sizeBytes"], .number(256))
    XCTAssertEqual(value["mediaType"], .string("image/heic"))
    XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: file)), original)
  }

  func testExportsAnAttachmentWhoseNameOnDiskIsLong() throws {
    let fixture = try Fixture()
    defer { fixture.clean() }
    let source = fixture.attachments.appendingPathComponent(String(repeating: "a", count: 246) + ".HEIC")
    try Data("long".utf8).write(to: source)
    try fixture.point(source.path)
    let result = try fixture.files.export("att-1")
    guard case .object(let value) = result, let file = value["file"]?.stringValue else { return XCTFail() }
    XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: file)), Data("long".utf8))
  }

  func testFailedStagingLeavesNoCopies() throws {
    let fixture = try Fixture()
    defer { fixture.clean() }
    try Data("one".utf8).write(to: fixture.call.appendingPathComponent("one"))
    let expired = WorkBudget(requestEnd: Date().addingTimeInterval(-1))
    XCTAssertThrowsError(try fixture.files.stage([fixture.given("one"), fixture.given("one")], budget: expired))
    let left = (try? FileManager.default.contentsOfDirectory(atPath: fixture.staging.path)) ?? []
    XCTAssertEqual(left, [])
  }

  func testAttachmentEscapesAndMissingFile() throws {
    let fixture = try Fixture()
    defer { fixture.clean() }
    let secret = fixture.root.appendingPathComponent("secret")
    try Data("outside".utf8).write(to: secret)
    try FileManager.default.createSymbolicLink(at: fixture.attachments.appendingPathComponent("link"), withDestinationURL: secret)
    try FileManager.default.createSymbolicLink(at: fixture.attachments.appendingPathComponent("directory"), withDestinationURL: fixture.root)
    for path in [fixture.attachments.path + "/../secret", fixture.attachments.path + "/link", fixture.attachments.path + "/directory/secret", fixture.attachments.path + "/absent"] {
      try fixture.point(path)
      XCTAssertThrowsError(try fixture.files.export("att-1")) { error in
        XCTAssertFalse((error as? HelperError)?.message.contains(fixture.root.path) ?? true)
      }
    }
    try fixture.point(fixture.attachments.path + "/absent")
    XCTAssertThrowsError(try fixture.files.export("att-1")) { error in
      XCTAssertTrue((error as? HelperError)?.message.contains("not on this Mac") == true)
    }
  }

  func testScratchAndSendNamesAreConfined() throws {
    let fixture = try Fixture()
    defer { fixture.clean() }
    let source = fixture.call.appendingPathComponent("one")
    try Data("one".utf8).write(to: source)
    try FileManager.default.createSymbolicLink(at: fixture.call.appendingPathComponent("link"), withDestinationURL: source)
    XCTAssertEqual(try fixture.files.stage([source.path]).count, 1)
    let outside = fixture.root.appendingPathComponent("secret")
    try Data("secret".utf8).write(to: outside)
    let nested = fixture.call.appendingPathComponent("nested")
    try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: false)
    try Data("deep".utf8).write(to: nested.appendingPathComponent("deep"))
    let linked = fixture.folder.appendingPathComponent("linked")
    try FileManager.default.createSymbolicLink(at: linked, withDestinationURL: fixture.call)
    for path in [
      "one", "/one", outside.path, "", fixture.call.path, fixture.given("link"),
      fixture.given("missing"), fixture.given("../../secret"), fixture.given("nested/deep"),
      linked.appendingPathComponent("one").path, fixture.folder.path + "-other/x/one",
    ] {
      XCTAssertThrowsError(try fixture.files.stage([path]), path)
    }
    // A folder other people can read is not the one the Runner made.
    try FileManager.default.setAttributes([.posixPermissions: 0o750], ofItemAtPath: fixture.call.path)
    XCTAssertThrowsError(try fixture.files.stage([source.path]))
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: fixture.call.path)
    try FileManager.default.setAttributes([.posixPermissions: 0o750], ofItemAtPath: fixture.folder.path)
    XCTAssertThrowsError(try fixture.files.stage([source.path]))
  }

  /// The app may read what the person's other programs may not, so none of them may point its own
  /// folders there.
  func testAFolderSwappedForALinkIsRefusedWhereverItLeads() throws {
    let files = FileManager.default
    for swapped in ["Files", "the app's own folder"] {
      // Beside the tests: everything in the temporary folder is behind `/var`, a link already.
      let home = Bundle(for: Self.self).bundleURL.deletingLastPathComponent().resolvingLinks()
        .appendingPathComponent("home-\(UUID().uuidString)")
      defer { try? files.removeItem(at: home) }
      let app = try XCTUnwrap(
        PluginAppIdentity(bundleIdentifier: "com.opensteer.plugin.apple-messages", home: home))
      // `Protected/Files/<call>/secret`, as the app's own folder has it.
      let protected = home.appendingPathComponent("Protected")
      let real = protected.appendingPathComponent("Files/\(UUID().uuidString)/secret")
      for folder in [real.deletingLastPathComponent(), app.folder.deletingLastPathComponent()] {
        try files.createDirectory(
          at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      }
      try Data("secret".utf8).write(to: real)
      if swapped == "Files" {
        try files.createDirectory(at: app.folder, withIntermediateDirectories: false)
        try files.createSymbolicLink(
          at: app.files, withDestinationURL: protected.appendingPathComponent("Files"))
      } else {
        try files.createSymbolicLink(at: app.folder, withDestinationURL: protected)
      }
      let named = app.files.appendingPathComponent(
        "\(real.deletingLastPathComponent().lastPathComponent)/secret")
      for path in [named.path, real.path] {
        XCTAssertTrue(files.fileExists(atPath: path))
        XCTAssertThrowsError(
          try AppleMessages.serving(app).files.stage([path]), "\(swapped): \(path)")
      }
    }
  }

  func testStagingPreservesBytesAndPrunesOldCopies() throws {
    let fixture = try Fixture()
    defer { fixture.clean() }
    try Data("one".utf8).write(to: fixture.call.appendingPathComponent("one"))
    let staged = try fixture.files.stage([fixture.given("one"), fixture.given("one")])
    XCTAssertEqual(staged.count, 2)
    XCTAssertNotEqual(staged[0], staged[1])
    XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: staged[0])), Data("one".utf8))
    // The recipient sees the person's own file name.
    XCTAssertEqual(staged.map { URL(fileURLWithPath: $0).lastPathComponent }, ["one", "one"])
    let old = URL(fileURLWithPath: staged[0]).deletingLastPathComponent().deletingLastPathComponent()
    try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-90_000)], ofItemAtPath: old.path)
    let new = try fixture.files.stage([fixture.given("one")])
    XCTAssertFalse(FileManager.default.fileExists(atPath: old.path))
    XCTAssertTrue(FileManager.default.fileExists(atPath: new[0]))
  }

  func testSendStagesAllFilesBeforeTextAndReportsPartialFailure() async throws {
    final class Log: @unchecked Sendable {
      let lock = NSLock()
      var requests: [OsascriptRequest] = []
      func add(_ request: OsascriptRequest) -> Int { lock.withLock { requests.append(request); return requests.count } }
      var all: [OsascriptRequest] { lock.withLock { requests } }
    }
    let fixture = try Fixture()
    defer { fixture.clean() }
    try Data("one".utf8).write(to: fixture.call.appendingPathComponent("one"))
    try Data("two".utf8).write(to: fixture.call.appendingPathComponent("two"))
    let log = Log()
    let messages = AppleMessages.fixture(database: fixture.database.path, files: fixture.files, run: { request in
      let index = log.add(request)
      if index == 1 {
        let dirs = try? FileManager.default.contentsOfDirectory(at: fixture.staging, includingPropertiesForKeys: nil)
        let files = dirs?.first.flatMap { try? FileManager.default.contentsOfDirectory(at: $0, includingPropertiesForKeys: nil) }
        XCTAssertEqual(files?.count, 2)
      }
      if index > 1 {
        XCTAssertEqual(try? Data(contentsOf: URL(fileURLWithPath: request.arguments[1])), Data((index == 2 ? "one" : "two").utf8))
      }
      return index == 3 ? OsascriptOutcome(exitCode: 1, stderr: "(-1728)") : OsascriptOutcome(exitCode: 0)
    })
    let args: [String: JSONValue] = ["to": .object(["address": .string("+15551234567"), "service": .string("sms")]), "text": .string("hello"), "files": .array([.string(fixture.given("one")), .string(fixture.given("two"))])]
    do {
      _ = try await messages.call("send_message", arguments: args, budget: .unlimited)
      XCTFail("The third send must fail")
    } catch { XCTAssertEqual((error as? HelperError)?.code, .outcomeUnknown) }
    XCTAssertEqual(log.all.count, 3)
    guard log.all.count == 3 else { return }
    XCTAssertEqual(log.all[0].arguments, ["+15551234567", "hello"])
    XCTAssertTrue(log.all[1].script.joined().contains("send theFile to participant"))
    XCTAssertTrue(log.all[1].script.joined().contains("service type = SMS"))
    let before = log.all.count
    var invalid = args
    invalid["files"] = .array([.string(fixture.given("one")), .string(fixture.given("missing"))])
    do {
      _ = try await messages.call("send_message", arguments: invalid, budget: .unlimited)
      XCTFail("Missing file must refuse before sending text")
    } catch { XCTAssertEqual((error as? HelperError)?.code, .failed) }
    XCTAssertEqual(log.all.count, before)
  }
}
