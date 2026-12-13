import Foundation

/// JSON contract from the privileged native installer to Desktop. `detail` is
/// deliberately non-optional so Swift never omits the field required by the
/// TypeScript protocol schema.
public struct LockedUseInstallerStatus: Codable, Sendable, Equatable {
  public let state: String
  public let detail: String

  public init(state: String, detail: String) {
    self.state = state
    self.detail = detail
  }
}
