import Foundation
import OpensteerAppleData

public enum IphoneDispatchFailure: Error, Equatable, Sendable {
  case dropped
  case invalidArguments(String)
  case helper(HelperError)
}

/// The production invocation path shared by the MCP and legacy invoke fronts.
/// iOS supplies the real EventKit/Contacts actors; the non-simulator journey
/// supplies explicitly fake OS actors.
public final class IphoneDispatch: @unchecked Sendable {
  private let lock = NSRecursiveLock()
  private let gate: AdmissionGate
  private let clock: any MonotonicClock
  private let providers: [String: any DataProvider]
  private let onWorkChange: (@Sendable () -> Void)?
  private struct OpenSession {
    let sessionId: String
    let generation: UInt64
  }
  private struct PendingCall {
    let sessionId: String
    let sessionToken: UUID
    let generation: UInt64
    var cancelled: Bool
  }
  private struct Request {
    let ticket: AdmissionTicket
    let sessionId: String?
    let sessionToken: UUID?
    var task: Task<JSONValue, Error>?
    var writeStarted = false
  }
  private enum DispatchAdmission {
    case accepted(AdmissionTicket)
    case refused(AdmissionDecision)
    case dropped
  }
  private var openSessions: [UUID: OpenSession] = [:]
  private var pendingCalls: [String: PendingCall] = [:]
  private var requests: [String: Request] = [:]

  public init(gate: AdmissionGate, clock: any MonotonicClock,
    providers: [String: any DataProvider], onWorkChange: (@Sendable () -> Void)? = nil) {
    self.gate = gate
    self.clock = clock
    self.providers = providers
    self.onWorkChange = onWorkChange
  }

  public func serves(_ definitionId: String) -> Bool {
    InvokeRules.apps.contains(definitionId) && providers[definitionId] != nil
  }

  /// Registers a live MCP session token so admission and write-start can atomically
  /// fence against `cancelSession` and `cancelAll`.
  public func openSession(_ token: UUID, sessionId: String, generation: UInt64) {
    lock.lock()
    openSessions[token] = OpenSession(sessionId: sessionId, generation: generation)
    lock.unlock()
  }

  /// Reserves an MCP call before permission resolution or admission so a concurrent
  /// `notifications/cancelled` or session close stops it before it can be admitted.
  public func prepareCall(callId: String, sessionId: String, sessionToken: UUID, generation: UInt64) -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard openSessions[sessionToken] != nil else { return false }
    pendingCalls[callId] = PendingCall(
      sessionId: sessionId,
      sessionToken: sessionToken,
      generation: generation,
      cancelled: false
    )
    return true
  }

  public func finishCall(_ callId: String) {
    lock.lock()
    pendingCalls.removeValue(forKey: callId)
    lock.unlock()
  }

  public func isPendingCallCancelled(_ callId: String) -> Bool {
    lock.lock(); defer { lock.unlock() }
    return pendingCalls[callId]?.cancelled == true
  }

  public func cancel(_ requestId: String) {
    lock.lock()
    if pendingCalls[requestId] != nil {
      pendingCalls[requestId]?.cancelled = true
    }
    let request = requests[requestId]
    let decision = gate.cancel(request?.ticket)
    let stopped = decision == .notStarted && request?.writeStarted != true
    if stopped { requests.removeValue(forKey: requestId) }
    lock.unlock()
    // A write that crossed its fence still reports its actual outcome.
    if stopped { request?.task?.cancel(); onWorkChange?() }
  }

  /// Ends the session token (when supplied) and cancels every request for that session
  /// that has not crossed its write fence. Returns `true` when no write in the session
  /// had already started, or `false` when an already-started write could not be stopped.
  @discardableResult
  public func cancelSession(_ sessionId: String, token: UUID? = nil) -> Bool {
    lock.lock()
    if let token {
      openSessions.removeValue(forKey: token)
      pendingCalls = pendingCalls.filter { $0.value.sessionToken != token }
    } else {
      let matchingTokens = openSessions.compactMap { $0.value.sessionId == sessionId ? $0.key : nil }
      for matchingToken in matchingTokens {
        openSessions.removeValue(forKey: matchingToken)
      }
      pendingCalls = pendingCalls.filter { $0.value.sessionId != sessionId }
    }
    let matching = requests.filter { _, request in
      if let token {
        return request.sessionToken == token || request.sessionId == sessionId
      }
      return request.sessionId == sessionId
    }
    var cancelled: [Request] = []
    var hasStartedWrite = false
    for (id, request) in matching {
      let decision = gate.cancel(request.ticket)
      if decision == .alreadyStarted || request.writeStarted {
        hasStartedWrite = true
      } else {
        requests.removeValue(forKey: id)
        cancelled.append(request)
      }
    }
    lock.unlock()
    for request in cancelled { request.task?.cancel() }
    if !cancelled.isEmpty { onWorkChange?() }
    return !hasStartedWrite
  }

  public func cancelAll(generation: UInt64? = nil) {
    lock.lock()
    if let generation {
      let matchingTokens = openSessions.compactMap { $0.value.generation == generation ? $0.key : nil }
      for matchingToken in matchingTokens {
        openSessions.removeValue(forKey: matchingToken)
      }
      pendingCalls = pendingCalls.filter { $0.value.generation != generation }
    } else {
      openSessions.removeAll()
      pendingCalls.removeAll()
    }
    let matching = requests.filter { generation == nil || $0.value.ticket.generation == generation }
    var cancelled: [Request] = []
    for (id, request) in matching {
      let decision = gate.cancel(request.ticket)
      if decision != .alreadyStarted && !request.writeStarted {
        requests.removeValue(forKey: id)
        cancelled.append(request)
      }
    }
    lock.unlock()
    for request in cancelled { request.task?.cancel() }
    if !cancelled.isEmpty { onWorkChange?() }
  }

  private func admit(
    _ callId: String,
    sessionId: String?,
    sessionToken: UUID?,
    fence: String,
    timeoutMs: Int,
    effect: DataEffect
  ) -> DispatchAdmission {
    lock.lock(); defer { lock.unlock() }
    let pending = pendingCalls.removeValue(forKey: callId)
    if let sessionToken {
      guard openSessions[sessionToken] != nil else { return .dropped }
    }
    if pending?.cancelled == true { return .dropped }
    guard requests[callId] == nil else { return .refused(.busy) }
    // Admission and registration share a turn with cancel/close/cancelAll, so
    // teardown cannot run between checking the session, accepting a ticket, and
    // finding the task it owns.
    let decision = gate.admit(fence: fence, timeoutMs: timeoutMs, effect: effect)
    switch decision {
    case .accepted(let ticket):
      requests[callId] = Request(ticket: ticket, sessionId: sessionId, sessionToken: sessionToken)
      return .accepted(ticket)
    case .stale, .disconnected:
      return .dropped
    default:
      return .refused(decision)
    }
  }

  private func beginWrite(callId: String, ticket: AdmissionTicket, sessionToken: UUID?) -> WriteStartDecision {
    lock.lock(); defer { lock.unlock() }
    if let sessionToken, openSessions[sessionToken] == nil {
      if let request = requests[callId], request.ticket == ticket, !request.writeStarted {
        _ = gate.cancel(ticket)
        requests.removeValue(forKey: callId)
      }
      return .stale
    }
    guard var request = requests[callId], request.ticket == ticket else { return .stale }
    let decision = gate.beginWrite(ticket)
    if decision == .started {
      request.writeStarted = true
      requests[callId] = request
    }
    return decision
  }

  private func start(_ callId: String, ticket: AdmissionTicket, provider: any DataProvider,
    operation: String, arguments: [String: JSONValue], budget: WorkBudget) -> Task<JSONValue, Error>? {
    lock.lock(); defer { lock.unlock() }
    guard requests[callId]?.ticket == ticket else { return nil }
    let task = Task {
      try Task.checkCancellation()
      return try await provider.invoke(operation: operation, arguments: arguments, budget: budget)
    }
    requests[callId]?.task = task
    return task
  }

  private func forget(_ callId: String, ticket: AdmissionTicket) {
    lock.lock(); defer { lock.unlock() }
    if requests[callId]?.ticket == ticket { requests.removeValue(forKey: callId) }
  }

  /// Runs one built-in plugin tool call through the shared admission, permission,
  /// effect, concurrency, and work-budget gates used by both MCP and invoke.
  public func execute(
    callId: String,
    sessionId: String? = nil,
    sessionToken: UUID? = nil,
    fence: AuxiliaryFence,
    receivedAt: UInt64,
    timeoutMs: Int,
    definitionId: String,
    operation: String,
    contract: String? = nil,
    effect: DataEffect,
    access: DataAccess? = nil,
    arguments: [String: JSONValue],
    permission: IphonePermission,
    deviceName: String
  ) async -> Result<JSONValue, IphoneDispatchFailure> {
    let elapsed = Int((clock.now() - receivedAt) / 1_000_000)
    let remainingMs = timeoutMs - elapsed
    let ticket: AdmissionTicket
    switch admit(callId, sessionId: sessionId, sessionToken: sessionToken, fence: fence.tag, timeoutMs: remainingMs, effect: effect) {
    case .accepted(let accepted):
      ticket = accepted
    case .dropped:
      return .failure(.dropped)
    case .refused(let decision):
      let sentence = decision == .background ? AdmissionGate.backgroundSentence(name: deviceName)
        : "This iPhone could not start that request."
      return .failure(.helper(HelperError(.failed, sentence)))
    }
    onWorkChange?()
    defer { forget(callId, ticket: ticket); onWorkChange?() }

    if let refusal = InvokeRules.validate(definitionId: definitionId, operation: operation,
      contract: contract, effect: effect, access: access, permission: permission) {
      guard gate.complete(ticket) else { return .failure(.dropped) }
      switch refusal {
      case .unsupported:
        return .failure(.helper(HelperError(.unsupported, "This operation comes from a different Opensteer version.")))
      case .readOnly:
        return .failure(.helper(HelperError(.failed, "This app is read only.")))
      case .permissionRequired:
        let status = InvokeRules.permissionStatus(permission, app: definitionId)
        return .failure(.helper(HelperError(
          .permissionRequired,
          status.detail ?? "Allow this app in iPhone Settings.",
          remedy: status.remedy
        )))
      }
    }
    guard let provider = providers[definitionId] else {
      guard gate.complete(ticket) else { return .failure(.dropped) }
      return .failure(.helper(HelperError(.unsupported, "This iPhone does not serve that app.")))
    }
    let budget = WorkBudget(requestEnd: Date().addingTimeInterval(Double(max(0, remainingMs - 1_000)) / 1_000),
      writeStart: { [self] in
        switch self.beginWrite(callId: callId, ticket: ticket, sessionToken: sessionToken) {
        case .started:
          return
        case .stale:
          throw CancellationError()
        case .background, .leaseExpired, .deadline:
          throw HelperError(.failed, AdmissionGate.backgroundSentence(name: deviceName))
        }
      })
    do {
      guard let task = start(callId, ticket: ticket, provider: provider,
        operation: operation, arguments: arguments, budget: budget) else { return .failure(.dropped) }
      let value = try await task.value
      guard gate.complete(ticket) else { return .failure(.dropped) }
      return .success(value)
    } catch let error as IphoneArgumentsError {
      guard gate.complete(ticket) else { return .failure(.dropped) }
      return .failure(.invalidArguments(error.message))
    } catch let error as HelperError {
      guard gate.complete(ticket) else { return .failure(.dropped) }
      return .failure(.helper(error))
    } catch {
      guard gate.complete(ticket) else { return .failure(.dropped) }
      let mapped = InvokeRules.providerError(effect: effect)
      let code: HelperErrorCode = mapped.code == .outcomeUnknown ? .outcomeUnknown : .failed
      return .failure(.helper(HelperError(code, mapped.message)))
    }
  }

  /// Kept for 0.1.998: older Homes call built-in iPhone providers through `host.integrations.invoke`.
  /// Removal order: Homes stop sending invoke to iPhones with `builtin-plugins-v1` first; drop
  /// `run(_:fence:receivedAt:permission:deviceName:)` once no supported Home is 0.1.998 or older.
  public func run(_ frame: [String: Any], fence: AuxiliaryFence, receivedAt: UInt64,
    permission: IphonePermission, deviceName: String) async -> [String: Any]? {
    guard let requestId = frame["requestId"] as? String, !requestId.isEmpty else { return nil }
    let invoke: IphoneInvoke
    do { invoke = try IphoneWire.invoke(frame, expected: fence) }
    catch { return IphoneWire.error(fence, requestId: requestId, code: "invalid-arguments",
      message: "These arguments could not be read.") }
    let outcome = await execute(
      callId: requestId,
      fence: fence,
      receivedAt: receivedAt,
      timeoutMs: invoke.timeoutMs,
      definitionId: invoke.definitionId,
      operation: invoke.operation,
      contract: invoke.contract,
      effect: invoke.effect,
      access: invoke.access,
      arguments: invoke.arguments,
      permission: permission,
      deviceName: deviceName
    )
    switch outcome {
    case .success(let value):
      return IphoneWire.result(fence, requestId: requestId, value: value)
    case .failure(.dropped):
      return nil
    case .failure(.invalidArguments(let message)):
      return IphoneWire.error(fence, requestId: requestId, code: "invalid-arguments", message: message)
    case .failure(.helper(let error)):
      let code: String
      switch error.code {
      case .permissionRequired: code = "permission-required"
      case .unsupported: code = "unsupported"
      case .outcomeUnknown: code = "outcome-unknown"
      default: code = "failed"
      }
      return IphoneWire.error(fence, requestId: requestId, code: code, message: error.message)
    }
  }
}
