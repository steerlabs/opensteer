import MacPluginKit
import OpensteerAppleData

/// `Opensteer Calendar.app`: the one process on the Mac that holds Opensteer's access to Calendar.
struct AppleCalendar: MacPlugin {
  let permissions: [any PluginPermission] = [
    EventKitPermission(
      .event, sentence: "Calendar needs full access to calendars in macOS for Opensteer Calendar.")
  ]
  let provider = CalendarProvider()

  func call(_ tool: String, arguments: [String: JSONValue], budget: WorkBudget) async throws
    -> JSONValue
  {
    try await provider.invoke(operation: tool, arguments: arguments, budget: budget)
  }
}

MacPluginApp.run(tools: PackageResources.tools_json, plugin: AppleCalendar())
