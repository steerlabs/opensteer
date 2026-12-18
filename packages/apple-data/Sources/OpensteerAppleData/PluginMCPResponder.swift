import Foundation

/// Device-side implementation of one or more built-in MCP plugins.
public protocol PluginHost: Sendable {
  /// The tools served for `pluginId`, or `nil` when this device does not serve that plugin.
  func tools(for pluginId: String) -> [PluginTool]?

  /// Runs one tool and returns its structured JSON result, throwing `HelperError` on failure and
  /// `PluginArgumentsError` for arguments it cannot take.
  func call(
    pluginId: String,
    tool: String,
    arguments: [String: JSONValue],
    scratchDirectory: URL?
  ) async throws -> JSONValue
}

/// The arguments are wrong, so nothing ran: the wire's `invalid-arguments`, which is not one of
/// the Mac helpers' own codes.
public struct PluginArgumentsError: Error, Sendable, Equatable {
  public let message: String
  public init(_ message: String) { self.message = message }
}

/// One built-in plugin backed by its declared MCP tool list and a `DataProvider`.
public struct DataProviderPlugin: Sendable {
  public let tools: [PluginTool]
  public let provider: any DataProvider

  public init(tools: [PluginTool], provider: any DataProvider) {
    self.tools = tools
    self.provider = provider
  }
}

/// Assembles a `PluginHost` from `[pluginKey: (tools, DataProvider)]` so the Mac helper
/// and iPhone runtime share the routing glue.
public struct DataProviderPluginHost: PluginHost, Sendable {
  public typealias PrepareCall =
    @Sendable (_ pluginId: String, _ tool: PluginTool) async throws -> WorkBudget

  private let plugins: [String: DataProviderPlugin]
  private let prepareCall: PrepareCall

  public init(
    plugins: [String: DataProviderPlugin],
    prepareCall: @escaping PrepareCall = { _, _ in .unlimited }
  ) {
    self.plugins = plugins
    self.prepareCall = prepareCall
  }

  public init(
    plugins: [String: (tools: [PluginTool], provider: any DataProvider)],
    prepareCall: @escaping PrepareCall = { _, _ in .unlimited }
  ) {
    self.plugins = plugins.mapValues { DataProviderPlugin(tools: $0.tools, provider: $0.provider) }
    self.prepareCall = prepareCall
  }

  public func tools(for pluginId: String) -> [PluginTool]? {
    plugins[pluginId]?.tools
  }

  public func call(
    pluginId: String,
    tool: String,
    arguments: [String: JSONValue],
    scratchDirectory: URL?
  ) async throws -> JSONValue {
    guard let plugin = plugins[pluginId] else {
      throw HelperError(.unsupported, "This device does not serve that plugin.")
    }
    guard let definition = plugin.tools.first(where: { $0.name == tool }) else {
      throw HelperError(.unsupported, "This operation is not supported.")
    }
    let budget = try await prepareCall(pluginId, definition)
    do {
      return try await plugin.provider.invoke(
        operation: tool,
        arguments: arguments,
        scratchDirectory: scratchDirectory?.path,
        budget: budget
      )
    } catch let error as HelperError {
      throw error
    } catch {
      throw definition.readOnly
        ? HelperError(.failed, "This device could not complete that request.")
        : HelperError(.outcomeUnknown, "The request may already have taken effect.")
    }
  }
}

/// Stateless JSON-RPC 2.0 MCP responder shared by the Mac helper and iPhone runtime.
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

  private static let textEncoder: JSONEncoder = {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
    return encoder
  }()

  private let host: any PluginHost
  private let serverVersion: String

  public init(host: any PluginHost, serverVersion: String) {
    self.host = host
    self.serverVersion = serverVersion
  }

  /// One JSON-RPC message in, at most one out (`nil` for a notification).
  public func respond(
    pluginId: String,
    message: JSONValue,
    scratchDirectory: URL? = nil
  ) async -> JSONValue? {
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
        rawParams: rawParams,
        scratchDirectory: scratchDirectory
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

    return resultResponse(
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
    return resultResponse(id: id, result: .object([:]))
  }

  private func handleToolsList(
    id: JSONValue, tools: [PluginTool], rawParams: JSONValue?
  ) -> JSONValue {
    if let rawParams {
      guard case .object = rawParams else {
        return errorResponse(id: id, code: -32602, message: "tools/list params must be an object.")
      }
    }
    let wireTools: [JSONValue] = tools.map { tool in
      var entry: [String: JSONValue] = [
        "name": .string(tool.name),
        "title": .string(tool.title),
        "description": .string(tool.description),
        "inputSchema": tool.inputSchema,
        "annotations": .object(["readOnlyHint": .bool(tool.readOnly)]),
      ]
      if let outputSchema = tool.outputSchema {
        entry["outputSchema"] = outputSchema
      }
      return .object(entry)
    }
    return resultResponse(id: id, result: .object(["tools": .array(wireTools)]))
  }

  private func handleToolsCall(
    id: JSONValue,
    pluginId: String,
    tools: [PluginTool],
    rawParams: JSONValue?,
    scratchDirectory: URL?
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
        arguments: arguments,
        scratchDirectory: scratchDirectory
      )
      guard let encoded = try? Self.textEncoder.encode(value),
        let text = String(data: encoded, encoding: .utf8)
      else {
        return resultResponse(
          id: id,
          result: toolErrorResult(
            code: HelperErrorCode.failed.rawValue,
            message: "The tool result could not be encoded as JSON.",
            remedy: nil
          )
        )
      }
      return resultResponse(
        id: id,
        result: .object([
          "content": .array([
            .object([
              "type": .string("text"),
              "text": .string(text),
            ])
          ]),
          "structuredContent": value,
        ])
      )
    } catch let error as PluginArgumentsError {
      return resultResponse(
        id: id,
        result: toolErrorResult(code: "invalid-arguments", message: error.message, remedy: nil)
      )
    } catch let error as HelperError {
      return resultResponse(
        id: id,
        result: toolErrorResult(
          code: error.code.rawValue,
          message: error.message,
          remedy: error.remedy
        )
      )
    } catch {
      let fallback =
        tool.readOnly
        ? HelperError(.failed, "This device could not complete that request.")
        : HelperError(.outcomeUnknown, "The request may already have taken effect.")
      return resultResponse(
        id: id,
        result: toolErrorResult(
          code: fallback.code.rawValue,
          message: fallback.message,
          remedy: fallback.remedy
        )
      )
    }
  }

  private func toolErrorResult(code: String, message: String, remedy: String?) -> JSONValue {
    var errorObject: [String: JSONValue] = [
      "code": .string(code),
      "message": .string(message),
    ]
    if let remedy {
      errorObject["remedy"] = .string(remedy)
    }
    return .object([
      "isError": .bool(true),
      "content": .array([
        .object([
          "type": .string("text"),
          "text": .string(message),
        ])
      ]),
      "structuredContent": .object([
        "error": .object(errorObject)
      ]),
    ])
  }

  private func resultResponse(id: JSONValue, result: JSONValue) -> JSONValue {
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
