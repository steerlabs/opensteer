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

  /// `writeStart` runs as a change begins and may refuse it, as a cancelled call's fence does.
  func budget(receivedAt: Date, writeStart: (@Sendable () throws -> Void)? = nil) -> WorkBudget {
    WorkBudget(
      requestEnd: timeoutMs.map { receivedAt.addingTimeInterval(Double($0) / 1_000) },
      writeStart: writeStart)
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

/// `plugins.cancel`: the `plugins.mcp` request of the same connection to stop.
struct PluginsCancelParams: Decodable, Sendable {
  let requestId: Int
}

/// Whether nothing of that call can still change anything: stopped before a change, or ended.
struct PluginsCancelResult: Encodable {
  let stopped: Bool
}

/// One `plugins.mcp` call's write fence. Once it is cancelled the call can no longer start a
/// change, and cancelling says whether one had already started.
final class PluginCallFence: @unchecked Sendable {
  static let cancelledSentence = "The call was stopped before anything was changed."

  private let lock = NSLock()
  private var cancelled = false
  private var writing = false

  /// `WorkBudget.startWrite`, as a change of this call begins.
  func startWrite() throws {
    try lock.withLock {
      if cancelled { throw HelperError(.failed, Self.cancelledSentence) }
      writing = true
    }
  }

  /// True when no change of this call had started, and so none ever will.
  func cancel() -> Bool {
    lock.withLock {
      cancelled = true
      return !writing
    }
  }
}

/// `helper.exit`: whether the process goes, now that this desktop is quitting.
struct HelperExitResult: Encodable {
  let exiting: Bool
}
