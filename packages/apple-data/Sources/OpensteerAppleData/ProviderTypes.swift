import Foundation

public enum DataEffect: String, Codable, Sendable {
  case read, write
}

public protocol DataProvider: Sendable {
  func invoke(operation: String, arguments: [String: JSONValue], budget: WorkBudget) async throws
    -> JSONValue
}
