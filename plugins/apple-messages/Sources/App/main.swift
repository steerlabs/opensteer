import AppleMessagesKit
import MacPluginKit

/// `Opensteer Messages.app`: the one process on the Mac that holds Opensteer's access to Messages.
MacPluginApp.run(tools: PackageResources.tools_json, plugin: AppleMessages.standard())
