@testable import OpensteerAppleData
@testable import OpensteerHelperWire
import Foundation
import XCTest

final class PluginMCPResponderTests: XCTestCase {
  private struct UnexpectedBoom: Error {}

  private actor RecordingHost: PluginHost {
    let tables: [String: [PluginTool]]
    var lastCall: (pluginId: String, tool: String, arguments: [String: JSONValue])?
    var handler: @Sendable (String, String, [String: JSONValue]) async throws -> JSONValue

    init(
      tables: [String: [PluginTool]],
      handler: @escaping @Sendable (String, String, [String: JSONValue]) async throws -> JSONValue = {
        _, _, _ in .object(["ok": .bool(true)])
      }
    ) {
      self.tables = tables
      self.handler = handler
    }

    nonisolated func tools(for pluginId: String) -> [PluginTool]? {
      tables[pluginId]
    }

    func call(
      pluginId: String,
      tool: String,
      arguments: [String: JSONValue]
    ) async throws -> JSONValue {
      lastCall = (pluginId, tool, arguments)
      return try await handler(pluginId, tool, arguments)
    }
  }

  private static let readTool = PluginTool(
    name: "list_items",
    title: "List items",
    description: "List all items.",
    inputSchema: .object([
      "type": .string("object"),
      "properties": .object(["limit": .object(["type": .string("integer")])]),
    ]),
    outputSchema: .object([
      "type": .string("object"),
      "properties": .object(["items": .object(["type": .string("array")])]),
    ]),
    readOnly: true
  )

  private static let writeToolNoOutputSchema = PluginTool(
    name: "delete_item",
    title: "Delete item",
    description: "Delete one item.",
    inputSchema: .object([
      "type": .string("object"),
      "properties": .object(["id": .object(["type": .string("string")])]),
      "required": .array([.string("id")]),
    ]),
    outputSchema: nil,
    readOnly: false
  )

  private func object(_ value: JSONValue?) throws -> [String: JSONValue] {
    guard case .object(let dict) = value else {
      XCTFail("Expected JSON object, got \(String(describing: value))")
      throw NSError(domain: "PluginMCPResponderTests", code: 1)
    }
    return dict
  }

  func testInitializeNegotiatesSupportedVersionAndFallsBackToDefault() async throws {
    let host = RecordingHost(tables: ["apple-calendar": [Self.readTool]])
    let responder = PluginMCPResponder(host: host, serverVersion: "0.1.999")

    for version in PluginMCPResponder.supportedProtocolVersions {
      let reply = await responder.respond(
        pluginId: "apple-calendar",
        message: .object([
          "jsonrpc": .string("2.0"),
          "id": .number(1),
          "method": .string("initialize"),
          "params": .object([
            "protocolVersion": .string(version),
            "capabilities": .object([:]),
            "clientInfo": .object(["name": .string("home"), "version": .string("1.0.0")]),
          ]),
        ])
      )
      let envelope = try object(reply)
      XCTAssertEqual(envelope["jsonrpc"], .string("2.0"))
      XCTAssertEqual(envelope["id"], .number(1))
      let result = try object(envelope["result"])
      XCTAssertEqual(result["protocolVersion"], .string(version))
      XCTAssertEqual(result["capabilities"], .object(["tools": .object([:])]))
      XCTAssertEqual(
        result["serverInfo"],
        .object(["name": .string("apple-calendar"), "version": .string("0.1.999")])
      )
    }

    let unsupported = await responder.respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "id": .string("req-2"),
        "method": .string("initialize"),
        "params": .object(["protocolVersion": .string("2099-01-01")]),
      ])
    )
    let fallbackEnvelope = try object(unsupported)
    XCTAssertEqual(fallbackEnvelope["id"], .string("req-2"))
    let fallbackResult = try object(fallbackEnvelope["result"])
    XCTAssertEqual(fallbackResult["protocolVersion"], .string("2025-06-18"))
  }

  func testNotificationsProduceNoReply() async {
    let host = RecordingHost(tables: ["apple-calendar": [Self.readTool]])
    let responder = PluginMCPResponder(host: host, serverVersion: "1.0.0")

    let initialized = await responder.respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "method": .string("notifications/initialized"),
      ])
    )
    XCTAssertNil(initialized)

    let cancelled = await responder.respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "method": .string("notifications/cancelled"),
        "params": .object(["requestId": .number(1)]),
      ])
    )
    XCTAssertNil(cancelled)

    let unknownPluginNotification = await responder.respond(
      pluginId: "does-not-exist",
      message: .object([
        "jsonrpc": .string("2.0"),
        "method": .string("notifications/initialized"),
      ])
    )
    XCTAssertNil(unknownPluginNotification)
  }

  func testPingReturnsEmptyObject() async throws {
    let host = RecordingHost(tables: ["apple-calendar": [Self.readTool]])
    let responder = PluginMCPResponder(host: host, serverVersion: "1.0.0")

    let reply = await responder.respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "id": .number(42),
        "method": .string("ping"),
      ])
    )
    let envelope = try object(reply)
    XCTAssertEqual(envelope["jsonrpc"], .string("2.0"))
    XCTAssertEqual(envelope["id"], .number(42))
    XCTAssertEqual(envelope["result"], .object([:]))
  }

  func testToolsListReturnsWireShapeAndOmitsNilOutputSchema() async throws {
    let host = RecordingHost(tables: [
      "apple-calendar": [Self.readTool, Self.writeToolNoOutputSchema]
    ])
    let responder = PluginMCPResponder(host: host, serverVersion: "1.0.0")

    let reply = await responder.respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "id": .number(3),
        "method": .string("tools/list"),
      ])
    )
    let result = try object(try object(reply)["result"])
    XCTAssertNil(result["nextCursor"])
    guard case .array(let tools) = result["tools"] else {
      return XCTFail("Expected tools array")
    }
    XCTAssertEqual(tools.count, 2)

    let first = try object(tools[0])
    XCTAssertEqual(first["name"], .string("list_items"))
    XCTAssertEqual(first["title"], .string("List items"))
    XCTAssertEqual(first["description"], .string("List all items."))
    XCTAssertEqual(first["inputSchema"], Self.readTool.inputSchema)
    XCTAssertEqual(first["outputSchema"], Self.readTool.outputSchema)
    XCTAssertEqual(first["annotations"], .object(["readOnlyHint": .bool(true)]))

    let second = try object(tools[1])
    XCTAssertEqual(second["name"], .string("delete_item"))
    XCTAssertNil(second["outputSchema"])
    XCTAssertEqual(second["annotations"], .object(["readOnlyHint": .bool(false)]))
  }

  func testToolsCallSuccessCarriesTheResultOnceInStructuredContent() async throws {
    let expectedResult: JSONValue = .object([
      "count": .number(2),
      "items": .array([.string("alpha"), .string("beta")]),
    ])
    let host = RecordingHost(tables: ["apple-calendar": [Self.readTool]]) { _, _, _ in
      expectedResult
    }
    let responder = PluginMCPResponder(host: host, serverVersion: "1.0.0")

    let reply = await responder.respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "id": .string("call-1"),
        "method": .string("tools/call"),
        "params": .object([
          "name": .string("list_items"),
          "arguments": .object(["limit": .number(5)]),
        ]),
      ])
    )

    let recorded = await host.lastCall
    XCTAssertEqual(recorded?.pluginId, "apple-calendar")
    XCTAssertEqual(recorded?.tool, "list_items")
    XCTAssertEqual(recorded?.arguments, ["limit": .number(5)])

    let envelope = try object(reply)
    XCTAssertEqual(envelope["id"], .string("call-1"))
    let result = try object(envelope["result"])
    XCTAssertNil(result["isError"])
    XCTAssertEqual(result["structuredContent"], expectedResult)
    XCTAssertEqual(
      result["content"],
      .array([
        .object([
          "type": .string("text"), "text": .string("The result is in structuredContent."),
        ])
      ]))
  }

  /// A page is cut at `Paging.byteBudget` so that it fits the integrations frame
  /// (`computerAppMaxFrameBytes`, 1 MiB). Text that JSON escapes must not double it on the way.
  func testAFullPageLeavesRoomInTheFrame() async throws {
    let items = (0..<2_000).map { "\($0) " + String(repeating: "\"\n", count: 200) }
    let page = try Paging.page(
      items, cursor: nil, limit: nil, defaultLimit: 2_000, maxLimit: 2_000, listing: [])
    XCTAssertNotNil(page.nextCursor, "the page is full")
    let value = JSONValue.object(["items": .array(page.items.map(JSONValue.string))])
    let host = RecordingHost(tables: ["apple-calendar": [Self.readTool]]) { _, _, _ in value }

    let reply = await PluginMCPResponder(host: host, serverVersion: "1.0.0").respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"), "id": .number(1), "method": .string("tools/call"),
        "params": .object(["name": .string("list_items")]),
      ]))

    let size = try JSONCoding.encoder.encode(XCTUnwrap(reply)).count
    XCTAssertGreaterThan(size, Paging.byteBudget - 4 * 1_024)
    XCTAssertLessThan(size, Paging.byteBudget + 4 * 1_024)
  }

  func testToolsCallMapsPermissionHelperErrorWithRemedy() async throws {
    let host = RecordingHost(tables: ["apple-calendar": [Self.readTool]]) { _, _, _ in
      throw HelperError(
        .permissionRequired,
        "Calendar needs full access for Opensteer in Settings.",
        remedy: "calendars"
      )
    }
    let responder = PluginMCPResponder(host: host, serverVersion: "1.0.0")

    let reply = await responder.respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "id": .number(7),
        "method": .string("tools/call"),
        "params": .object(["name": .string("list_items")]),
      ])
    )
    let envelope = try object(reply)
    XCTAssertNil(envelope["error"])
    let result = try object(envelope["result"])
    XCTAssertEqual(result["isError"], .bool(true))
    XCTAssertEqual(
      result["content"],
      .array([
        .object([
          "type": .string("text"),
          "text": .string("Calendar needs full access for Opensteer in Settings."),
        ])
      ])
    )
    XCTAssertEqual(
      result["structuredContent"],
      .object([
        "error": .object([
          "code": .string("permission-required"),
          "message": .string("Calendar needs full access for Opensteer in Settings."),
          "remedy": .string("calendars"),
        ])
      ])
    )
  }

  func testToolsCallMapsWrongArgumentsToTheWiresOwnCode() async throws {
    let host = RecordingHost(tables: ["apple-calendar": [Self.readTool]]) { _, _, _ in
      throw PluginArgumentsError("Use a valid calendar date.")
    }
    let reply = await PluginMCPResponder(host: host, serverVersion: "1.0.0").respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "id": .number(7),
        "method": .string("tools/call"),
        "params": .object(["name": .string("list_items")]),
      ])
    )
    let result = try object(object(reply)["result"])
    XCTAssertEqual(result["isError"], .bool(true))
    XCTAssertEqual(
      result["structuredContent"],
      .object([
        "error": .object([
          "code": .string("invalid-arguments"),
          "message": .string("Use a valid calendar date."),
        ])
      ])
    )
  }

  func testToolsCallMapsHelperErrorWithoutRemedyAndOmitsRemedyKey() async throws {
    let host = RecordingHost(tables: ["apple-calendar": [Self.readTool]]) { _, _, _ in
      throw HelperError(.failed, "No calendar matches that id.")
    }
    let responder = PluginMCPResponder(host: host, serverVersion: "1.0.0")

    let reply = await responder.respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "id": .number(8),
        "method": .string("tools/call"),
        "params": .object(["name": .string("list_items")]),
      ])
    )
    let result = try object(try object(reply)["result"])
    XCTAssertEqual(result["isError"], .bool(true))
    let structured = try object(result["structuredContent"])
    let errorObj = try object(structured["error"])
    XCTAssertEqual(errorObj["code"], .string("failed"))
    XCTAssertEqual(errorObj["message"], .string("No calendar matches that id."))
    XCTAssertNil(errorObj["remedy"])
  }

  func testToolsCallMapsUnexpectedErrorByReadOnlyFlag() async throws {
    let host = RecordingHost(tables: [
      "apple-calendar": [Self.readTool, Self.writeToolNoOutputSchema]
    ]) { _, _, _ in
      throw UnexpectedBoom()
    }
    let responder = PluginMCPResponder(host: host, serverVersion: "1.0.0")

    let readReply = await responder.respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "id": .number(9),
        "method": .string("tools/call"),
        "params": .object(["name": .string("list_items")]),
      ])
    )
    let readError = try object(
      try object(try object(try object(readReply)["result"])["structuredContent"])["error"])
    XCTAssertEqual(readError["code"], .string("failed"))

    let writeReply = await responder.respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "id": .number(10),
        "method": .string("tools/call"),
        "params": .object(["name": .string("delete_item")]),
      ])
    )
    let writeError = try object(
      try object(try object(try object(writeReply)["result"])["structuredContent"])["error"])
    XCTAssertEqual(writeError["code"], .string("outcome-unknown"))
  }

  func testErrorPathsReturnExpectedJsonRpcCodes() async throws {
    let host = RecordingHost(tables: ["apple-calendar": [Self.readTool]])
    let responder = PluginMCPResponder(host: host, serverVersion: "1.0.0")

    // Unknown method -> -32601
    let unknownMethod = await responder.respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "id": .number(11),
        "method": .string("resources/list"),
      ])
    )
    XCTAssertEqual(try object(try object(unknownMethod)["error"])["code"], .number(-32601))

    // Unknown tool -> -32602
    let unknownTool = await responder.respond(
      pluginId: "apple-calendar",
      message: .object([
        "jsonrpc": .string("2.0"),
        "id": .number(12),
        "method": .string("tools/call"),
        "params": .object(["name": .string("nonexistent_tool")]),
      ])
    )
    XCTAssertEqual(try object(try object(unknownTool)["error"])["code"], .number(-32602))

    // Malformed params -> -32602
    let malformedParamsCases: [JSONValue] = [
      .object(["jsonrpc": .string("2.0"), "id": .number(13), "method": .string("initialize"), "params": .array([])]),
      .object(["jsonrpc": .string("2.0"), "id": .number(14), "method": .string("initialize"), "params": .object(["protocolVersion": .number(1)])]),
      .object(["jsonrpc": .string("2.0"), "id": .number(15), "method": .string("ping"), "params": .string("bad")]),
      .object(["jsonrpc": .string("2.0"), "id": .number(16), "method": .string("tools/list"), "params": .bool(true)]),
      .object(["jsonrpc": .string("2.0"), "id": .number(17), "method": .string("tools/call")]),
      .object(["jsonrpc": .string("2.0"), "id": .number(18), "method": .string("tools/call"), "params": .object(["name": .string("")])]),
      .object(["jsonrpc": .string("2.0"), "id": .number(19), "method": .string("tools/call"), "params": .object(["name": .string("list_items"), "arguments": .array([])])]),
    ]
    for message in malformedParamsCases {
      let reply = await responder.respond(pluginId: "apple-calendar", message: message)
      XCTAssertEqual(try object(try object(reply)["error"])["code"], .number(-32602))
    }

    // Malformed JSON-RPC envelopes -> -32600
    let malformedEnvelopeCases: [JSONValue] = [
      .array([]),
      .string("not-an-object"),
      .null,
      .object(["id": .number(20), "method": .string("ping")]),
      .object(["jsonrpc": .string("1.0"), "id": .number(21), "method": .string("ping")]),
      .object(["jsonrpc": .string("2.0"), "id": .number(22)]),
      .object(["jsonrpc": .string("2.0"), "id": .number(23), "method": .string("")]),
      .object(["jsonrpc": .string("2.0"), "id": .null, "method": .string("ping")]),
      .object(["jsonrpc": .string("2.0"), "id": .bool(true), "method": .string("ping")]),
    ]
    for message in malformedEnvelopeCases {
      let reply = await responder.respond(pluginId: "apple-calendar", message: message)
      XCTAssertEqual(try object(try object(reply)["error"])["code"], .number(-32600))
    }
  }

  func testUnknownPluginKeyReturnsInvalidParamsOnAnyRequest() async throws {
    let host = RecordingHost(tables: ["apple-calendar": [Self.readTool]])
    let responder = PluginMCPResponder(host: host, serverVersion: "1.0.0")

    for method in ["initialize", "ping", "tools/list", "tools/call", "unknown/method"] {
      let reply = await responder.respond(
        pluginId: "apple-messages",
        message: .object([
          "jsonrpc": .string("2.0"),
          "id": .string("id-\(method)"),
          "method": .string(method),
          "params": .object(["name": .string("query_messages")]),
        ])
      )
      let envelope = try object(reply)
      XCTAssertEqual(envelope["id"], .string("id-\(method)"))
      XCTAssertEqual(try object(envelope["error"])["code"], .number(-32602))
    }
  }

  /// A Mac plugin's `tools.json` is its `tools/list`, so reading a definition and saying it again
  /// changes nothing.
  func testADefinitionIsSaidExactlyAsItWasRead() throws {
    for tool in [
      Self.readTool, Self.writeToolNoOutputSchema,
      PluginTool(
        name: "send", title: "Send", description: "Send it.", inputSchema: .object([:]),
        readOnly: false, files: "send"),
    ] {
      let definition = tool.definition
      XCTAssertEqual(try PluginTool(definition: definition), tool)
      XCTAssertEqual(try PluginTool(definition: definition).definition, definition)
    }
    XCTAssertThrowsError(try PluginTool(definition: .object(["name": .string("half")])))
  }

  func testAPermissionRefusalNamesThePermission() throws {
    let refusal = PluginMCPResponder.refusal(
      id: .number(1), HelperError(.permissionRequired, "Needs it.", permission: "calendars"))
    let result = try object(try object(refusal)["result"])
    XCTAssertEqual(result["isError"], .bool(true))
    XCTAssertEqual(
      result["structuredContent"],
      .object([
        "error": .object([
          "code": .string("permission-required"), "message": .string("Needs it."),
          "permission": .string("calendars"),
        ])
      ]))
  }

  func testGeneratedSharedPluginToolListsLoadWithExpectedNamesAndReadOnlyFlags() throws {
    XCTAssertEqual(
      Set(PluginTools.shared.keys),
      Set(["apple-calendar", "apple-contacts", "apple-reminders"])
    )
    XCTAssertNil(PluginTools.tools(for: "apple-messages"))
    XCTAssertNil(PluginTools.tools(for: "iphone-photos"))
    XCTAssertNil(PluginTools.tools(for: "iphone-location"))

    let expected: [String: [(String, Bool)]] = [
      "apple-calendar": [
        ("list_calendars", true),
        ("list_events", true),
        ("create_event", false),
        ("update_event", false),
        ("delete_event", false),
      ],
      "apple-contacts": [
        ("search_contacts", true),
      ],
      "apple-reminders": [
        ("list_reminder_lists", true),
        ("list_reminders", true),
        ("create_reminder", false),
        ("update_reminder", false),
        ("delete_reminder", false),
      ],
    ]

    for (pluginId, expectedTools) in expected {
      let loaded = try XCTUnwrap(PluginTools.tools(for: pluginId))
      XCTAssertEqual(loaded.map(\.name), expectedTools.map(\.0), pluginId)
      XCTAssertEqual(loaded.map(\.readOnly), expectedTools.map(\.1), pluginId)
      for tool in loaded {
        XCTAssertFalse(tool.title.isEmpty, "\(pluginId).\(tool.name)")
        XCTAssertFalse(tool.description.isEmpty, "\(pluginId).\(tool.name)")
        if case .object = tool.inputSchema {
          // Valid object schema.
        } else {
          XCTFail("\(pluginId).\(tool.name) inputSchema must be an object")
        }
      }
    }
  }
}
