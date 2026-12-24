import CryptoKit
import Foundation
import IphoneAppsCore
import OpensteerAppleData

// This process links the production signing and wire sources. Its input is a
// TypeScript-generated vector; its output is checked by the Host's real parsers
// and verifiers. No identity or OS port is substituted into the signing path.
func object(_ value: Any?, _ name: String) throws -> [String: Any] {
  guard let value = value as? [String: Any] else { throw IphoneWireError.missing(name) }
  return value
}
func string(_ value: Any?, _ name: String) throws -> String {
  guard let value = value as? String else { throw IphoneWireError.missing(name) }
  return value
}
func bytes(_ hex: String) throws -> Data {
  guard hex.count == 64 else { throw IphoneWireError.invalid("seed") }
  let characters = Array(hex)
  return try Data(stride(from: 0, to: 64, by: 2).map { offset in
    guard let value = UInt8(String(characters[offset...offset + 1]), radix: 16) else {
      throw IphoneWireError.invalid("seed")
    }
    return value
  })
}
func challenge(_ frame: [String: Any]) throws -> ProofChallenge {
  ProofChallenge(challengeId: try string(frame["challengeId"], "challengeId"),
    nonce: try string(frame["nonce"], "nonce"),
    hostSessionId: try string(frame["hostSessionId"], "hostSessionId"),
    expiresAt: try string(frame["expiresAt"], "expiresAt"))
}

// `mcp`: the Home's `integrations` frames in, one a line, and this iPhone's out, until the input
// ends. Only the apps behind the sessions are stand-ins.
if CommandLine.arguments.dropFirst().first == "mcp" {
  do {
    try await McpConversation.run()
    exit(0)
  } catch {
    FileHandle.standardError.write(Data("iPhone MCP failure: \(error)\n".utf8))
    exit(1)
  }
}

do {
  let source = FileHandle.standardInput.readDataToEndOfFile()
  let input = try object(JSONSerialization.jsonObject(with: source), "input")
  let runner = try Curve25519.Signing.PrivateKey(rawRepresentation: bytes(string(input["runnerSeed"], "runnerSeed")))
  let descriptor = try object(input["descriptor"], "descriptor")
  let mainChallenge = try challenge(object(input["challenge"], "challenge"))
  let auxChallenge = try challenge(object(input["auxiliaryChallenge"], "auxiliaryChallenge"))
  let token = try string(input["token"], "token")
  let ticket = try string(input["ticket"], "ticket")
  let fence = try AuxiliaryFence(object(input["fence"], "fence"))
  let runnerId = try string(descriptor["runnerId"], "runnerId")
  let bootId = try string(descriptor["bootId"], "bootId")
  let actual: [String: Any] = [
    "publicKeyPem": IphoneProofs.publicKeyPem(runner),
    "keyId": IphoneProofs.keyId(runner),
    "authentication": try IphoneProofs.authenticate(runner, challenge: mainChallenge, descriptor: descriptor),
    "enrollment": try IphoneProofs.enroll(runner, challenge: mainChallenge, descriptor: descriptor, token: token),
    "auxiliary": try IphoneProofs.auxiliary(runner, challenge: auxChallenge, runnerId: runnerId, bootId: bootId, ticket: ticket),
  ]
  let expected = try object(input["expected"], "expected")
  let challengeFields: [Any] = ["challengeId", mainChallenge.challengeId,
    "challengeNonce", mainChallenge.nonce, "hostSessionId", mainChallenge.hostSessionId,
    "challengeExpiresAt", mainChallenge.expiresAt, "descriptor", descriptor]
  let transcripts: [String: Data] = [
    "authentication": try IphoneProofs.canonicalJSON(["opensteer-runner-auth-v2"] + challengeFields),
    "enrollment": try IphoneProofs.canonicalJSON(["opensteer-runner-enroll-v2"] + challengeFields +
      ["publicKeyFingerprint", IphoneProofs.keyId(runner), "enrollmentTokenHash", IphoneProofs.tokenDigest(token)]),
    "auxiliary": try IphoneProofs.canonicalJSON(["opensteer-runner-auxiliary-v1",
      "challengeId", auxChallenge.challengeId, "challengeNonce", auxChallenge.nonce,
      "hostSessionId", auxChallenge.hostSessionId, "challengeExpiresAt", auxChallenge.expiresAt,
      "challengeModule", "integrations", "runnerId", runnerId, "bootId", bootId,
      "module", "integrations", "ticketDigest", IphoneProofs.tokenDigest(ticket)]),
  ]
  var matches: [String: Bool] = [:]
  for name in ["publicKeyPem", "keyId"] {
    matches[name] = actual[name] as? String == expected[name] as? String
  }
  var rejectsTampering: [String: [String: Bool]] = [:]
  // CryptoKit intentionally randomizes Ed25519 signatures. Verify the other
  // implementation's signatures over the exact transcript, not byte equality.
  // https://developer.apple.com/documentation/cryptokit/curve25519/signing/privatekey/signature(for:)
  for (name, transcript) in transcripts {
    let encoded = try string(expected[name], name)
      .replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    guard let signature = Data(base64Encoded: encoded + String(repeating: "=", count: (4 - encoded.count % 4) % 4)),
      signature.count == 64 else { throw IphoneWireError.invalid(name) }
    let publicKey = runner.publicKey
    let wrongKey = Curve25519.Signing.PrivateKey().publicKey
    var changedSignature = signature
    changedSignature[0] ^= 1
    matches[name] = publicKey.isValidSignature(signature, for: transcript)
    rejectsTampering[name] = [
      "wrongKey": !wrongKey.isValidSignature(signature, for: transcript),
      "changedData": !publicKey.isValidSignature(signature, for: transcript + Data([0])),
      "changedSignature": !publicKey.isValidSignature(changedSignature, for: transcript),
    ]
  }
  let mcpSessionId = "11111111-1111-4111-8111-111111111111"
  let producedDescriptor = IphoneProofs.descriptor(
    bootId: bootId,
    runnerId: runnerId,
    name: try string(descriptor["name"], "name"),
    runtimeVersion: try string(descriptor["runtimeVersion"], "runtimeVersion")
  )
  let frames: [String: Any] = [
    "enroll": try IphoneWire.authenticateFrame(challenge: mainChallenge, descriptor: descriptor, key: runner, token: token),
    "authenticate": try IphoneWire.authenticateFrame(challenge: mainChallenge, descriptor: descriptor, key: runner, token: nil),
    "auxiliary": try IphoneWire.auxiliaryAuthenticateFrame(challenge: auxChallenge, key: runner,
      runnerId: runnerId, bootId: bootId, ticket: ticket),
    "heartbeat": IphoneWire.heartbeat(fence.primary, sentAt: try string(input["sentAt"], "sentAt")),
    "modules": IphoneWire.modulesReport(fence.primary, checkedAt: try string(input["sentAt"], "sentAt")),
    "facts": IphoneWire.deviceFacts(fence.primary, permissions: PhoneFeatures.facts(["calendar": .writeOnly,
      "contacts": .limited, "reminders": .denied], locationAccuracy: nil)),
    "mcpOpened": IphoneWire.mcpOpened(fence, sessionId: mcpSessionId),
    "mcpMessage": IphoneWire.mcpMessage(fence, sessionId: mcpSessionId, message: .object([
      "jsonrpc": .string("2.0"),
      "id": .number(1),
      "result": .object([:]),
    ])),
    "mcpClosed": IphoneWire.mcpClosed(fence, sessionId: mcpSessionId, confirmed: true),
    "mcpClosedError": IphoneWire.mcpClosed(
      fence,
      sessionId: mcpSessionId,
      code: .unapproved,
      message: IphoneMcpSessions.unapprovedMessage,
      confirmed: true
    ),
  ]
  let device = try object(input["device"], "device")
  let devices: [String: Any] = [
    "bind": try IphoneProofs.deviceSessionBind(runner, deploymentId: try string(device["deploymentId"], "deploymentId"),
      runnerId: runnerId, sessionId: try string(device["sessionId"], "sessionId"), issuedAt: try string(device["issuedAt"], "issuedAt")),
    "leave": try IphoneProofs.deviceLeave(runner, deploymentId: try string(device["deploymentId"], "deploymentId"),
      runnerId: runnerId, issuedAt: try string(device["issuedAt"], "issuedAt")),
  ]
  let result = [
    "actual": actual,
    "descriptor": producedDescriptor,
    "devices": devices,
    "matches": matches,
    "frames": frames,
    "rejectsTampering": rejectsTampering,
  ] as [String: Any]
  FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]))
} catch {
  FileHandle.standardError.write(Data("iPhone vector failure: \(error)\n".utf8))
  exit(1)
}
