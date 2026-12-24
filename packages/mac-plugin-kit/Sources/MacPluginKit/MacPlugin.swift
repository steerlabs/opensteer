import Foundation
@_exported import OpensteerHelperWire

/// One plugin, as its app serves it.
public protocol MacPlugin: Sendable {
  /// What it uses of macOS, in the order a person is asked.
  var permissions: [any PluginPermission] { get }
  /// The permissions one tool cannot run without.
  func needs(_ tool: PluginTool) -> [any PluginPermission]
  func call(_ tool: String, arguments: [String: JSONValue], budget: WorkBudget) async throws
    -> JSONValue
  /// A request that is not MCP and only this app answers. The desktop says who may send one.
  func request(_ method: String, params: [String: JSONValue], budget: WorkBudget) async throws
    -> JSONValue
}

extension MacPlugin {
  public func needs(_ tool: PluginTool) -> [any PluginPermission] { permissions }

  public func request(_ method: String, params: [String: JSONValue], budget: WorkBudget)
    async throws -> JSONValue
  {
    throw HelperError(.unsupported, "This plugin has no \(method).")
  }
}

/// A tool call as the shared MCP responder makes it: held to what macOS allows before the plugin
/// sees it, because this process is the one macOS asks about.
struct MacPluginHost: PluginHost {
  let plugin: any MacPlugin
  let tools: [PluginTool]
  let budget: WorkBudget
  /// Whether this call has begun a change.
  let changing: @Sendable () -> Bool

  func tools(for pluginId: String) -> [PluginTool]? { tools }

  func call(
    pluginId: String, tool name: String, arguments: [String: JSONValue]
  ) async throws -> JSONValue {
    guard let tool = tools.first(where: { $0.name == name }) else {
      throw HelperError(.unsupported, "This operation is not supported.")
    }
    // Only this tool's: any other may be a question macOS is holding for the person. One macOS
    // cannot answer for yet is the plugin's to settle before it acts.
    for permission in plugin.needs(tool) {
      switch await permission.state() {
      case .granted, .unknown: continue
      case .requestable, .denied: throw permission.refusal
      }
    }
    do {
      return try await plugin.call(name, arguments: arguments, budget: budget)
    } catch let error as HelperError {
      throw error
    } catch let error as PluginArgumentsError {
      throw error
    } catch {
      throw changing()
        ? HelperError(.outcomeUnknown, "The change may already have been made.")
        : HelperError(.failed, "This Mac could not complete that request.")
    }
  }
}
