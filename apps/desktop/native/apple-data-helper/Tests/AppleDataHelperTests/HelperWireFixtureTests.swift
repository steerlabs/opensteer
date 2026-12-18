@testable import OpensteerAppleData
import Foundation
import XCTest

@testable import AppleDataHelperKit

/// `Tests/Fixtures/apple-data-wire.json`: one realistic body per method and
/// the error envelope, **encoded by the helper's own wire values**, and an
/// answer for every operation of every app it serves.
///
/// The protocol package parses every entry with the matching zod schema, so
/// neither end can change shape alone. Regenerate with:
///
///     OPENSTEER_WRITE_WIRE_FIXTURE=1 swift test --filter HelperWireFixtureTests
final class HelperWireFixtureTests: XCTestCase {
  /// Encoded by `JSONEncoder`, so every number in the file is printed exactly
  /// as the helper prints it on the wire.
  private struct Fixture: Encodable {
    /// Every operation of every app the helper serves: the contract and
    /// effect this build compiled in, and an answer the helper's own rules
    /// wrote, for the protocol package to hold to the catalog.
    let apps: [String: [String: AppOperation]]
    let error: AnyEncodable
    let requests: [String: JSONValue]
    let results: [String: AnyEncodable]
  }

  private struct AppOperation: Encodable {
    let contract: String
    let effect: DataEffect
    let output: AnyEncodable
  }

  /// One answer per operation, from the same rules the providers answer with.
  private static func appOutputs() throws -> [String: [String: any Encodable]] {
    let clock = DataClock(timeZone: TimeZone(identifier: "America/Los_Angeles")!)
    let date = { (text: String) in ISO8601DateFormatter().date(from: text)! }
    let meeting = EventRecord(
      identifier: "6F1E2D3C-4B5A-4978-8695-A4B3C2D1E0F9:0F9E8D7C-6B5A-4938-2716-05F4E3D2C1B0",
      calendarId: "B7A1C2D3-E4F5-4A6B-8C7D-9E0F1A2B3C4D", title: "Design review",
      start: date("2026-10-01T16:00:00Z"), end: date("2026-10-01T17:00:00Z"), allDay: false,
      timeZone: "America/Los_Angeles", location: "Studio", notes: "Bring the prototype.",
      url: "https://meet.example.com/design", recurring: true, status: .confirmed,
      attendees: [
        AttendeeView(
          email: "ada@engines.example", isMe: true, name: "Ada Lovelace", status: .accepted),
        AttendeeView(email: nil, isMe: false, name: "Room 4", status: .unknown),
      ])
    let trip = EventRecord(
      identifier: "A1B2C3D4-E5F6-4789-9ABC-DEF012345678",
      calendarId: "B7A1C2D3-E4F5-4A6B-8C7D-9E0F1A2B3C4D",
      title: "Offsite", start: clock.startOfDay(DataDay(year: 2026, month: 10, day: 2)),
      end: clock.startOfDay(DataDay(year: 2026, month: 10, day: 4)).addingTimeInterval(-1),
      allDay: true, timeZone: nil, location: nil, notes: nil, url: nil, recurring: false,
      status: .tentative, attendees: [])
    let calendars = [
      ContainerView(
        account: "iCloud", id: "B7A1C2D3-E4F5-4A6B-8C7D-9E0F1A2B3C4D", isDefault: true,
        title: "Home", writable: true),
      ContainerView(
        account: nil, id: "0C1D2E3F-4A5B-4C6D-8E7F-9A0B1C2D3E4F", isDefault: false,
        title: "Holidays", writable: false),
    ]
    let reminder = ReminderRecord(
      id: "5D4C3B2A-1908-4F7E-9D6C-5B4A39281706", listId: "7E6D5C4B-3A29-4817-8F6E-5D4C3B2A1908",
      title: "Renew passport", notes: "Photos first", due: .instant(date("2026-10-05T16:00:00Z")),
      priority: 1, completed: false, completedAt: nil, url: nil, recurring: false)
    let done = ReminderRecord(
      id: "9A8B7C6D-5E4F-4321-8765-43210FEDCBA9", listId: "7E6D5C4B-3A29-4817-8F6E-5D4C3B2A1908",
      title: "Book flights", notes: nil, due: .day(DataDay(year: 2026, month: 9, day: 30)),
      priority: 0, completed: true, completedAt: date("2026-09-29T18:30:00Z"),
      url: "https://airline.example.com/booking", recurring: true)
    return [
      "apple-calendar": [
        "list_calendars": CalendarsResult(calendars: calendars),
        "list_events": try CalendarEvents.page(
          [meeting, trip],
          arguments: ListEventsArguments(
            calendarIds: nil, cursor: nil, end: "2026-10-03", limit: 1, query: nil,
            start: "2026-10-01"),
          clock: clock),
        "create_event": EventResult(event: CalendarEvents.view(trip, clock: clock)),
        "update_event": EventResult(event: CalendarEvents.view(meeting, clock: clock)),
        "delete_event": DeletedResult(),
      ],
      "apple-contacts": [
        "search_contacts": try Self.contactsPage()
      ],
      "apple-messages": [
        "export_attachment": JSONValue.object([
          "mediaType": .string("image/heic"), "name": .string("IMG_1234.HEIC"),
          "path": .string("/private/run/exports/IMG_1234.HEIC"), "sizeBytes": .number(1_834_221),
        ]),
        "query_messages": JSONValue.object([
          "columns": .array([.string("guid")]), "rows": .array([.array([.string("msg-1")])]),
          "truncated": .bool(false),
        ]),
        "send_message": JSONValue.object(["accepted": .bool(true)]),
      ],
      "apple-reminders": [
        "list_reminder_lists": ReminderListsResult(
          lists: [
            ContainerView(
              account: "iCloud", id: "7E6D5C4B-3A29-4817-8F6E-5D4C3B2A1908", isDefault: true,
              title: "Reminders", writable: true)
          ]),
        "list_reminders": try Reminders.page(
          [reminder, done],
          arguments: ListRemindersArguments(
            cursor: nil, limit: 1, listIds: nil, query: nil, status: .incomplete),
          clock: clock),
        "create_reminder": ReminderResult(reminder: Reminders.view(reminder, clock: clock)),
        "update_reminder": ReminderResult(reminder: Reminders.view(done, clock: clock)),
        "delete_reminder": DeletedResult(),
      ],
    ]
  }

  private static func contactsPage() throws -> ContactsPage {
    try ContactsSearch.page(
      [
        ContactRecord(
          id: "410FE041-5C4E-48DA-B4DE-04C15EA3DBAC:ABPerson", name: "Ada Lovelace",
          organization: "Analytical Engines",
          emails: [LabeledText(label: "work", value: "ada@engines.example")],
          phones: [LabeledText(label: "mobile", value: "+1 (555) 123-4567")],
          birthday: DateComponents(year: 1815, month: 12, day: 10)),
        ContactRecord(
          id: "8E6B1F2A-0B9C-4B8D-9E2F-3A4B5C6D7E8F:ABPerson", name: nil,
          organization: "Acme Plumbing", emails: [], phones: [], birthday: nil),
      ],
      // Both, so the page shows a contact with nothing recorded and the end
      // of a listing, each written as null.
      arguments: ContactsSearchArguments(cursor: nil, limit: 2, query: nil))
  }

  /// Every compiled operation has its answer here, so an operation added to
  /// the catalog cannot reach the helper without one.
  private static func apps() throws -> [String: [String: AppOperation]] {
    let outputs = try appOutputs()
    var apps: [String: [String: AppOperation]] = [:]
    for (definitionId, operations) in DataContracts.operations {
      for (name, compiled) in operations {
        let output = try XCTUnwrap(
          outputs[definitionId]?[name], "\(definitionId).\(name) needs an answer in the fixture")
        apps[definitionId, default: [:]][name] = AppOperation(
          contract: compiled.contract, effect: compiled.effect, output: AnyEncodable(output))
      }
    }
    return apps
  }

  private static func fixture() throws -> Fixture {
    let dataResults: [String: any Encodable] = [
      "data.status": DataStatusResult(
        grants: DataGrants(
          automation: .unknown, calendars: .requestable, contacts: .granted,
          fullDiskAccess: .denied, reminders: .denied)),
      "data.request": DataStatusResult(
        grants: DataGrants(
          automation: .granted, calendars: .granted, contacts: .granted,
          fullDiskAccess: .granted, reminders: .denied)),
      // A real page, written by the search the helper runs, so the protocol
      // package can hold it to the catalog's output schema too.
      "data.invoke": DataInvokeResult(value: try JSONValue(encoding: try contactsPage())),
    ]

    let channelResults: [String: any Encodable] = [
      "imessage.account": IMessageAccountResult(
        account: IMessageAccount(
          handle: "bot@example.com", id: "A1B2C3D4-0000-4000-8000-000000000001"),
        end: IMessagePosition(guid: "8C5A1E2F-3B4D-4E6F-8A9B-0C1D2E3F4A5B", rowId: 4_182)),
      "imessage.poll": IMessagePoll(
        account: .current, claim: .held, cursor: .valid,
        rows: [
          IMessageRow(
            guid: "1F2E3D4C-5B6A-4798-8A7B-6C5D4E3F2A1B",
            message: IMessageInbound(
              handle: "+15551230000", sentAt: "2026-09-22T10:00:00Z", text: "What's on today?"),
            rowId: 4_183),
          IMessageRow(guid: "2A3B4C5D-6E7F-4801-9A2B-3C4D5E6F7A8B", message: nil, rowId: 4_184),
        ]),
      "imessage.send": IMessageReceipt(
        key: "cdl_01J9Z6Q0Y2E8C9T8Q5V6X7W8Z0", sentAt: "2026-09-22T10:00:05Z"),
    ]
    let otherResults: [String: any Encodable] = [
      "plugins.mcp": PluginsMcpResult(
        message: .object([
          "jsonrpc": .string("2.0"), "id": .number(1), "result": .object([:]),
        ])),
      "helper.exit": HelperExitResult(exiting: true),
    ]
    return Fixture(
      apps: try apps(),
      error: AnyEncodable(
        HelperResponse.failure(
          id: 7,
          error: HelperError(.permissionRequired, DataPlane.permissionSentence(.contacts)))),
      requests: requests(),
      results: dataResults.merging(channelResults) { current, _ in current }
        .merging(otherResults) { current, _ in current }.mapValues { AnyEncodable($0) })
  }

  /// The requests the desktop sends: the test below reads each with the
  /// helper's own parameter types, and the protocol package with its schema.
  private static func requests() -> [String: JSONValue] {
    [
      "data.request": .object([
        "id": .number(9),
        "method": .string("data.request"),
        "params": .object(["grant": .string("contacts")]),
      ]),
      "data.invoke": .object([
        "id": .number(10),
        "method": .string("data.invoke"),
        "timeoutMs": .number(20_000),
        "params": .object([
          "access": .string("read"),
          "arguments": .object(["limit": .number(5), "query": .string("Ada")]),
          "contract": .string(
            DataContracts.operations["apple-contacts"]?["search_contacts"]?.contract ?? ""),
          "definitionId": .string("apple-contacts"),
          "effect": .string("read"),
          "operation": .string("search_contacts"),
        ]),
      ]),
      "imessage.poll": .object([
        "id": .number(11),
        "method": .string("imessage.poll"),
        "timeoutMs": .number(15_000),
        "params": .object([
          "accountId": .string("A1B2C3D4-0000-4000-8000-000000000001"),
          "after": .object([
            "guid": .string("8C5A1E2F-3B4D-4E6F-8A9B-0C1D2E3F4A5B"), "rowId": .number(4_182),
          ]),
          "limit": .number(100),
          "owner": .string("cha_01J9Z6Q0Y2E8C9T8Q5V6X7W8Y9"),
        ]),
      ]),
      "imessage.send": .object([
        "id": .number(12),
        "method": .string("imessage.send"),
        "timeoutMs": .number(30_000),
        "params": .object([
          "accountId": .string("A1B2C3D4-0000-4000-8000-000000000001"),
          "key": .string("cdl_01J9Z6Q0Y2E8C9T8Q5V6X7W8Z0"),
          "owner": .string("cha_01J9Z6Q0Y2E8C9T8Q5V6X7W8Y9"),
          "text": .string("On it."),
          "to": .string("+15551230000"),
        ]),
      ]),
      "plugins.mcp": .object([
        "id": .number(13),
        "method": .string("plugins.mcp"),
        "timeoutMs": .number(30_000),
        "params": .object([
          "message": .object([
            "jsonrpc": .string("2.0"), "id": .number(2), "method": .string("tools/call"),
            "params": .object([
              "name": .string("export_attachment"),
              "arguments": .object(["attachmentId": .string("att-1")]),
            ]),
          ]),
          "pluginId": .string("apple-messages"),
          "scratchDirectory": .string("/private/run/exports"),
        ]),
      ]),
    ]
  }

  func testTheHelperReadsEveryFixtureRequest() throws {
    for (method, body) in Self.requests() {
      let request = try HelperRequest.decode(JSONCoding.encoder.encode(body))
      XCTAssertEqual(request.method, method)
      switch method {
      case "data.request":
        XCTAssertEqual(try request.decodeParams(DataRequestParams.self).grant, .contacts)
        XCTAssertNil(request.timeoutMs)
      case "data.invoke":
        let params = try request.decodeParams(DataInvokeParams.self)
        XCTAssertEqual(params.definitionId, "apple-contacts")
        XCTAssertEqual(params.access, .read)
        XCTAssertEqual(params.effect, .read)
        XCTAssertEqual(
          try JSONValue.object(params.arguments).decoded(as: ContactsSearchArguments.self),
          ContactsSearchArguments(cursor: nil, limit: 5, query: "Ada"))
      case "imessage.poll":
        let params = try request.decodeParams(IMessagePollParams.self)
        XCTAssertEqual(
          params.after,
          IMessagePosition(guid: "8C5A1E2F-3B4D-4E6F-8A9B-0C1D2E3F4A5B", rowId: 4_182))
        XCTAssertEqual(params.limit, 100)
      case "imessage.send":
        let params = try request.decodeParams(IMessageSendParams.self)
        XCTAssertEqual(params.key, "cdl_01J9Z6Q0Y2E8C9T8Q5V6X7W8Z0")
        XCTAssertEqual(params.to, "+15551230000")
      case "plugins.mcp":
        let params = try request.decodeParams(PluginsMcpParams.self)
        XCTAssertEqual(params.pluginId, "apple-messages")
        XCTAssertEqual(params.scratchDirectory, "/private/run/exports")
      default:
        XCTFail("Unexpected request \(method).")
      }
    }
  }

  func testTheWireFixtureMatchesWhatTheHelperEncodes() throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    let text = String(decoding: try encoder.encode(try Self.fixture()), as: UTF8.self) + "\n"
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent("Fixtures/apple-data-wire.json")
    if ProcessInfo.processInfo.environment["OPENSTEER_WRITE_WIRE_FIXTURE"] != nil {
      try FileManager.default.createDirectory(
        at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      try text.write(to: url, atomically: true, encoding: .utf8)
    }
    XCTAssertEqual(
      try String(contentsOf: url, encoding: .utf8), text,
      "Tests/Fixtures/apple-data-wire.json is out of date. Regenerate it with "
        + "OPENSTEER_WRITE_WIRE_FIXTURE=1 swift test --filter HelperWireFixtureTests")
  }
}
