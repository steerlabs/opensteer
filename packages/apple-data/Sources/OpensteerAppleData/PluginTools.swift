import Foundation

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
