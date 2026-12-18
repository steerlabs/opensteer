import Foundation

public enum DataEffect: String, Codable, Sendable {
  case read, write
}

public enum DataGrant: String, Codable, Sendable, CaseIterable {
  case automation, calendars, contacts, reminders
  case fullDiskAccess = "full-disk-access"
}

public enum DataGrantState: String, Codable, Sendable {
  case granted, requestable, denied, unknown
}

public struct DataAppGrants: Codable, Sendable, Equatable {
  public let read: [DataGrant]
  public let write: [DataGrant]
  public init(read: [DataGrant], write: [DataGrant]) {
    self.read = read
    self.write = write
  }
}

public protocol DataProvider: Sendable {
  func invoke(operation: String, arguments: [String: JSONValue], scratchDirectory: String?, budget: WorkBudget) async throws -> JSONValue
  func invoke(operation: String, arguments: [String: JSONValue], budget: WorkBudget) async throws -> JSONValue
}

public extension DataProvider {
  func invoke(operation: String, arguments: [String: JSONValue], scratchDirectory: String?, budget: WorkBudget) async throws -> JSONValue {
    try await invoke(operation: operation, arguments: arguments, budget: budget)
  }
}
