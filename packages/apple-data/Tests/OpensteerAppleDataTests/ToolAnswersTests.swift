@testable import OpensteerAppleData
import Foundation
import XCTest

/// `Tests/Fixtures/tool-answers.json`: an answer for every shared tool, written by the same rules
/// the providers answer with. `tests/apple-data-plugin-tools.test.ts` holds each to the tool's
/// output schema, so neither can change shape alone. Regenerate with:
///
///     OPENSTEER_WRITE_WIRE_FIXTURE=1 swift test --filter ToolAnswersTests
final class ToolAnswersTests: XCTestCase {
  private static func answers() throws -> [String: [String: any Encodable]] {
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

  func testTheFixtureHasWhatEveryToolAnswers() throws {
    let answers = try Self.answers()
    XCTAssertEqual(
      answers.mapValues { Set($0.keys) },
      PluginTools.shared.mapValues { Set($0.map(\.name)) },
      "every tool needs an answer here")
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    let encoded = try encoder.encode(answers.mapValues { $0.mapValues { AnyEncodable($0) } })
    let text = String(decoding: encoded, as: UTF8.self) + "\n"
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent("Fixtures/tool-answers.json")
    if ProcessInfo.processInfo.environment["OPENSTEER_WRITE_WIRE_FIXTURE"] != nil {
      try FileManager.default.createDirectory(
        at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      try text.write(to: url, atomically: true, encoding: .utf8)
    }
    XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), text)
  }
}
