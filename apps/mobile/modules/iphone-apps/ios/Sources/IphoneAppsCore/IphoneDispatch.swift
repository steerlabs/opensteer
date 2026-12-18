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
  private struct Request {
    let ticket: AdmissionTicket
    let sessionId: String?
    var task: Task<JSONValue, Error>?
  }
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

  public func cancel(_ requestId: String) {
    lock.lock()
    let request = requests[requestId]
    let decision = gate.cancel(request?.ticket)
    if decision == .notStarted { requests.removeValue(forKey: requestId) }
    lock.unlock()
    // A write that crossed its fence still reports its actual outcome.
    if decision == .notStarted { request?.task?.cancel(); onWorkChange?() }
  }

  public func cancelSession(_ sessionId: String) {
    lock.lock()
    let matching = requests.filter { $0.value.sessionId == sessionId }
    var cancelled: [Request] = []
    for (id, request) in matching {
      if gate.cancel(request.ticket) != .alreadyStarted {
        requests.removeValue(forKey: id)
        cancelled.append(request)
      }
    }
    lock.unlock()
    for request in cancelled { request.task?.cancel() }
    if !cancelled.isEmpty { onWorkChange?() }
  }

  public func cancelAll(generation: UInt64? = nil) {
    lock.lock()
    let removed = requests.filter { generation == nil || $0.value.ticket.generation == generation }
    for (id, request) in removed {
      _ = gate.cancel(request.ticket)
      requests.removeValue(forKey: id)
    }
    lock.unlock()
    for request in removed.values { request.task?.cancel() }
    if !removed.isEmpty { onWorkChange?() }
  }

  private func admit(_ callId: String, sessionId: String?, fence: String, timeoutMs: Int, effect: DataEffect) -> AdmissionDecision {
    lock.lock(); defer { lock.unlock() }
    guard requests[callId] == nil else { return .busy }
    // Admission and registration share a turn with cancelAll, so teardown
    // cannot run between accepting a ticket and finding the task it owns.
    let decision = gate.admit(fence: fence, timeoutMs: timeoutMs, effect: effect)
    if let ticket = decision.ticket { requests[callId] = Request(ticket: ticket, sessionId: sessionId) }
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
    let decision = admit(callId, sessionId: sessionId, fence: fence.tag, timeoutMs: remainingMs, effect: effect)
    guard let ticket = decision.ticket else {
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
      writeStart: { [gate] in
        guard gate.beginWrite(ticket) == .started else {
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
