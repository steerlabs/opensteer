import Foundation

/// What answers one plugin's MCP messages: an app of its own on a Mac, or the iPhone app.
public protocol PluginHost: Sendable {
  /// The tools served for `pluginId`, or `nil` when that plugin is not served here.
  func tools(for pluginId: String) -> [PluginTool]?

  /// Runs one tool and returns its structured JSON result, throwing `HelperError` on failure and
  /// `PluginArgumentsError` for arguments it cannot take.
  func call(
    pluginId: String,
    tool: String,
    arguments: [String: JSONValue]
  ) async throws -> JSONValue
}

/// The arguments are wrong, so nothing ran: the wire's `invalid-arguments`, which is not one of
/// the Mac helpers' own codes.
public struct PluginArgumentsError: Error, Sendable, Equatable {
  public let message: String
  public init(_ message: String) { self.message = message }
}

/// Stateless JSON-RPC 2.0 MCP responder shared by the Mac's plugin apps and the iPhone app.
public struct PluginMCPResponder: Sendable {
  /// Protocol versions accepted by `@modelcontextprotocol/sdk` on the Home server.
  public static let supportedProtocolVersions: [String] = [
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
  ]
  public static let defaultProtocolVersion = "2025-06-18"

  /// What `content` says of a result. The Home reads `structuredContent` alone, and a second copy
  /// as escaped text would take a full page (`Paging.byteBudget`) past the integrations frame.
  static let resultText = "The result is in structuredContent."

  private let host: any PluginHost
  private let serverVersion: String

  public init(host: any PluginHost, serverVersion: String) {
    self.host = host
    self.serverVersion = serverVersion
  }

  /// One JSON-RPC message in, at most one out (`nil` for a notification).
  public func respond(pluginId: String, message: JSONValue) async -> JSONValue? {
    guard case .object(let envelope) = message else {
      return errorResponse(id: .null, code: -32600, message: "Invalid JSON-RPC request.")
    }

    let requestId: JSONValue?
    if let rawId = envelope["id"] {
      switch rawId {
      case .string:
        requestId = rawId
      case .number(let number) where number.isFinite:
        requestId = rawId
      default:
        return errorResponse(id: .null, code: -32600, message: "Invalid JSON-RPC request id.")
      }
    } else {
      requestId = nil
    }

    guard envelope["jsonrpc"] == .string("2.0") else {
      return errorResponse(
        id: requestId ?? .null, code: -32600, message: "Invalid JSON-RPC version.")
    }
    guard case .string(let method) = envelope["method"], !method.isEmpty else {
      return errorResponse(
        id: requestId ?? .null, code: -32600, message: "Invalid JSON-RPC method.")
    }

    // Notifications produce no response.
    guard let id = requestId else {
      return nil
    }

    guard let tools = host.tools(for: pluginId) else {
      return errorResponse(id: id, code: -32602, message: "Unknown plugin: \(pluginId)")
    }

    let rawParams = envelope["params"]

    switch method {
    case "initialize":
      return handleInitialize(id: id, pluginId: pluginId, rawParams: rawParams)
    case "ping":
      return handlePing(id: id, rawParams: rawParams)
    case "tools/list":
      return handleToolsList(id: id, tools: tools, rawParams: rawParams)
    case "tools/call":
      return await handleToolsCall(
        id: id,
        pluginId: pluginId,
        tools: tools,
        rawParams: rawParams
      )
    default:
      return errorResponse(id: id, code: -32601, message: "Method not found: \(method)")
    }
  }

  private func handleInitialize(
    id: JSONValue, pluginId: String, rawParams: JSONValue?
  ) -> JSONValue {
    let params: [String: JSONValue]
    if let rawParams {
      guard case .object(let object) = rawParams else {
        return errorResponse(id: id, code: -32602, message: "initialize params must be an object.")
      }
      params = object
    } else {
      params = [:]
    }

    let negotiatedVersion: String
    if let rawVersion = params["protocolVersion"] {
      guard case .string(let requested) = rawVersion else {
        return errorResponse(
          id: id, code: -32602, message: "initialize protocolVersion must be a string.")
      }
      negotiatedVersion =
        Self.supportedProtocolVersions.contains(requested)
        ? requested
        : Self.defaultProtocolVersion
    } else {
      negotiatedVersion = Self.defaultProtocolVersion
    }

    return Self.resultResponse(
      id: id,
      result: .object([
        "protocolVersion": .string(negotiatedVersion),
        "capabilities": .object(["tools": .object([:])]),
        "serverInfo": .object([
          "name": .string(pluginId),
          "version": .string(serverVersion),
        ]),
      ])
    )
  }

  private func handlePing(id: JSONValue, rawParams: JSONValue?) -> JSONValue {
    if let rawParams {
      guard case .object = rawParams else {
        return errorResponse(id: id, code: -32602, message: "ping params must be an object.")
      }
    }
    return Self.resultResponse(id: id, result: .object([:]))
  }

  private func handleToolsList(
    id: JSONValue, tools: [PluginTool], rawParams: JSONValue?
  ) -> JSONValue {
    if let rawParams {
      guard case .object = rawParams else {
        return errorResponse(id: id, code: -32602, message: "tools/list params must be an object.")
      }
    }
    return Self.resultResponse(id: id, result: .object(["tools": .array(tools.map(\.definition))]))
  }

  private func handleToolsCall(
    id: JSONValue,
    pluginId: String,
    tools: [PluginTool],
    rawParams: JSONValue?
  ) async -> JSONValue {
    guard case .object(let params) = rawParams else {
      return errorResponse(id: id, code: -32602, message: "tools/call requires a params object.")
    }
    guard case .string(let toolName) = params["name"], !toolName.isEmpty else {
      return errorResponse(
        id: id, code: -32602, message: "tools/call requires a non-empty tool name.")
    }
    let arguments: [String: JSONValue]
    if let rawArguments = params["arguments"] {
      guard case .object(let object) = rawArguments else {
        return errorResponse(
          id: id, code: -32602, message: "tools/call arguments must be a JSON object.")
      }
      arguments = object
    } else {
      arguments = [:]
    }
    guard let tool = tools.first(where: { $0.name == toolName }) else {
      return errorResponse(id: id, code: -32602, message: "Unknown tool: \(toolName)")
    }

    do {
      let value = try await host.call(
        pluginId: pluginId,
        tool: toolName,
        arguments: arguments
      )
      return Self.resultResponse(
        id: id,
        result: .object([
          "content": .array([
            .object([
              "type": .string("text"),
              "text": .string(Self.resultText),
            ])
          ]),
          "structuredContent": value,
        ])
      )
    } catch let error as PluginArgumentsError {
      return Self.refusal(id: id, code: "invalid-arguments", message: error.message)
    } catch let error as HelperError {
      return Self.refusal(id: id, error)
    } catch {
      return Self.refusal(
        id: id,
        tool.readOnly
          ? HelperError(.failed, "This device could not complete that request.")
          : HelperError(.outcomeUnknown, "The request may already have taken effect."))
    }
  }

  /// A tool's refusal, as MCP carries it: `outcome-unknown` says something may have changed, and
  /// every other code that nothing did.
  public static func refusal(id: JSONValue, _ error: HelperError) -> JSONValue {
    refusal(
      id: id, code: error.code.rawValue, message: error.message, remedy: error.remedy,
      permission: error.permission)
  }

  private static func refusal(
    id: JSONValue, code: String, message: String, remedy: String? = nil, permission: String? = nil
  ) -> JSONValue {
    var error: [String: JSONValue] = ["code": .string(code), "message": .string(message)]
    if let remedy { error["remedy"] = .string(remedy) }
    if let permission { error["permission"] = .string(permission) }
    return resultResponse(
      id: id,
      result: .object([
        "isError": .bool(true),
        "content": .array([.object(["type": .string("text"), "text": .string(message)])]),
        "structuredContent": .object(["error": .object(error)]),
      ]))
  }

  private static func resultResponse(id: JSONValue, result: JSONValue) -> JSONValue {
    .object([
      "jsonrpc": .string("2.0"),
      "id": id,
      "result": result,
    ])
  }

  private func errorResponse(id: JSONValue, code: Int, message: String) -> JSONValue {
    .object([
      "jsonrpc": .string("2.0"),
      "id": id,
      "error": .object([
        "code": .number(Double(code)),
        "message": .string(message),
      ]),
    ])
  }
}
