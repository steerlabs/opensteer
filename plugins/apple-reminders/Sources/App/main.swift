import MacPluginKit
import OpensteerAppleData

/// `Opensteer Reminders.app`: the one process on the Mac that holds Opensteer's access to
/// Reminders.
struct AppleReminders: MacPlugin {
  let permissions: [any PluginPermission] = [
    EventKitPermission(
      .reminder,
      sentence: "Reminders needs full access to reminders in macOS for Opensteer Reminders.")
  ]
  let provider = RemindersProvider()

  func call(_ tool: String, arguments: [String: JSONValue], budget: WorkBudget) async throws
    -> JSONValue
  {
    try await provider.invoke(operation: tool, arguments: arguments, budget: budget)
  }
}

MacPluginApp.run(tools: PackageResources.tools_json, plugin: AppleReminders())
