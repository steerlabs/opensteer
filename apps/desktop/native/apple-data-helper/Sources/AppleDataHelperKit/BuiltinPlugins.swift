import Foundation
import OpensteerAppleData

/// The plugins that come with Opensteer for Mac, as their shared responder
/// reads them. Every tool is an operation of the data plane under the same
/// name, so it passes the same grant checks as `data.invoke`.
struct BuiltinPlugins: PluginHost {
  /// Messages is the Mac's alone; the rest are shared with the iPhone app.
  static let standardTools: [String: [PluginTool]] = {
    do {
      return try PluginTools.shared.merging(
        PluginTools.decodeTable(from: Data(PackageResources.apple_messages_tools_json))
      ) { _, messages in messages }
    } catch {
      preconditionFailure("Invalid embedded Messages tool table: \(error)")
    }
  }()

  let plane: DataPlane
  let tools: [String: [PluginTool]]
  /// Of the one request whose message this answers.
  let budget: WorkBudget

  func tools(for pluginId: String) -> [PluginTool]? {
    tools[pluginId]
  }

  func call(
    pluginId: String, tool: String, arguments: [String: JSONValue], scratchDirectory: URL?
  ) async throws -> JSONValue {
    try await plane.run(
      tool, of: pluginId, arguments: arguments, scratchDirectory: scratchDirectory?.path,
      budget: budget)
  }
}
