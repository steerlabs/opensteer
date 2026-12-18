import Foundation
import OpensteerAppleData

/// One operation of an app the helper serves, checked here against what
/// macOS allows before any app is touched, because this process is the one
/// holding the grants. Each app's operations are its tools, as this build
/// lists them; a tool that is not read only is a change.
public struct DataPlane: Sendable {
  /// What each app serves, which `plugins.mcp` lists too.
  let tools: [String: [PluginTool]]
  private let grants: [String: DataAppGrants]
  private let providers: [String: any DataProvider]
  /// Where the grants are read from; macOS itself outside tests.
  let grantReader: any DataGrantReading

  public init(
    tools: [String: [PluginTool]],
    grants: [String: DataAppGrants],
    providers: [String: any DataProvider],
    grantReader: any DataGrantReading = DataGrantReader.standard
  ) {
    self.tools = tools
    self.grants = grants
    self.providers = providers
    self.grantReader = grantReader
  }

  /// The apps this build serves, each through its own provider.
  public static func standard() -> DataPlane {
    DataPlane(
      tools: BuiltinPlugins.standardTools,
      grants: standardGrants,
      providers: [
        "apple-calendar": CalendarProvider(),
        "apple-contacts": ContactsProvider(),
        "apple-messages": MessagesProvider(),
        "apple-reminders": RemindersProvider(),
      ]
    )
  }

  /// The grants each app's reads and changes need: `computerUseDataApps` in
  /// `packages/protocol`, from which the Runner reports each app's readiness.
  static let standardGrants: [String: DataAppGrants] = [
    "apple-calendar": DataAppGrants(read: [.calendars], write: [.calendars]),
    "apple-contacts": DataAppGrants(read: [.contacts], write: [.contacts]),
    "apple-messages": DataAppGrants(read: [.fullDiskAccess, .contacts], write: [.automation]),
    "apple-reminders": DataAppGrants(read: [.reminders], write: [.reminders]),
  ]

  /// One operation, once its grants are held.
  func run(
    _ name: String, of app: String, arguments: [String: JSONValue], scratchDirectory: String?,
    budget: WorkBudget
  ) async throws -> JSONValue {
    let effect = try self.effect(of: name, in: app)
    guard let appGrants = grants[app], let provider = providers[app] else {
      throw Self.notServed
    }
    // Only this operation's grants: any other may be a question macOS is
    // holding for the person, and this call must not wait behind it.
    // `unknown` is for the app to settle before it acts, as Messages does.
    let required = effect == .write ? appGrants.write : appGrants.read
    var missing: DataGrant?
    for grant in required {
      let state = await grantReader.state(of: grant)
      if await grantReader.awaitingRestart(grant) {
        throw HelperError(.failed, Self.restartingSentence)
      }
      if missing == nil && (state == .requestable || state == .denied) { missing = grant }
    }
    if let missing {
      throw HelperError(.permissionRequired, Self.permissionSentence(missing))
    }
    if let scratchDirectory { _ = try MessagesFiles.directory(scratchDirectory) }
    do {
      return try await provider.invoke(
        operation: name, arguments: arguments, scratchDirectory: scratchDirectory, budget: budget)
    } catch let error as HelperError {
      throw error
    } catch {
      throw effect == .write
        ? HelperError(.outcomeUnknown, "The request may already have taken effect.")
        : HelperError(.failed, "This Mac could not complete that request.")
    }
  }

  private func effect(of name: String, in app: String) throws -> DataEffect {
    guard let operations = tools[app], providers[app] != nil else { throw Self.notServed }
    guard let tool = operations.first(where: { $0.name == name }) else {
      throw HelperError(.unsupported, "This operation is not supported.")
    }
    return tool.readOnly ? .read : .write
  }

  private static let notServed = HelperError(
    .unsupported, "This Mac's Opensteer does not serve that app.")

  /// Each sentence names the app macOS lists, because the person may
  /// have several Opensteer apps in those lists and only this one is the answer.
  static func permissionSentence(_ grant: DataGrant) -> String {
    switch grant {
    case .automation:
      return "Sending in Messages needs macOS Automation permission for Opensteer Apple Data."
    case .fullDiskAccess:
      return "Reading Messages needs macOS Full Disk Access for Opensteer Apple Data."
    case .contacts:
      return "Reading Contacts needs macOS access to Contacts for Opensteer Apple Data."
    case .calendars:
      return "Calendar needs macOS full access to calendars for Opensteer Apple Data."
    case .reminders:
      return "Reminders needs macOS full access to reminders for Opensteer Apple Data."
    }
  }

  static let restartingSentence =
    "Opensteer Apple Data is restarting to finish setup. Try again in a moment."
}
