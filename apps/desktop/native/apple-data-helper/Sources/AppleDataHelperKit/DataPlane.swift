import Foundation
import OpensteerAppleData

/// One operation of an app the helper serves, checked here against what this
/// build implements and what macOS allows before any app is touched, because
/// this process is the one holding the grants.
public struct DataPlane: Sendable {
  private let contracts: [String: [String: DataOperationContract]]
  private let grants: [String: DataAppGrants]
  private let providers: [String: any DataProvider]
  /// Where the grants are read from; macOS itself outside tests.
  let grantReader: any DataGrantReading

  public init(
    contracts: [String: [String: DataOperationContract]],
    grants: [String: DataAppGrants],
    providers: [String: any DataProvider],
    grantReader: any DataGrantReading = DataGrantReader.standard
  ) {
    self.contracts = contracts
    self.grants = grants
    self.providers = providers
    self.grantReader = grantReader
  }

  /// The apps this build serves, each through its own provider.
  public static func standard() -> DataPlane {
    DataPlane(
      contracts: DataContracts.operations,
      grants: DataContracts.grants,
      providers: [
        "apple-calendar": CalendarProvider(),
        "apple-contacts": ContactsProvider(),
        "apple-messages": MessagesProvider(),
        "apple-reminders": RemindersProvider(),
      ]
    )
  }

  /// `data.invoke`, where the Host resolved the access and the Runner checked
  /// the contract already; both are checked again here.
  func invoke(_ params: DataInvokeParams, budget: WorkBudget) async throws -> JSONValue {
    let implemented = try operation(params.operation, of: params.definitionId)
    guard implemented.contract == params.contract, implemented.effect == params.effect else {
      throw HelperError(.unsupported, "This operation comes from a different Opensteer version.")
    }
    if implemented.effect == .write && params.access != .readWrite {
      throw HelperError(.failed, "This app is read only.")
    }
    return try await run(
      params.operation, of: params.definitionId, arguments: params.arguments,
      scratchDirectory: params.scratchDirectory, budget: budget)
  }

  /// One operation, once its grants are held.
  func run(
    _ name: String, of app: String, arguments: [String: JSONValue], scratchDirectory: String?,
    budget: WorkBudget
  ) async throws -> JSONValue {
    let implemented = try operation(name, of: app)
    guard let appGrants = grants[app], let provider = providers[app] else {
      throw Self.notServed
    }
    // Only this operation's grants: any other may be a question macOS is
    // holding for the person, and this call must not wait behind it.
    // `unknown` is for the app to settle before it acts, as Messages does.
    let required = implemented.effect == .write ? appGrants.write : appGrants.read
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
      throw implemented.effect == .write
        ? HelperError(.outcomeUnknown, "The request may already have taken effect.")
        : HelperError(.failed, "This Mac could not complete that request.")
    }
  }

  private func operation(_ name: String, of app: String) throws -> DataOperationContract {
    guard let operations = contracts[app], providers[app] != nil else { throw Self.notServed }
    guard let implemented = operations[name] else {
      throw HelperError(.unsupported, "This operation is not supported.")
    }
    return implemented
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
