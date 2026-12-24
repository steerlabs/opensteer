import MacPluginKit
import OpensteerAppleData

/// `Opensteer Contacts.app`: the one process on the Mac that holds Opensteer's access to Contacts.
struct AppleContacts: MacPlugin {
  let permissions: [any PluginPermission] = [
    ContactsPermission(
      sentence: "Contacts needs access to contacts in macOS for Opensteer Contacts.")
  ]
  let provider = ContactsProvider()

  func call(_ tool: String, arguments: [String: JSONValue], budget: WorkBudget) async throws
    -> JSONValue
  {
    try await provider.invoke(operation: tool, arguments: arguments, budget: budget)
  }
}

MacPluginApp.run(tools: PackageResources.tools_json, plugin: AppleContacts())
