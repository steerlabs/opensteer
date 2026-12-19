import Foundation

/// One MCP tool exposed by a built-in device plugin.
public struct PluginTool: Codable, Equatable, Sendable {
  public let name: String
  public let title: String
  public let description: String
  public let inputSchema: JSONValue
  public let outputSchema: JSONValue?
  public let readOnly: Bool

  public init(
    name: String,
    title: String,
    description: String,
    inputSchema: JSONValue,
    outputSchema: JSONValue? = nil,
    readOnly: Bool
  ) {
    self.name = name
    self.title = title
    self.description = description
    self.inputSchema = inputSchema
    self.outputSchema = outputSchema
    self.readOnly = readOnly
  }
}

/// Embedded MCP tool lists for the three shared Apple plugins (`apple-calendar`,
/// `apple-contacts`, `apple-reminders`) and a decoder for platform-specific
/// generated tool lists (`apple-messages`, `iphone-location`, `iphone-photos`).
public enum PluginTools {
  public static let shared: [String: [PluginTool]] = {
    do { return try decodeTable(from: Data(PackageResources.tools_json)) }
    catch { preconditionFailure("Invalid embedded Apple plugin tool table: \(error)") }
  }()

  public static func tools(for pluginId: String) -> [PluginTool]? {
    shared[pluginId]
  }

  public static func decodeTable(from data: Data) throws -> [String: [PluginTool]] {
    try JSONCoding.decoder.decode([String: [PluginTool]].self, from: data)
  }
}
