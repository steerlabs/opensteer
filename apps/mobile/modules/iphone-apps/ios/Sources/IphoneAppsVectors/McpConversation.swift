import Foundation
import IphoneAppsCore
import OpensteerAppleData

/// An app that answers with what it was asked, or fails in each way an app can.
private struct EchoProvider: DataProvider {
  private struct Unexpected: Error {}

  func invoke(
    operation: String, arguments: [String: JSONValue], budget: WorkBudget
  ) async throws -> JSONValue {
    switch arguments["fail"] {
    case .string("arguments"): throw IphoneArgumentsError("These arguments are wrong.")
    case .string("helper"): throw HelperError(.failed, "This iPhone could not do that.")
    case .string("unexpected"): throw Unexpected()
    default:
      return .object(["operation": .string(operation), "arguments": .object(arguments)])
    }
  }
}

/// The phone's real MCP sessions, over standard input and output in place of its socket.
enum McpConversation {
  /// Contacts is the app iOS has not shared; the rest are.
  private static let permission: @Sendable (String) -> IphonePermission = {
    $0 == "apple-contacts" ? .denied : .granted
  }

  static func run() async throws {
    let clock = SystemContinuousClock()
    var serving: (sessions: IphoneMcpSessions, gate: AdmissionGate, fence: AuxiliaryFence)?
    while let line = readLine(strippingNewline: true) {
      let frame = try object(JSONSerialization.jsonObject(with: Data(line.utf8)), "frame")
      if serving == nil {
        let fence = try AuxiliaryFence(frame)
        let gate = AdmissionGate(
          runnerId: fence.primary.runnerId, bootId: fence.primary.bootId, clock: clock)
        gate.activate()
        gate.attach(fence: fence.tag, leaseSeconds: 60)
        let dispatch = IphoneDispatch(
          gate: gate, clock: clock,
          providers: Dictionary(
            uniqueKeysWithValues: InvokeRules.apps.map { ($0, EchoProvider()) }))
        serving = (IphoneMcpSessions(dispatch: dispatch, serverVersion: "0.1.999"), gate, fence)
      }
      guard let (sessions, gate, fence) = serving else { continue }
      let answer: [String: Any]?
      switch try string(frame["type"], "type") {
      case "host.integrations.mcp.open":
        answer = try sessions.open(frame, fence: fence, gateGeneration: gate.generation)
      case "host.integrations.mcp.message":
        answer = try await sessions.message(
          frame, fence: fence, receivedAt: clock.now(), permission: permission,
          deviceName: "iPhone")
      case "host.integrations.mcp.close":
        answer = try sessions.close(frame, fence: fence)
      case let other: throw IphoneWireError.invalid(other)
      }
      guard let answer else { continue }
      FileHandle.standardOutput.write(try FrameDecoder.encode(answer) + Data("\n".utf8))
    }
  }
}
