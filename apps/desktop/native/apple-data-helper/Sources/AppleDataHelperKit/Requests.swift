import Foundation
import OpensteerAppleData

/// `{id, method, params, timeoutMs?}`, as `AppleDataHelperRequestSchema` in
/// `packages/protocol` spells every message the desktop sends.
struct HelperRequest: Decodable {
  /// `computerUseMaxTimeoutMs` in the protocol.
  static let maxTimeoutMs = 120_000

  let id: Int
  let method: String
  let params: JSONValue
  /// The time left for this request, counted from when it arrived.
  let timeoutMs: Int?

  /// A frame that is not a request has no id to answer, so it throws and the
  /// connection is closed.
  static func decode(_ frame: Data) throws -> HelperRequest {
    let request = try JSONCoding.decoder.decode(Self.self, from: frame)
    guard request.id > 0, (1...maxTimeoutMs).contains(request.timeoutMs ?? 1) else {
      throw HelperError(.failed, "That message was not a request this helper understands.")
    }
    return request
  }

  func budget(receivedAt: Date) -> WorkBudget {
    WorkBudget(requestEnd: timeoutMs.map { receivedAt.addingTimeInterval(Double($0) / 1_000) })
  }

  /// The parameters as the method's own type.
  func decodeParams<T: Decodable>(_ type: T.Type) throws -> T {
    do {
      return try params.decoded(as: T.self)
    } catch {
      throw HelperError(.failed, "The parameters for \(method) were not in the expected shape.")
    }
  }
}

/// `{id, result}` or `{id, error: {code, message}}`.
struct HelperResponse: Encodable {
  struct ErrorBody: Encodable {
    let code: HelperErrorCode
    let message: String
  }

  let id: Int
  var result: AnyEncodable?
  var error: ErrorBody?

  static func success(id: Int, result: some Encodable) -> HelperResponse {
    HelperResponse(id: id, result: AnyEncodable(result))
  }

  static func failure(id: Int, error: HelperError) -> HelperResponse {
    HelperResponse(id: id, error: ErrorBody(code: error.code, message: error.message))
  }
}

/// `data.status` and `data.request`: every grant, as it stands now.
struct DataStatusResult: Encodable {
  let grants: DataGrants
}

/// `data.request` names the one grant the person at this Mac is allowing.
struct DataRequestParams: Decodable {
  let grant: DataGrant
}

/// `data.invoke`: one operation of an app the helper serves, with the access
/// the Host resolved and the contract it expects this build to have.
///
/// Kept for 0.1.998: a Home that predates `builtin-plugins-v1` invokes these
/// apps this way. Removed after `host.integrations.invoke`.
struct DataInvokeParams: Codable, Sendable, Equatable {
  var scratchDirectory: String? = nil
  let access: DataAccess
  let arguments: [String: JSONValue]
  let contract: String
  let definitionId: String
  let effect: DataEffect
  let operation: String
}

struct DataInvokeResult: Encodable {
  let value: JSONValue
}

struct IMessagePollParams: Decodable, Sendable {
  let accountId: String
  let after: IMessagePosition
  let limit: Int
  let owner: String
}

struct IMessageSendParams: Decodable, Sendable {
  let accountId: String
  let key: String
  let owner: String
  let text: String
  let to: String
}

/// `plugins.mcp`: one JSON-RPC message of a plugin this helper serves.
struct PluginsMcpParams: Decodable, Sendable {
  let message: JSONValue
  let pluginId: String
  /// The Runner's private folder for the files of this one call.
  let scratchDirectory: String?
}

struct PluginsMcpResult: Encodable {
  /// Null for a notification, which has no answer.
  @Nullable var message: JSONValue?
}

/// `helper.exit`: whether the process goes, now that this desktop is quitting.
struct HelperExitResult: Encodable {
  let exiting: Bool
}
