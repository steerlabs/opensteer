import Foundation
import MacPluginKit
import OpensteerAppleData
import XCTest

@testable import AppleMessagesKit

/// `Tests/Fixtures/messages-wire.json`: what the chat channel asks this app, what it answers, and
/// what its tools answer, **encoded by the app's own types**. The repository's tests read each with
/// the schema the Runner or the tool promises, so neither end can change shape alone. Regenerate
/// with:
///
///     OPENSTEER_WRITE_WIRE_FIXTURE=1 swift test --filter MessagesWireTests
final class MessagesWireTests: XCTestCase {
  private struct Fixture: Encodable {
    let requests: [String: JSONValue]
    let results: [String: AnyEncodable]
    var tools: [String: JSONValue] = [:]
  }

  private static let fixture = Fixture(
    requests: [
      "imessage/account": .object([:]),
      "imessage/poll": .object([
        "accountId": .string("A1B2C3D4-0000-4000-8000-000000000001"),
        "after": .object([
          "guid": .string("8C5A1E2F-3B4D-4E6F-8A9B-0C1D2E3F4A5B"), "rowId": .number(4_182),
        ]),
        "limit": .number(100),
        "owner": .string("cha_01J9Z6Q0Y2E8C9T8Q5V6X7W8Y9"),
      ]),
      "imessage/send": .object([
        "accountId": .string("A1B2C3D4-0000-4000-8000-000000000001"),
        "key": .string("cdl_01J9Z6Q0Y2E8C9T8Q5V6X7W8Z0"),
        "owner": .string("cha_01J9Z6Q0Y2E8C9T8Q5V6X7W8Y9"),
        "text": .string("On it."),
        "to": .string("+15551230000"),
      ]),
    ],
    results: [
      "imessage/account": AnyEncodable(
        IMessageAccountResult(
          account: IMessageAccount(
            handle: "bot@example.com", id: "A1B2C3D4-0000-4000-8000-000000000001"),
          end: IMessagePosition(guid: "8C5A1E2F-3B4D-4E6F-8A9B-0C1D2E3F4A5B", rowId: 4_182))),
      "imessage/poll": AnyEncodable(
        IMessagePoll(
          account: .current, claim: .held, cursor: .valid,
          rows: [
            IMessageRow(
              guid: "1F2E3D4C-5B6A-4798-8A7B-6C5D4E3F2A1B",
              message: IMessageInbound(
                handle: "+15551230000", sentAt: "2026-09-22T10:00:00Z", text: "What's on today?"),
              rowId: 4_183),
            IMessageRow(guid: "2A3B4C5D-6E7F-4801-9A2B-3C4D5E6F7A8B", message: nil, rowId: 4_184),
          ])),
      "imessage/send": AnyEncodable(
        IMessageReceipt(key: "cdl_01J9Z6Q0Y2E8C9T8Q5V6X7W8Z0", sentAt: "2026-09-22T10:00:05Z")),
    ])

  func testTheFixtureIsWhatThisAppWrites() async throws {
    let database = try MessagesFixture.create()
    defer { try? FileManager.default.removeItem(at: database.deletingLastPathComponent()) }
    let messages = AppleMessages.fixture(database: database.path)
    var fixture = Self.fixture
    for (tool, arguments) in [
      "query_messages": [
        "sql": JSONValue.string(
          "SELECT guid, message_time(date) AS sent FROM message ORDER BY ROWID LIMIT 2")
      ],
      "send_message": [
        "text": .string("On it."), "to": .object(["address": .string("+15551230000")]),
      ],
    ] {
      fixture.tools[tool] = try await messages.call(
        tool, arguments: arguments, budget: .unlimited)
    }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    let text = String(decoding: try encoder.encode(fixture), as: UTF8.self) + "\n"
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent("Fixtures/messages-wire.json")
    if ProcessInfo.processInfo.environment["OPENSTEER_WRITE_WIRE_FIXTURE"] != nil {
      try FileManager.default.createDirectory(
        at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      try text.write(to: url, atomically: true, encoding: .utf8)
    }
    XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), text)
  }

  func testThisAppReadsEveryRequestInTheFixture() async throws {
    let database = try MessagesFixture.create()
    let folder = database.deletingLastPathComponent()
    defer { try? FileManager.default.removeItem(at: folder) }
    let messages = AppleMessages.fixture(
      database: database.path, sendRecords: folder.appendingPathComponent("sends.json"))
    for (method, params) in Self.fixture.requests {
      guard case .object(let params) = params else { return XCTFail(method) }
      do {
        let answer = try await messages.request(method, params: params, budget: .unlimited)
        guard case .object = answer else { return XCTFail(method) }
      } catch let error as HelperError {
        // The fixture's account is not the one this Messages has, which only a send refuses.
        XCTAssertEqual(method, "imessage/send")
        XCTAssertTrue(error.message.contains("a different Apple account"), error.message)
      }
    }
    do {
      _ = try await messages.request("imessage/delete", params: [:], budget: .unlimited)
      XCTFail("an unknown method was answered")
    } catch let error as HelperError { XCTAssertEqual(error.code, .unsupported) }
  }
}
