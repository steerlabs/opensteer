import XCTest
import CryptoKit
@testable import IphoneAppsCore

final class PhoneBrowserTransportTests: XCTestCase {
  func testFreshOpeningAndLaterAgentAllocationKeepEstablishedProfileAfterExpiry() throws {
    let fixture = try vector("attach-tickets")
    let fences = try vector("fences")
    let clock = BrowserTestClock((fixture["now"] as! NSNumber).int64Value)
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let ledger = try PhoneBrowserReplayLedger(directory: directory)
    let connection = PhoneBrowserConnection(now: { clock.now })
    try connection.configure(epoch: 0, runtimeId: "phone", ledger: ledger)
    defer { connection.offline(reason: "test-finished") }
    let key = Curve25519.Signing.PrivateKey()
    var welcome = fences["welcome"] as! [String: Any]
    welcome["streamLeaseExpiresAt"] = "2026-11-09T12:02:00.000Z"
    welcome["browserWireVersion"] = 2
    welcome["browserAttachPublicKeys"] = [["keyId": "test", "publicKeyPem": IphoneProofs.publicKeyPem(key)]]
    var events: [[String: Any]] = []
    connection.setObserver { events.append($0) }
    try connection.adopt(welcome, sender: { _, completed in completed(nil) }, close: {})
    let fence = fences["fence"] as! [String: Any]
    let capability: [String: Any] = ["runtimeId": "phone", "capabilityGeneration": 1, "capabilityLeaseId": "bcl_11111111-1111-4111-8111-111111111111"]
    try connection.receive(fence.merging(["type": "capability.grant", "requestId": "grant", "lease": capability.merging(["expiresAt": "2026-11-09T12:02:00.000Z"]) { _, next in next }]) { _, next in next })
    let channel = "bch_11111111-1111-4111-8111-111111111111"
    func client(_ message: [String: Any]) throws {
      try connection.receive(fence.merging(["type": "browser.client-message", "channelId": channel, "capability": capability, "message": message]) { _, next in next })
    }
    func commit(_ claims: [String: Any], initial: Bool) throws -> String {
      let header = IphoneProofs.base64url(try JSONSerialization.data(withJSONObject: ["alg": "EdDSA", "kid": "test", "typ": "opensteer-browser-attach+jwt"]))
      let body = header + "." + IphoneProofs.base64url(try JSONSerialization.data(withJSONObject: claims))
      let token = body + "." + IphoneProofs.base64url(try key.signature(for: Data(body.utf8)))
      if initial {
        try connection.receive(fence.merging(["type": "browser.attach", "requestId": "attach", "channelId": channel, "capability": capability, "attachTicket": token]) { _, next in next })
      } else {
        try client(["type": "cdp.command", "requestId": "open", "command": ["method": "Opensteer.openTab", "parameters": ["operationAuthority": token]]])
      }
      let handle = initial ? (events.last!["message"] as! [String: Any])["attachHandle"] as! String : events.last!["authorityHandle"] as! String
      let verified = try connection.verifyAttach(epoch: 0, attachHandle: handle)
      let transition = try ledger.snapshot().claiming(nonce: claims["nonce"] as! String, expiresAt: try PhoneBrowserAdmission.milliseconds(claims, "expiresAt"), now: clock.now, capacity: ledger.capacity)
      let proposed = try JSONSerialization.jsonObject(with: JSONEncoder().encode(transition)) as! [String: Any]
      return try connection.commitAttach(epoch: 0, attachHandle: handle, claimsDigest: verified["claimsDigest"] as! String, replayTransition: proposed)
    }
    var claims = fixture["claims"] as! [String: Any]
    let binding: [String: Any] = ["version": 1, "deploymentId": "dep_11111111-1111-4111-8111-111111111111", "runnerId": "rnr_11111111-1111-4111-8111-111111111111", "storageInstanceId": "11111111-1111-4111-8111-111111111111", "profileId": "bpr_11111111-1111-4111-8111-111111111111", "bindingId": "11111111-1111-4111-8111-111111111111", "engine": "wkwebview"]
    let identity: [String: Any] = ["kind": "profile-local", "binding": binding, "initialized": false, "readyUrl": "https://example.test/"]
    claims["identity"] = identity
    let initial = try commit(claims, initial: true)
    clock.advance(21000)
    XCTAssertThrowsError(try connection.permit(initial, epoch: 0))
    claims["identity"] = ["kind": "fresh"]
    claims["nonce"] = "fresh-opening-nonce-1111111111"
    claims["issuedAt"] = "2026-11-09T12:00:21.000Z"
    claims["expiresAt"] = "2026-11-09T12:01:21.000Z"
    claims["operationExpiresAt"] = "2026-11-09T12:00:39.000Z"
    claims["remainingBudgetMs"] = 18000
    let operation = try commit(claims, initial: false)
    XCTAssertEqual(try connection.permit(operation, epoch: 0).claims["identity"] as? NSDictionary, identity as NSDictionary)
    clock.advance(19000)
    XCTAssertThrowsError(try connection.permit(operation, epoch: 0))
    let attachment = UUID().uuidString
    let actor = UUID().uuidString
    let session = claims["sessionId"] as! String
    try client(["type": "agent.attach", "sessionId": session, "attachmentId": attachment, "actorToken": actor, "backend": "actions"])
    try client(["type": "agent.action", "attachmentId": attachment, "actorToken": actor, "requestId": "later", "request": ["sessionId": session, "timeoutMs": 30000, "action": ["type": "surface.open"]]])
    XCTAssertEqual(try connection.permit("action:later", epoch: 0).claims["identity"] as? NSDictionary, identity as NSDictionary)
    try connection.detachAgent(epoch: 0, attachmentId: attachment)
    XCTAssertThrowsError(try connection.permit("action:later", epoch: 0))
  }
  private func vector(_ name: String) throws -> [String: Any] {
    var root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    while root.path != "/" {
      let file = root.appendingPathComponent("packages/browser-core/test-vectors/\(name).v1.json")
      if FileManager.default.fileExists(atPath: file.path) {
        return try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as! [String: Any]
      }
      root.deleteLastPathComponent()
    }
    throw NSError(domain: "Missing shared vectors", code: 1)
  }

  func testAllTicketVectors() throws {
    let fixture = try vector("attach-tickets")
    let keys = [["keyId": "fixture", "publicKeyPem": fixture["publicKeyPem"]!]]
    for test in fixture["cases"] as! [[String: Any]] {
      let operation = {
        try PhoneBrowserTickets.verify(test["token"] as! String, keys: keys,
          runtimeId: test["runtimeId"] as? String ?? fixture["runtimeId"] as! String,
          now: (test["now"] as? NSNumber ?? fixture["now"] as! NSNumber).int64Value)
      }
      if test["accepted"] as! Bool {
        XCTAssertEqual(try operation().claims as NSDictionary, (test["claims"] ?? fixture["claims"]) as! NSDictionary, test["name"] as! String)
      } else {
        XCTAssertThrowsError(try operation(), test["name"] as! String)
      }
    }
  }

  func testAdmitsTheDescriptorJavaScriptAdvertises() throws {
    let ios = try vector("phone-descriptors")["ios"] as! [String: Any]
    let browser = ios["browser"] as! [String: Any]
    let qualification = ios["qualification"] as! [String: Any]
    XCTAssertEqual(browser["tabPreview"] as? Int, 1)
    XCTAssertEqual(browser["actorClaim"] as? Int, 1)
    XCTAssertEqual(browser["ownPages"] as? Int, 1)
    XCTAssertEqual(browser["personTransportReattach"] as? Int, 1)
    XCTAssertEqual(try PhoneBrowserValidation.descriptor(browser, qualification: qualification),
      (browser["localProfileStorage"] as! [String: Any])["storageInstanceId"] as? String)
    XCTAssertThrowsError(try PhoneBrowserValidation.descriptor(browser.merging(["unknown": 1]) { _, next in next }, qualification: qualification))
    XCTAssertThrowsError(try PhoneBrowserValidation.descriptor(browser.merging(["tabPreview": 2]) { _, next in next }, qualification: qualification))
    XCTAssertThrowsError(try PhoneBrowserValidation.descriptor(browser.merging(["actorClaim": 2]) { _, next in next }, qualification: qualification))
    XCTAssertThrowsError(try PhoneBrowserValidation.descriptor(browser.merging(["ownPages": 2]) { _, next in next }, qualification: qualification))
    XCTAssertThrowsError(try PhoneBrowserValidation.descriptor(browser.merging(["personTransportReattach": true]) { _, next in next }, qualification: qualification))
    XCTAssertThrowsError(try PhoneBrowserValidation.descriptor(browser, qualification: qualification.merging(["agentActions": false]) { _, next in next }))
  }

  func testTicketClaimsAcceptValidActorAndReattachAndRejectInvalid() throws {
    let fixture = try vector("attach-tickets")
    let base = fixture["claims"] as! [String: Any]
    for actor in ["person", "agent"] {
      var valid = base
      valid["actor"] = actor
      valid["reattach"] = true
      XCTAssertNoThrow(try PhoneBrowserTickets.validateClaims(valid))
    }
    for invalid: [String: Any] in [
      ["reattach": false],
      ["reattach": 1],
      ["reattach": "true"],
      ["actor": "other"],
      ["actor": 1],
      ["actor": true],
      ["actor": ["kind": "person"]],
    ] {
      XCTAssertThrowsError(try PhoneBrowserTickets.validateClaims(base.merging(invalid) { _, next in next }))
    }
  }

  func testSignedInvalidClaimsAndNoncanonicalSignatureAreRefused() throws {
    let fixture = try vector("attach-tickets")
    let key = Curve25519.Signing.PrivateKey()
    let header = IphoneProofs.base64url(try JSONSerialization.data(withJSONObject: ["alg": "EdDSA", "kid": "test", "typ": "opensteer-browser-attach+jwt"]))
    let keys: [[String: Any]] = [["keyId": "test", "publicKeyPem": IphoneProofs.publicKeyPem(key)]]
    let claims = fixture["claims"] as! [String: Any]
    for patch: [String: Any] in [["unknown": true], ["wireVersion": true], ["viewport": ["width": true, "height": 100]],
      ["initialNavigation": ["operationKey": "open", "url": "https://person:secret@example.test"]],
      ["identity": ["kind": "profile-local", "binding": [:], "initialized": true, "readyUrl": "about:blank"]]] {
      let payload = IphoneProofs.base64url(try JSONSerialization.data(withJSONObject: claims.merging(patch) { _, next in next }))
      let signed = header + "." + payload
      let token = signed + "." + IphoneProofs.base64url(try key.signature(for: Data(signed.utf8)))
      XCTAssertThrowsError(try PhoneBrowserTickets.verify(token, keys: keys, runtimeId: "phone", now: 1794225600000))
    }
    let valid = (fixture["cases"] as! [[String: Any]])[0]["token"] as! String
    let fixtureKeys = [["keyId": "fixture", "publicKeyPem": fixture["publicKeyPem"]!]]
    XCTAssertThrowsError(try PhoneBrowserTickets.verify(String(valid.dropLast()) + "B", keys: fixtureKeys, runtimeId: "phone", now: 1794225600000))
    XCTAssertThrowsError(try PhoneBrowserTickets.verify(String(repeating: "a", count: 16_385), keys: fixtureKeys, runtimeId: "phone", now: 1794225600000))
  }

  func testEditingVersionTwoAsDoubleStillRequiresAndAdmitsClipboard() throws {
    let fixture = try vector("attach-tickets")
    var claims = fixture["claims"] as! [String: Any]
    claims["editingVersion"] = Double(2.0)
    claims["clipboard"] = true
    XCTAssertNoThrow(try PhoneBrowserTickets.validateClaims(claims))
    claims.removeValue(forKey: "clipboard")
    XCTAssertThrowsError(try PhoneBrowserTickets.validateClaims(claims))
  }

  func testFenceVectorsAndQueuedEpochRefusal() throws {
    let fixture = try vector("fences")
    let fields = fixture["fence"] as! [String: Any]
    let now = (fixture["now"] as! NSNumber).int64Value
    let state = PhoneBrowserAdmission()
    try state.setEpoch(1)
    try state.adopt(fixture["welcome"] as! [String: Any], now: now)
    for test in fixture["comparisons"] as! [[String: Any]] {
      let changed = fields.merging(test["patch"] as! [String: Any]) { _, new in new }
      XCTAssertEqual(state.accepts(changed, epoch: 1, now: now), test["accepted"] as! Bool)
    }
    XCTAssertFalse(state.accepts(fields, epoch: 1, now: now + 1000))
    try state.renew(until: now + 2000, now: now + 999)
    XCTAssertTrue(state.accepts(fields, epoch: 1, now: now + 1000))
    state.retire()
    XCTAssertFalse(state.accepts(fields, epoch: 1, now: now))
    XCTAssertThrowsError(try state.setEpoch(1))
    try state.setEpoch(3)
    XCTAssertFalse(state.accepts(fields, epoch: 3, now: now))
  }

  func testReplayVectorsAndDurability() throws {
    let fixture = try vector("fences")["replay"] as! [String: Any]
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let ledger = try PhoneBrowserReplayLedger(directory: directory, capacity: 1)
    for test in fixture["cases"] as! [[String: Any]] {
      let operation = {
        try ledger.claim(nonce: test["nonce"] as! String,
          expiresAt: (test["expiresAt"] as? NSNumber ?? fixture["expiresAt"] as! NSNumber).int64Value,
          now: (test["now"] as! NSNumber).int64Value)
      }
      if test["accepted"] as! Bool { XCTAssertNoThrow(try operation()) }
      else { XCTAssertThrowsError(try operation()) }
    }
    let restarted = try PhoneBrowserReplayLedger(directory: directory, capacity: 1)
    XCTAssertEqual(try ledger.snapshot(), try restarted.snapshot())
    XCTAssertThrowsError(try restarted.claim(nonce: "fixture-replay-nonce-0001", expiresAt: 1794225603000, now: 1794225601000))
    XCTAssertThrowsError(try restarted.claim(nonce: "fixture-replay-nonce-0003", expiresAt: 1794225603000, now: 1794225601000))
    let file = directory.appendingPathComponent("replay.json")
    try Data("broken".utf8).write(to: file)
    XCTAssertThrowsError(try PhoneBrowserReplayLedger(directory: directory))
    try FileManager.default.removeItem(at: file)
    XCTAssertThrowsError(try PhoneBrowserReplayLedger(directory: directory))
    try FileManager.default.removeItem(at: directory)
    XCTAssertThrowsError(try PhoneBrowserReplayLedger(directory: directory, allowCreate: false))
  }

  func testWelcomeAcceptsOnlyOldOrPhoneGrantAndSignsBrowserProof() throws {
    let fixture = try vector("fences")
    var welcome = fixture["welcome"] as! [String: Any]
    welcome["type"] = "host.welcome"
    welcome["connectionLeaseExpiresAt"] = welcome["streamLeaseExpiresAt"]
    let runner = welcome["runnerId"] as! String
    let boot = welcome["bootId"] as! String
    for modules in [["integrations"], ["browser", "integrations"], ["integrations", "browser"]] {
      welcome["allowedModules"] = modules
      XCTAssertEqual(try IphoneWire.primaryWelcome(welcome, runnerId: runner, bootId: boot).allowedModules, modules)
    }
    for modules in [[], ["browser"], ["agents", "integrations"], ["integrations", "integrations"]] {
      welcome["allowedModules"] = modules
      XCTAssertThrowsError(try IphoneWire.primaryWelcome(welcome, runnerId: runner, bootId: boot))
    }
    let key = Curve25519.Signing.PrivateKey()
    let challenge = ProofChallenge(challengeId: "challenge", nonce: "nonce", hostSessionId: "host", expiresAt: "2026-11-09T12:00:01.000Z")
    let browser = try IphoneProofs.auxiliary(key, challenge: challenge, runnerId: runner, bootId: boot, ticket: "disposable", module: "browser")
    let integration = try IphoneProofs.auxiliary(key, challenge: challenge, runnerId: runner, bootId: boot, ticket: "disposable")
    XCTAssertNotEqual(browser, integration)
    XCTAssertEqual(ConnectionPolicy.issue(reason: "runner-identity-revoked", closeCode: 4003), .removed)
  }

  func testRemovalAndSignoutRetainIdentityUntilErasureConfirmed() throws {
    let vault = MemoryIdentityVault()
    let record = MemoryRecordStore()
    let store = IdentityStore(vault: vault, record: record)
    let original = try store.prepare(deploymentId: "deployment")
    _ = try store.markBrowserReplayInitialized(storageInstanceId: UUID().uuidString)
    let stopped = try store.markBrowserErasurePending()
    XCTAssertEqual(stopped.runnerId, original.runnerId)
    XCTAssertNotNil(try vault.read(.runnerKey))
    XCTAssertThrowsError(try store.wipe())
    XCTAssertThrowsError(try store.prepare(deploymentId: "deployment"))
    XCTAssertThrowsError(try store.discardPendingEnrollment())
    XCTAssertFalse(try store.completeBrowserErasure(deploymentId: "deployment", confirmed: false))
    let restarted = IdentityStore(vault: vault, record: record)
    XCTAssertTrue(try restarted.load()?.browserErasurePending == true)
    XCTAssertThrowsError(try restarted.completeBrowserErasure(deploymentId: "another", confirmed: true))
    XCTAssertEqual(try restarted.load()?.runnerId, original.runnerId)
    let pendingBytes = try XCTUnwrap(record.read())
    try record.write(Data("corrupt".utf8))
    XCTAssertThrowsError(try restarted.load())
    XCTAssertThrowsError(try restarted.wipe())
    XCTAssertNotNil(try vault.read(.runnerKey))
    try record.write(pendingBytes)
    XCTAssertTrue(try restarted.completeBrowserErasure(deploymentId: "deployment", confirmed: true))
    XCTAssertNil(try restarted.load())
    XCTAssertNil(try vault.read(.runnerKey))
  }

  func testOpaqueTicketsCommitWitnessAndReconnectReplay() async throws {
    let ticketFixture = try vector("attach-tickets")
    let fenceFixture = try vector("fences")
    let now = (ticketFixture["now"] as! NSNumber).int64Value
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let ledger = try PhoneBrowserReplayLedger(directory: directory)
    let clock = BrowserTestClock(now)
    let queue = DispatchQueue(label: "test.browser-pixels")
    var detached: [String] = []
    let connection = PhoneBrowserConnection(now: { clock.now }, queue: queue, onDetach: { _, attachment in detached.append(attachment) })
    try connection.configure(epoch: 0, runtimeId: "phone", ledger: ledger)
    var welcome = fenceFixture["welcome"] as! [String: Any]
    welcome["browserWireVersion"] = 2
    welcome["browserAttachPublicKeys"] = [["keyId": "fixture", "publicKeyPem": ticketFixture["publicKeyPem"]!]]
    var events: [[String: Any]] = []
    let sends = BrowserSentMessages()
    connection.setObserver { events.append($0) }
    try connection.adopt(welcome, sender: { message, completion in sends.append(message); completion(nil) }, close: {})
    XCTAssertEqual(events.last!["leaseDeadline"] as? Int64, now + 1000)
    defer { connection.offline(reason: "test-finished") }
    let fence = fenceFixture["fence"] as! [String: Any]
    var capability: [String: Any] = ["capabilityGeneration": 1, "capabilityLeaseId": "bcl_11111111-1111-4111-8111-111111111111", "runtimeId": "phone"]
    let lease = capability.merging(["expiresAt": "2026-11-09T12:00:01.000Z"]) { _, next in next }
    try connection.receive(fence.merging(["type": "capability.grant", "lease": lease, "requestId": "grant"]) { _, next in next })
    let token = (ticketFixture["cases"] as! [[String: Any]])[0]["token"] as! String
    let channelId = "bch_11111111-1111-4111-8111-111111111111"
    let attach = fence.merging(["type": "browser.attach", "requestId": "attach", "channelId": channelId, "capability": capability, "attachTicket": token]) { _, next in next }
    try connection.receive(attach)
    let forwarded = events.last!["message"] as! [String: Any]
    XCTAssertNil(forwarded["attachTicket"])
    let handle = forwarded["attachHandle"] as! String
    XCTAssertFalse(String(decoding: try JSONSerialization.data(withJSONObject: events), as: UTF8.self).contains(token))
    let verified = try connection.verifyAttach(epoch: 0, attachHandle: handle)
    let transition = try ledger.snapshot().claiming(nonce: "fixture-ticket-nonce-0001", expiresAt: now + 60_000, now: now, capacity: ledger.capacity)
    let proposed = try JSONSerialization.jsonObject(with: JSONEncoder().encode(transition)) as! [String: Any]
    XCTAssertThrowsError(try connection.commitAttach(epoch: 0, attachHandle: handle, claimsDigest: "changed", replayTransition: proposed))
    XCTAssertEqual(try ledger.snapshot().entries.count, 0)
    let permit = try connection.commitAttach(epoch: 0, attachHandle: handle, claimsDigest: verified["claimsDigest"] as! String, replayTransition: proposed)
    XCTAssertEqual(try connection.permit(permit, epoch: 0).claimsDigest, verified["claimsDigest"] as! String)
    let claims = verified["claims"] as! [String: Any]
    let sessionId = claims["sessionId"] as! String
    let actor = UUID().uuidString
    let attachment = UUID().uuidString
    XCTAssertThrowsError(try connection.checkAgent(epoch: 0, channelId: channelId, sessionId: sessionId, attachmentId: attachment, actorToken: actor))
    let agentAttach: [String: Any] = ["type": "agent.attach", "sessionId": sessionId, "attachmentId": attachment, "actorToken": actor, "backend": "actions"]
    try connection.receive(fence.merging(["type": "browser.client-message", "channelId": channelId, "capability": capability,
      "message": agentAttach]) { _, next in next })
    XCTAssertNoThrow(try connection.checkAgent(epoch: 0, channelId: channelId, sessionId: sessionId, attachmentId: attachment, actorToken: actor))
    XCTAssertThrowsError(try connection.checkAgent(epoch: 0, channelId: channelId, sessionId: "another-session", attachmentId: attachment, actorToken: actor))
    XCTAssertThrowsError(try connection.checkAgent(epoch: 0, channelId: channelId, sessionId: sessionId, attachmentId: attachment, actorToken: UUID().uuidString))
    XCTAssertThrowsError(try connection.checkAction(epoch: 0, channelId: channelId, sessionId: sessionId, attachmentId: attachment, actorToken: actor, requestId: "unobserved"))
    let actionRequest: [String: Any] = ["type": "agent.action", "attachmentId": attachment,
      "actorToken": actor, "requestId": "observed", "request": ["sessionId": sessionId, "surfaceId": "tab", "documentId": "document", "timeoutMs": 1, "action": ["type": "page.capture"]]]
    try connection.receive(fence.merging(["type": "browser.client-message", "channelId": channelId, "capability": capability, "message": actionRequest]) { _, next in next })
    XCTAssertNoThrow(try connection.checkAction(epoch: 0, channelId: channelId, sessionId: sessionId, attachmentId: attachment, actorToken: actor, requestId: "observed"))
    XCTAssertThrowsError(try connection.permit("action:observed", epoch: 0))
    let opening: [String: Any] = ["type": "agent.action", "attachmentId": attachment,
      "actorToken": actor, "requestId": "opening", "request": ["sessionId": sessionId, "timeoutMs": 30000, "action": ["type": "surface.open"]]]
    try connection.receive(fence.merging(["type": "browser.client-message", "channelId": channelId, "capability": capability, "message": opening]) { _, next in next })
    XCTAssertEqual(try connection.permit("action:opening", epoch: 0).claimsDigest, verified["claimsDigest"] as! String)
    let observedRequest = actionRequest["request"] as! [String: Any]
    let originalEpoch = connection.epoch
    capability["capabilityGeneration"] = 2
    capability["capabilityLeaseId"] = "bcl_22222222-2222-4222-8222-222222222222"
    try connection.receive(fence.merging(["type": "capability.grant", "requestId": "renew", "lease": capability.merging(["expiresAt": "2026-11-09T12:00:01.000Z"]) { _, next in next }]) { _, next in next })
    XCTAssertEqual(connection.epoch, originalEpoch)
    XCTAssertNoThrow(try connection.checkAction(epoch: 0, channelId: channelId, sessionId: sessionId, attachmentId: attachment, actorToken: actor, requestId: "observed", request: observedRequest))
    var changedRequest = observedRequest
    changedRequest["surfaceId"] = "another-tab"
    XCTAssertThrowsError(try connection.checkAction(epoch: 0, channelId: channelId, sessionId: sessionId, attachmentId: attachment, actorToken: actor, requestId: "observed", request: changedRequest))
    try connection.receive(fence.merging(["type": "browser.client-message", "channelId": channelId, "capability": capability,
      "message": ["type": "agent.detach", "sessionId": sessionId, "attachmentId": attachment]]) { _, next in next })
    XCTAssertThrowsError(try connection.checkAgent(epoch: 0, channelId: channelId, sessionId: sessionId, attachmentId: attachment, actorToken: actor))
    XCTAssertThrowsError(try connection.checkAction(epoch: 0, channelId: channelId, sessionId: sessionId, attachmentId: attachment, actorToken: actor, requestId: "observed"))
    XCTAssertTrue(detached.contains(attachment))
    XCTAssertThrowsError(try connection.permit("action:opening", epoch: 0))
    XCTAssertThrowsError(try connection.commitAttach(epoch: 0, attachHandle: handle, claimsDigest: verified["claimsDigest"] as! String, replayTransition: proposed))
    let writer = try connection.resultWriter(epoch: 0, channelId: channelId)
    let result = expectation(description: "One-shot pixels are encoded only on the native socket writer")
    try connection.receive(fence.merging(["type": "browser.client-message", "channelId": channelId, "capability": capability,
      "message": agentAttach]) { _, next in next })
    try connection.receive(fence.merging(["type": "browser.client-message", "channelId": channelId, "capability": capability,
      "message": actionRequest]) { _, next in next })
    writer.writePixelResult(message: ["type": "agent.result", "requestId": "observed", "attachmentId": attachment, "result": ["type": "page.capture"]],
      dataPath: ["result", "data"], pixels: Data([1, 2, 3])) { delivered in XCTAssertTrue(delivered); result.fulfill() }
    await fulfillment(of: [result], timeout: 2)
    let stalePicture = expectation(description: "A document or geometry fence refuses captured pixels before socket submission")
    writer.writePixelResult(message: ["type": "agent.result", "requestId": "observed", "attachmentId": attachment, "result": ["type": "page.capture"]],
      dataPath: ["result", "data"], pixels: Data([1]), withValidity: { _ in false }) { delivered in
      XCTAssertFalse(delivered); stalePicture.fulfill()
    }
    await fulfillment(of: [stalePicture], timeout: 2)
    let detachedPicture = expectation(description: "An agent detached while its screenshot is queued cannot deliver it")
    do {
      queue.suspend()
      defer { queue.resume() }
      writer.writePixelResult(message: ["type": "agent.result", "requestId": "observed", "attachmentId": attachment, "result": ["type": "page.capture"]],
        dataPath: ["result", "data"], pixels: Data([1])) { delivered in
        XCTAssertFalse(delivered); detachedPicture.fulfill()
      }
      try connection.receive(fence.merging(["type": "browser.client-message", "channelId": channelId, "capability": capability,
        "message": ["type": "agent.detach", "sessionId": sessionId, "attachmentId": attachment]]) { _, next in next })
    }
    await fulfillment(of: [detachedPicture], timeout: 2)
    try connection.receive(fence.merging(["type": "browser.client-message", "channelId": channelId, "capability": capability,
      "message": agentAttach]) { _, next in next })
    var expiring = actionRequest
    expiring["requestId"] = "expiring"
    try connection.receive(fence.merging(["type": "browser.client-message", "channelId": channelId, "capability": capability,
      "message": expiring]) { _, next in next })
    let expiredPicture = expectation(description: "A screenshot queued past its request deadline is never submitted")
    queue.suspend()
    writer.writePixelResult(message: ["type": "agent.result", "requestId": "expiring", "attachmentId": attachment, "result": ["type": "page.capture"]],
      dataPath: ["result", "data"], pixels: Data([1])) { delivered in
      XCTAssertFalse(delivered); expiredPicture.fulfill()
    }
    clock.advance(2)
    queue.resume()
    await fulfillment(of: [expiredPicture], timeout: 2)
    let command = fence.merging(["type": "browser.client-message", "channelId": channelId, "capability": capability,
      "message": ["type": "cdp.command", "requestId": "open", "command": ["method": "Opensteer.openTab", "parameters": ["operationAuthority": token, "idempotencyKey": "open"]]]]) { _, next in next }
    try connection.receive(command)
    XCTAssertNotNil(events.last!["authorityHandle"])
    XCTAssertFalse(String(decoding: try JSONSerialization.data(withJSONObject: events.last!), as: UTF8.self).contains(token))
    connection.offline(reason: "reconnect")
    XCTAssertEqual(connection.epoch, 1)
    XCTAssertEqual(events.last!["state"] as? String, "offline")
    XCTAssertEqual(events.last!["epoch"] as? Int, 1)
    XCTAssertEqual(events.last!["reason"] as? String, "reconnect")
    XCTAssertEqual(try AuxiliaryFence(events.last!["fence"] as! [String: Any]), try AuxiliaryFence(fence))
    let dropped = expectation(description: "Writer from a lost stream drops native pictures")
    writer.writePixelResult(message: ["type": "agent.result", "requestId": "observed", "attachmentId": attachment, "result": ["type": "page.capture"]],
      dataPath: ["result", "data"], pixels: Data([1])) { delivered in XCTAssertFalse(delivered); dropped.fulfill() }
    await fulfillment(of: [dropped], timeout: 2)
    XCTAssertEqual(sends.binaryCount(), 0, "Pictures of tabs never travel on the browser module stream")
    XCTAssertThrowsError(try connection.permit(permit, epoch: 0))
    try connection.adopt(welcome, sender: { _, completion in completion(nil) }, close: {})
    XCTAssertEqual(events.last!["state"] as? String, "online")
    XCTAssertEqual(events.last!["epoch"] as? Int, 1)
    try connection.receive(fence.merging(["type": "capability.grant", "lease": lease, "requestId": "grant"]) { _, next in next })
    try connection.receive(attach)
    let nextHandle = (events.last!["message"] as! [String: Any])["attachHandle"] as! String
    _ = try connection.verifyAttach(epoch: connection.epoch, attachHandle: nextHandle)
    XCTAssertThrowsError(try connection.commitAttach(epoch: connection.epoch, attachHandle: nextHandle, claimsDigest: verified["claimsDigest"] as! String, replayTransition: proposed))
  }

  func testAMediaUplinkTicketOpensTheUplinkAndNeverReachesJavaScript() throws {
    let fixture = try vector("fences")
    let ticketFixture = try vector("attach-tickets")
    let now = (fixture["now"] as! NSNumber).int64Value
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    var timers: [(milliseconds: Int, work: () -> Void)] = []
    let connection = PhoneBrowserConnection(now: { now }, scheduleMedia: { milliseconds, work in
      timers.append((milliseconds, work)); let index = timers.count - 1
      return { timers[index].milliseconds = -1 }
    })
    try connection.configure(epoch: 0, runtimeId: "phone", ledger: PhoneBrowserReplayLedger(directory: directory))
    var welcome = fixture["welcome"] as! [String: Any]
    welcome["browserWireVersion"] = 2
    welcome["browserAttachPublicKeys"] = [["keyId": "fixture", "publicKeyPem": ticketFixture["publicKeyPem"]!]]
    var events: [[String: Any]] = []
    connection.setObserver { events.append($0) }
    let sends = BrowserSentMessages()
    var sockets: [MediaTestSocket] = []
    try connection.adopt(welcome, sender: { message, completion in sends.append(message); completion(nil) }, close: {},
      openMedia: { ticket in let socket = MediaTestSocket(ticket: ticket); sockets.append(socket); return socket })
    let fence = fixture["fence"] as! [String: Any]
    let listener = MediaTestListener()
    connection.media.listener = listener
    let heardBefore = events.count
    try connection.receive(fence.merging(["type": "browser.media.uplink", "ticket": "a.b.c"]) { _, next in next })
    XCTAssertEqual(events.count, heardBefore, "The ticket is a credential JavaScript never sees")
    XCTAssertEqual(sockets.map(\.ticket), ["a.b.c"])
    XCTAssertFalse(connection.media.send(Data([1])), "Nothing is sent before the uplink opens")
    sockets[0].open()
    sockets[0].deliver(Data([1, 2]))
    XCTAssertEqual(listener.heard, ["opened", "1,2"])
    XCTAssertTrue(connection.media.send(Data([9])))
    XCTAssertEqual(sockets[0].sent, [Data([9])])
    sockets[0].completeSends = false
    XCTAssertTrue(connection.media.send(Data(count: PhoneBrowserMediaUplink.maxBufferedBytes - 1)))
    XCTAssertFalse(connection.media.send(Data([9, 9])), "A Host that stops reading is let go")
    XCTAssertTrue(sockets[0].closed)
    XCTAssertEqual(timers.map(\.milliseconds), [250])
    timers[0].work()
    let request = sends.texts().last!
    XCTAssertEqual(request["type"] as? String, "browser.media.uplink.request")
    XCTAssertEqual(try AuxiliaryFence(request), try AuxiliaryFence(fence))
    XCTAssertEqual(timers.last?.milliseconds, PhoneBrowserMediaUplink.ticketWatchdogMs, "A request that brings no ticket is asked again")
    timers.last!.work()
    XCTAssertEqual(timers.last?.milliseconds, 500)
    try connection.receive(fence.merging(["type": "browser.media.uplink", "ticket": "d.e.f"]) { _, next in next })
    XCTAssertEqual(timers.last?.milliseconds, -1, "A ticket cancels the pending request")
    sockets[1].open()
    sockets[1].end()
    XCTAssertFalse(connection.media.isConnected)
    XCTAssertThrowsError(try connection.receive(fence.merging(["type": "browser.media.uplink", "ticket": "g.h.i", "extra": 1]) { _, next in next }))
    let pending = timers.count
    connection.offline(reason: "background")
    XCTAssertTrue(timers.suffix(from: pending - 1).allSatisfy { $0.milliseconds == -1 }, "The uplink asks for nothing once its module stream ended")
    XCTAssertThrowsError(try connection.receive(fence.merging(["type": "browser.media.uplink", "ticket": "j.k.l"]) { _, next in next }))
    XCTAssertEqual(sockets.count, 2)
    XCTAssertEqual(sends.binaryCount(), 0)
  }

  func testReplacedStreamsLateFailureLeavesItsSuccessorOnline() throws {
    let fixture = try vector("fences")
    let ticketFixture = try vector("attach-tickets")
    let now = (fixture["now"] as! NSNumber).int64Value
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let connection = PhoneBrowserConnection(now: { now })
    try connection.configure(epoch: 0, runtimeId: "phone", ledger: PhoneBrowserReplayLedger(directory: directory))
    var welcome = fixture["welcome"] as! [String: Any]
    welcome["browserWireVersion"] = 2
    welcome["browserAttachPublicKeys"] = [["keyId": "fixture", "publicKeyPem": ticketFixture["publicKeyPem"]!]]
    var states: [String] = []
    connection.setObserver { if let state = $0["state"] as? String { states.append(state) } }
    let first = try connection.adopt(welcome, sender: { _, completion in completion(nil) }, close: {})
    welcome["auxiliaryStreamId"] = "rax_22222222-2222-4222-8222-222222222222"
    var secondClosed = false
    try connection.adopt(welcome, sender: { _, completion in completion(nil) }, close: { secondClosed = true })
    defer { connection.offline(reason: "test-finished") }
    XCTAssertFalse(connection.offline(reason: "stream-closed", stream: first))
    XCTAssertFalse(secondClosed)
    XCTAssertTrue(connection.publishCurrent())
    XCTAssertEqual(states.last, "online")
  }

  func testQueuedRelayCannotCrossEpochOrStream() async throws {
    let fixture = try vector("fences")
    let ticketFixture = try vector("attach-tickets")
    let now = (fixture["now"] as! NSNumber).int64Value
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let queue = DispatchQueue(label: "test.browser-queued")
    let connection = PhoneBrowserConnection(now: { now }, queue: queue)
    try connection.configure(epoch: 0, runtimeId: "phone", ledger: PhoneBrowserReplayLedger(directory: directory))
    var welcome = fixture["welcome"] as! [String: Any]
    welcome["browserWireVersion"] = 2
    welcome["browserAttachPublicKeys"] = [["keyId": "fixture", "publicKeyPem": ticketFixture["publicKeyPem"]!]]
    try connection.adopt(welcome, sender: { _, completion in XCTFail("Retired call reached socket"); completion(nil) }, close: {})
    defer { connection.offline(reason: "test-finished") }
    let message = (fixture["fence"] as! [String: Any]).merging(["type": "browser.profile.inventory", "complete": true]) { _, next in next }
    let refused = expectation(description: "Queued old-epoch relay is refused")
    queue.suspend()
    connection.sendRelay(epoch: 0, message: message) { error in XCTAssertNotNil(error); refused.fulfill() }
    XCTAssertEqual(connection.fence(), 1)
    queue.resume()
    await fulfillment(of: [refused], timeout: 2)
    let lost = expectation(description: "Queued old-stream relay is refused")
    queue.suspend()
    connection.sendRelay(epoch: 1, message: message) { error in XCTAssertNotNil(error); lost.fulfill() }
    connection.offline(reason: "replaced")
    welcome["auxiliaryStreamId"] = "rax_22222222-2222-4222-8222-222222222222"
    try connection.adopt(welcome, sender: { _, completion in XCTFail("Old fence reached new socket"); completion(nil) }, close: {})
    queue.resume()
    await fulfillment(of: [lost], timeout: 2)
    var currentFence = try AuxiliaryFence(welcome).fields
    let primaryExpired = expectation(description: "Queued call refuses an expired primary lease")
    queue.suspend()
    connection.sendRelay(epoch: connection.epoch, message: currentFence.merging(["type": "browser.profile.inventory"]) { _, next in next }) { error in
      XCTAssertNotNil(error); primaryExpired.fulfill()
    }
    connection.renewPrimary(until: now)
    queue.resume()
    await fulfillment(of: [primaryExpired], timeout: 2)
    connection.renewPrimary(until: .max)
    welcome["auxiliaryStreamId"] = "rax_33333333-3333-4333-8333-333333333333"
    try connection.adopt(welcome, sender: { _, completion in XCTFail("Retired capability reached socket"); completion(nil) }, close: {})
    currentFence = try AuxiliaryFence(welcome).fields
    let capability: [String: Any] = ["capabilityGeneration": 1, "capabilityLeaseId": "bcl_11111111-1111-4111-8111-111111111111", "runtimeId": "phone"]
    let grant = currentFence.merging(["type": "capability.grant", "requestId": "grant", "lease": capability.merging(["expiresAt": "2026-11-09T12:00:01.000Z"]) { _, next in next }]) { _, next in next }
    try connection.receive(grant)
    let replacedCapability = expectation(description: "Queued call refuses a retired capability lease")
    queue.suspend()
    connection.sendRelay(epoch: connection.epoch, message: currentFence.merging(["type": "capability.accepted", "requestId": "grant", "capability": capability]) { _, next in next }) { error in
      XCTAssertNotNil(error); replacedCapability.fulfill()
    }
    var replacement = capability
    replacement["capabilityGeneration"] = 2
    replacement["capabilityLeaseId"] = "bcl_22222222-2222-4222-8222-222222222222"
    try connection.receive(currentFence.merging(["type": "capability.grant", "requestId": "grant2", "lease": replacement.merging(["expiresAt": "2026-11-09T12:00:01.000Z"]) { _, next in next }]) { _, next in next })
    queue.resume()
    await fulfillment(of: [replacedCapability], timeout: 2)
  }

  func testRealisticHostSignedPhoneAttachTicketAndUnexpectedHomeAddressesRejection() throws {
    let fixture = try vector("attach-tickets")
    let now = (fixture["now"] as! NSNumber).int64Value
    let key = Curve25519.Signing.PrivateKey()
    let header = IphoneProofs.base64url(try JSONSerialization.data(withJSONObject: ["alg": "EdDSA", "kid": "host-k1", "typ": "opensteer-browser-attach+jwt"]))
    let keys: [[String: Any]] = [["keyId": "host-k1", "publicKeyPem": IphoneProofs.publicKeyPem(key)]]
    func sign(_ claims: [String: Any]) throws -> String {
      let body = header + "." + IphoneProofs.base64url(try JSONSerialization.data(withJSONObject: claims))
      return body + "." + IphoneProofs.base64url(try key.signature(for: Data(body.utf8)))
    }
    let realisticClaims: [String: Any] = [
      "audience": "opensteer-browser-runtime",
      "wireVersion": 2,
      "runtimeId": "phone",
      "sessionId": "bsn_11111111-1111-4111-8111-111111111111",
      "subject": "usr_person",
      "access": "read-write",
      "creationOrigin": "person",
      "actor": "person",
      "reattach": true,
      "nonce": "host-signed-phone-reattach-nonce-01",
      "issuedAt": "2026-11-09T12:00:00.000Z",
      "expiresAt": "2026-11-09T12:01:00.000Z",
      "operationExpiresAt": "2026-11-09T12:00:20.000Z",
      "remainingBudgetMs": 15000,
      "passkeys": 1,
      "navigationVersion": 1,
      "navigationAttributionVersion": 1,
      "editingVersion": 2,
      "clipboard": true,
      "basicInput": 1,
      "surfaceState": 1,
      "tabRestoreVersion": 1,
      "popupFollowVersion": 1,
      "initialSurfaceId": "tab-main",
      "viewport": ["width": 390, "height": 844],
      "initialNavigation": ["operationKey": "open", "url": "https://example.test/home"],
      "identity": [
        "kind": "profile-local",
        "binding": [
          "version": 1,
          "deploymentId": "dep_11111111-1111-4111-8111-111111111111",
          "runnerId": "rnr_11111111-1111-4111-8111-111111111111",
          "storageInstanceId": "11111111-1111-4111-8111-111111111111",
          "profileId": "bpr_11111111-1111-4111-8111-111111111111",
          "bindingId": "11111111-1111-4111-8111-111111111111",
          "engine": "wkwebview",
        ],
        "initialized": true,
        "readyUrl": "https://example.test/",
      ],
    ]
    let verified = try PhoneBrowserTickets.verify(try sign(realisticClaims), keys: keys, runtimeId: "phone", now: now)
    XCTAssertEqual(verified.claims["actor"] as? String, "person")
    XCTAssertEqual(verified.claims["reattach"] as? Bool, true)
    XCTAssertNil(verified.claims["homeAddresses"])

    var withUnexpectedClaim = realisticClaims
    withUnexpectedClaim["homeAddresses"] = ["https://host.example.test"]
    XCTAssertThrowsError(try PhoneBrowserTickets.verify(try sign(withUnexpectedClaim), keys: keys, runtimeId: "phone", now: now))
  }

  func testOfflineAdvancesEpochPublishesWithoutStreamAndReleasesLockBeforeOnRetire() throws {
    let fixture = try vector("fences")
    let ticketFixture = try vector("attach-tickets")
    let now = (fixture["now"] as! NSNumber).int64Value
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let ledger = try PhoneBrowserReplayLedger(directory: directory)
    let simulatedEpochGateLock = NSLock()
    let retiredStarted = DispatchSemaphore(value: 0)
    let allowRetireFinish = DispatchSemaphore(value: 0)
    var retiredCalls: [(Int, String)] = []
    var events: [[String: Any]] = []
    var connectionRef: PhoneBrowserConnection?

    let connection = PhoneBrowserConnection(now: { now }, onRetire: { epoch, reason in
      retiredCalls.append((epoch, reason))
      if reason == "lock-order-check" {
        // Prove connection lock is NOT held during onRetire: acquiring simulatedEpochGateLock
        // while another thread holds simulatedEpochGateLock and calls into connection must not deadlock.
        retiredStarted.signal()
        simulatedEpochGateLock.lock()
        // Re-entrantly reading connection.epoch while holding simulatedEpochGateLock follows
        // the strict EpochGate -> connection.lock ordering.
        XCTAssertEqual(connectionRef?.epoch, epoch)
        simulatedEpochGateLock.unlock()
        allowRetireFinish.signal()
      }
      return reason == "background"
    })
    connectionRef = connection
    try connection.configure(epoch: 0, runtimeId: "phone", ledger: ledger)
    connection.setObserver { events.append($0) }

    // Offline before any stream was adopted still advances epoch and publishes authoritative epoch.
    connection.offline(reason: "pre-stream-drop")
    XCTAssertEqual(connection.epoch, 1)
    XCTAssertEqual(retiredCalls.last?.0, 1)
    XCTAssertEqual(retiredCalls.last?.1, "pre-stream-drop")
    XCTAssertEqual(events.last?["state"] as? String, "offline")
    XCTAssertEqual(events.last?["epoch"] as? Int, 1)
    XCTAssertEqual(events.last?["parked"] as? Bool, false)
    XCTAssertNil(events.last?["fence"])

    var welcome = fixture["welcome"] as! [String: Any]
    welcome["browserWireVersion"] = 2
    welcome["browserAttachPublicKeys"] = [["keyId": "fixture", "publicKeyPem": ticketFixture["publicKeyPem"]!]]
    try connection.adopt(welcome, sender: { _, completion in completion(nil) }, close: {})
    XCTAssertEqual(events.last?["state"] as? String, "online")
    XCTAssertEqual(events.last?["epoch"] as? Int, 1)

    // Simulate AB-BA lock-order race:
    // Main thread holds simulatedEpochGateLock, background calls offline(),
    // then main thread calls connection.checkViewer(...) while holding simulatedEpochGateLock!
    simulatedEpochGateLock.lock()
    let bgDone = expectation(description: "offline completes without AB-BA deadlock")
    DispatchQueue.global(qos: .userInitiated).async {
      connection.offline(reason: "lock-order-check")
      bgDone.fulfill()
    }
    XCTAssertEqual(retiredStarted.wait(timeout: .now() + 2), .success)
    // While holding simulatedEpochGateLock, call into connection (acquires connection.lock).
    // If offline() had held connection.lock during onRetire, this would deadlock!
    XCTAssertEqual(connection.epoch, 2)
    XCTAssertThrowsError(try connection.checkViewer(epoch: 1, channelId: "ch", sessionId: "s", control: true))
    simulatedEpochGateLock.unlock()
    XCTAssertEqual(allowRetireFinish.wait(timeout: .now() + 2), .success)
    wait(for: [bgDone], timeout: 2)
    XCTAssertEqual(events.last?["state"] as? String, "offline")
    XCTAssertEqual(events.last?["epoch"] as? Int, 2)
    XCTAssertNotNil(events.last?["fence"])
  }

  func testConcurrentMediaOpenAndOfflineCannotDeadlockAndDiscardsStaleSocket() throws {
    let fixture = try vector("fences")
    let ticketFixture = try vector("attach-tickets")
    let now = (fixture["now"] as! NSNumber).int64Value
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let ledger = try PhoneBrowserReplayLedger(directory: directory)
    let connection = PhoneBrowserConnection(now: { now })
    try connection.configure(epoch: 0, runtimeId: "phone", ledger: ledger)
    var welcome = fixture["welcome"] as! [String: Any]
    welcome["browserWireVersion"] = 2
    welcome["browserAttachPublicKeys"] = [["keyId": "fixture", "publicKeyPem": ticketFixture["publicKeyPem"]!]]
    let openEntered = DispatchSemaphore(value: 0)
    let allowOpenFinish = DispatchSemaphore(value: 0)
    let socketLock = NSLock()
    var createdSockets: [MediaTestSocket] = []
    try connection.adopt(welcome, sender: { _, completion in completion(nil) }, close: {}, openMedia: { ticket in
      openEntered.signal()
      _ = allowOpenFinish.wait(timeout: .now() + 5)
      let socket = MediaTestSocket(ticket: ticket)
      socketLock.lock(); createdSockets.append(socket); socketLock.unlock()
      return socket
    })
    let fence = fixture["fence"] as! [String: Any]
    let mediaFrame = fence.merging(["type": "browser.media.uplink", "ticket": "race-ticket"]) { _, next in next }

    let receiveDone = expectation(description: "media ticket connect finishes without deadlocking")
    DispatchQueue.global(qos: .userInitiated).async {
      do { try connection.receive(mediaFrame) } catch { XCTFail("Unexpected error: \(error)") }
      receiveDone.fulfill()
    }
    XCTAssertEqual(openEntered.wait(timeout: .now() + 2), .success)

    // While openMedia is in flight (outside media.lock), offline() acquires & releases connection.lock
    // and then calls media.release(generation:) — this MUST NOT deadlock.
    let offlineDone = expectation(description: "offline completes while openMedia is blocked")
    DispatchQueue.global(qos: .userInitiated).async {
      connection.offline(reason: "concurrent-media-race")
      offlineDone.fulfill()
    }
    wait(for: [offlineDone], timeout: 2)

    // Now let openMedia return the stale socket; PhoneBrowserMediaUplink must close and discard it.
    allowOpenFinish.signal()
    wait(for: [receiveDone], timeout: 2)

    socketLock.lock()
    let sockets = createdSockets
    socketLock.unlock()
    XCTAssertEqual(sockets.count, 1)
    XCTAssertTrue(sockets[0].closed, "Stale socket opened concurrently with offline must be closed immediately")
    XCTAssertFalse(connection.media.isConnected)
    XCTAssertFalse(connection.hasActiveStream)
    XCTAssertEqual(connection.currentEpoch, 1)
  }

  func testPerformAuthorizedViewerSerializesWithBrowserClose() throws {
    let ticketFixture = try vector("attach-tickets")
    let fenceFixture = try vector("fences")
    let now = (ticketFixture["now"] as! NSNumber).int64Value
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let ledger = try PhoneBrowserReplayLedger(directory: directory)
    let connection = PhoneBrowserConnection(now: { now })
    try connection.configure(epoch: 0, runtimeId: "phone", ledger: ledger)
    defer { connection.offline(reason: "test-finished") }
    var welcome = fenceFixture["welcome"] as! [String: Any]
    welcome["browserWireVersion"] = 2
    welcome["browserAttachPublicKeys"] = [["keyId": "fixture", "publicKeyPem": ticketFixture["publicKeyPem"]!]]
    var events: [[String: Any]] = []
    connection.setObserver { events.append($0) }
    try connection.adopt(welcome, sender: { _, completion in completion(nil) }, close: {})
    let fence = fenceFixture["fence"] as! [String: Any]
    let capability: [String: Any] = ["capabilityGeneration": 1, "capabilityLeaseId": "bcl_11111111-1111-4111-8111-111111111111", "runtimeId": "phone"]
    let lease = capability.merging(["expiresAt": "2026-11-09T12:00:01.000Z"]) { _, next in next }
    try connection.receive(fence.merging(["type": "capability.grant", "lease": lease, "requestId": "grant"]) { _, next in next })
    let token = (ticketFixture["cases"] as! [[String: Any]])[0]["token"] as! String
    let channelId = "bch_11111111-1111-4111-8111-111111111111"
    try connection.receive(fence.merging(["type": "browser.attach", "requestId": "attach", "channelId": channelId, "capability": capability, "attachTicket": token]) { _, next in next })
    let handle = (events.last!["message"] as! [String: Any])["attachHandle"] as! String
    let verified = try connection.verifyAttach(epoch: 0, attachHandle: handle)
    let transition = try ledger.snapshot().claiming(nonce: "fixture-ticket-nonce-0001", expiresAt: now + 60_000, now: now, capacity: ledger.capacity)
    let proposed = try JSONSerialization.jsonObject(with: JSONEncoder().encode(transition)) as! [String: Any]
    _ = try connection.commitAttach(epoch: 0, attachHandle: handle, claimsDigest: verified["claimsDigest"] as! String, replayTransition: proposed)
    let sessionId = (verified["claims"] as! [String: Any])["sessionId"] as! String

    // While performAuthorizedViewer is in its synchronous submission body, a racing browser.close
    // must wait until submission finishes; once browser.close completes, further submissions are refused.
    let bodyEntered = DispatchSemaphore(value: 0)
    let allowBodyFinish = DispatchSemaphore(value: 0)
    let closeFrame = fence.merging(["type": "browser.close", "requestId": "close-1", "channelId": channelId, "capability": capability]) { _, next in next }
    let orderLock = NSLock()
    var order: [String] = []

    let viewerDone = expectation(description: "in-flight authorized viewer submission completes atomically")
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        try connection.performAuthorizedViewer(epoch: 0, channelId: channelId, sessionId: sessionId, control: true) {
          bodyEntered.signal()
          _ = allowBodyFinish.wait(timeout: .now() + 2)
          orderLock.lock(); order.append("submitted"); orderLock.unlock()
        }
      } catch {
        XCTFail("Unexpected error: \(error)")
      }
      viewerDone.fulfill()
    }
    XCTAssertEqual(bodyEntered.wait(timeout: .now() + 2), .success)

    let closeDone = expectation(description: "racing browser.close waits for atomic viewer submission then retires channel")
    DispatchQueue.global(qos: .userInitiated).async {
      do { try connection.receive(closeFrame) } catch { XCTFail("Unexpected error: \(error)") }
      orderLock.lock(); order.append("closed"); orderLock.unlock()
      closeDone.fulfill()
    }
    // Give close thread a moment to block on connection.lock, then allow submission to finish.
    Thread.sleep(forTimeInterval: 0.05)
    allowBodyFinish.signal()
    wait(for: [viewerDone, closeDone], timeout: 2)
    XCTAssertEqual(order, ["submitted", "closed"])

    // Once browser.close has been received (even before JS calls closeChannel), remote submission MUST be rejected.
    var postCloseSubmissions = 0
    XCTAssertThrowsError(try connection.performAuthorizedViewer(epoch: 0, channelId: channelId, sessionId: sessionId, control: true) {
      postCloseSubmissions += 1
    })
    XCTAssertEqual(postCloseSubmissions, 0)
  }
}

private final class BrowserSentMessages: @unchecked Sendable {
  private let lock = NSLock()
  private var messages: [URLSessionWebSocketTask.Message] = []
  func append(_ message: URLSessionWebSocketTask.Message) {
    lock.lock(); messages.append(message); lock.unlock()
  }
  func binaryCount() -> Int {
    lock.lock(); defer { lock.unlock() }
    return messages.filter { if case .data = $0 { return true } else { return false } }.count
  }
  func texts() -> [[String: Any]] {
    lock.lock(); defer { lock.unlock() }
    return messages.compactMap { message in
      guard case .string(let text) = message else { return nil }
      return try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
    }
  }
}

/// A media uplink socket the test opens, answers and closes by hand.
private final class MediaTestSocket: PhoneBrowserMediaSocket, @unchecked Sendable {
  let ticket: String
  var sent: [Data] = []
  var closed = false
  var completeSends = true
  private var opened: (() -> Void)?
  private var received: ((Data) -> Void)?
  private var ended: (() -> Void)?
  init(ticket: String) { self.ticket = ticket }
  func start(opened: @escaping () -> Void, received: @escaping (Data) -> Void, closed: @escaping () -> Void) {
    self.opened = opened; self.received = received; ended = closed
  }
  func send(_ record: Data, completion: @escaping (Bool) -> Void) {
    sent.append(record)
    if completeSends { completion(true) }
  }
  func close() { closed = true }
  func open() { opened?() }
  func deliver(_ record: Data) { received?(record) }
  func end() { ended?() }
}

private final class MediaTestListener: PhoneBrowserMediaUplinkListener, @unchecked Sendable {
  var heard: [String] = []
  func mediaUplinkOpened() { heard.append("opened") }
  func mediaUplinkReceived(_ record: Data) { heard.append(record.map(String.init).joined(separator: ",")) }
}

private final class BrowserTestClock: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Int64
  init(_ value: Int64) { self.value = value }
  var now: Int64 { lock.lock(); defer { lock.unlock() }; return value }
  func advance(_ milliseconds: Int64) { lock.lock(); value += milliseconds; lock.unlock() }
}
