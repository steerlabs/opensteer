import PasswordsCore
import PasswordsTestSupport
import XCTest

@testable import PasswordsBrokerKit

/// Vault lifecycle: setup, needs-reset, the key policy, the Mac
/// not yet unlocked since restart, settings and status.
@MainActor
final class VaultStateTests: BrokerTestCase {
  private func status(_ client: TestClient) async throws -> JSONValue? {
    try await client.call("status").result
  }

  private func statusJSON(_ vault: String, _ agents: String) -> JSONValue {
    .object(["agentSignIns": .string(agents), "vault": .string(vault), "personFill": .string(vault == "ready" ? "on" : "off"), "personSave": .string(vault == "ready" ? "on" : "off")])
  }

  /// X16.
  func testRequestsNeedAReadyVaultAndTheSetting() async throws {
    let desktop = try await harness.client()
    same(
      try await desktop.call("signin.request", Fixtures.request()).result,
      .object(["decision": .string("unavailable"), "reason": .string("not-set-up")]))
    try await harness.ready(items: [Fixtures.login()])
    try await broker.setAgentSignIns(false)
    same(
      try await desktop.call("signin.request", Fixtures.request()).result,
      .object(["decision": .string("unavailable"), "reason": .string("passwords-off")]))
    try await broker.setAgentSignIns(true)
    same(
      try await desktop.call("signin.request", Fixtures.request()).result?["decision"],
      .string("approve"))
  }

  /// X17: off stops every release from then on; a sign-in already released finishes.
  func testTurningOffStopsFutureReleases() async throws {
    try await harness.ready(items: [Fixtures.login()])
    let desktop = try await harness.client()
    let id = UUID().uuidString.lowercased()
    let account = try unwrap(try await request(desktop, id)["accounts"]?[0])
    _ = try await desktop.allow(Fixtures.approve(id, account, remember: false))
    let pending = UUID().uuidString.lowercased()
    let choice = try unwrap(
      try await request(desktop, pending, deployment: Fixtures.otherDeployment)["accounts"]?[0])
    _ = try await desktop.call("signin.approve", Fixtures.approve(pending, choice, remember: true))
    try await broker.setAgentSignIns(false)
    let commit = try await desktop.call("signin.commit", Fixtures.transaction(pending))
    XCTAssertNotEqual(commit.result?["committed"], .bool(true))
    XCTAssertTrue(try harness.savedGrants().isEmpty)
    same(
      try await desktop.call("signin.release", Fixtures.release(pending)).result?["reason"],
      .string("ended"))
    same(
      try await desktop.call("signin.release", Fixtures.release(id)).result?["reason"],
      .string("passwords-off"))
    XCTAssertEqual(broker.status, Wire.Status(vault: .ready, agentSignIns: false, personFill: true, personSave: true))
  }

  /// M5: Allow after the vault stopped being ready says so, in the
  /// approval's own answer, before asking anyone.
  func testAllowWhenTheVaultIsNoLongerReady() async throws {
    try await harness.ready(items: [Fixtures.login()])
    let desktop = try await harness.client()
    let id = UUID().uuidString.lowercased()
    let account = try unwrap(try await request(desktop, id)["accounts"]?[0])
    try harness.protected.delete(.ownerKeyPolicy)
    await broker.reload()
    same(
      try await desktop.allow(Fixtures.approve(id, account, remember: false))
        .result,
      .object(["decision": .string("unavailable"), "reason": .string("not-set-up")]))
  }

  /// S1.
  func testVaultThisMacCannotOpenNeedsReset() async throws {
    try await harness.ready(items: [Fixtures.login()])
    // Another Mac's keys: the vault's owner is someone else.
    let keys = try harness.protected.read(.ownerAgreementKey)
    let signing = try harness.protected.read(.ownerSigningKey)
    let other = SoftwareOwnerKeyStore()
    try harness.protected.write(.ownerAgreementKey, other.agreementKey.rawRepresentation)
    try harness.protected.write(.ownerSigningKey, other.signingKey.rawRepresentation)
    await broker.reload()
    XCTAssertEqual(broker.condition, .needsReset(.otherMac))
    // No keys at all, as after Migration Assistant copied the folder alone.
    try harness.protected.delete(.ownerAgreementKey)
    await broker.reload()
    XCTAssertEqual(broker.condition, .needsReset(.otherMac))
    // This Mac's keys, but a history that fails verification.
    try harness.protected.write(.ownerAgreementKey, try XCTUnwrap(keys))
    try harness.protected.write(.ownerSigningKey, try XCTUnwrap(signing))
    await broker.reload()
    XCTAssertEqual(broker.condition, .ready)
    let commit = harness.paths.vault.appendingPathComponent("commits/000000000001.json")
    var bytes = try Data(contentsOf: commit)
    bytes[bytes.count / 2] ^= 0x01
    try bytes.write(to: commit)
    await broker.reload()
    XCTAssertEqual(broker.condition, .needsReset(.damaged))
    let desktop = try await harness.client()
    same(try await status(desktop), statusJSON("needs-reset", "off"))
    same(
      try await desktop.call("signin.request", Fixtures.request()).result,
      .object(["decision": .string("unavailable"), "reason": .string("not-set-up")]))
  }

  /// S12: a vault from before the key policy (or of another one) needs a
  /// reset; nothing migrates it.
  func testOldKeyPolicyNeedsReset() async throws {
    try await harness.ready(items: [Fixtures.login()])
    XCTAssertTrue(
      OwnerKeyPolicy.isCurrent(try harness.protected.read(.ownerKeyPolicy)),
      "setup records the policy")
    for record in [nil, #"{"policy":1,"v":1}"#, #"{"policy":2,"v":2}"#, "2"] as [String?] {
      if let record {
        try harness.protected.write(.ownerKeyPolicy, Data(record.utf8))
      } else {
        try harness.protected.delete(.ownerKeyPolicy)
      }
      await broker.reload()
      XCTAssertEqual(broker.condition, .needsReset(.olderVersion), record ?? "no record")
    }
    let desktop = try await harness.client()
    same(try await status(desktop), statusJSON("needs-reset", "off"))
    XCTAssertEqual(Copy.olderVersion.hasSuffix("Set up Opensteer Passwords again."), true)
    try await broker.startFresh()
    try await broker.setUp()
    XCTAssertEqual(broker.condition, .ready)
    holds(try await harness.savedItems().isEmpty, "nothing was carried over")
  }

  /// S13, S14: a keychain that cannot be read before the first unlock is
  /// `unavailable`, never `needs-reset`, and recovers once the Mac is unlocked.
  func testBeforeFirstUnlockIsUnavailable() async throws {
    try await restart { try BrokerHarness(controlledStore: true) }
    try await harness.ready(items: [Fixtures.login()])
    let store = try XCTUnwrap(harness.controlled)
    let desktop = try await harness.client()
    store.notUnlockedSinceRestart = true
    await broker.reload()
    XCTAssertEqual(broker.condition, .unavailable)
    XCTAssertNil(broker.status)
    same(
      try await desktop.call("status"),
      .error(code: "unavailable", message: Copy.notUnlockedSinceRestart))
    same(
      try await desktop.call("signin.probe", Fixtures.probe()).result,
      .object(["passwords": .string("unavailable")]))
    same(
      try await desktop.call("signin.request", Fixtures.request()),
      .error(code: "unavailable", message: Copy.notUnlockedSinceRestart))
    XCTAssertTrue(
      FileManager.default.fileExists(atPath: harness.paths.vault.path), "nothing was reset")
    _ = desktop.takeEvents()

    store.notUnlockedSinceRestart = false
    same(try await status(desktop), statusJSON("ready", "on"), "examined again on the next call")
    try await harness.eventually("the status event") {
      desktop.takeEvents() == [statusJSON("ready", "on")]
    }
    store.notUnlockedSinceRestart = true
    await broker.reload()
    store.notUnlockedSinceRestart = false
    broker.screenUnlocked()
    try await harness.eventually("examined again when the screen unlocks") {
      broker.condition == .ready
    }
  }

  /// X39: examined again, the vault cannot be read because the Mac has not
  /// been unlocked since it started. Allow and Save say so with the broker's
  /// unlock sentence, as `status` and `signin.request` do; never "not set up".
  func testNotUnlockedSinceRestartIsNeverNotSetUp() async throws {
    try await restart { try BrokerHarness(controlledStore: true) }
    try await harness.ready(items: [Fixtures.login()])
    let store = try XCTUnwrap(harness.controlled)
    let desktop = try await harness.client()
    let id = UUID().uuidString.lowercased()
    let account = try unwrap(try await request(desktop, id)["accounts"]?[0])
    _ = try await desktop.call("signin.approve", Fixtures.approve(id, account, remember: true))
    store.notUnlockedSinceRestart = true
    await broker.reload()
    XCTAssertEqual(broker.condition, .unavailable)
    let committed = try await desktop.call("signin.commit", Fixtures.transaction(id))
    XCTAssertNotEqual(committed.result?["committed"], .bool(true))
    same(
      try await desktop.call("signin.request", Fixtures.request()),
      .error(code: "unavailable", message: Copy.notUnlockedSinceRestart))
    XCTAssertTrue(try harness.savedGrants().isEmpty)
  }

  /// S2.
  func testUnsupportedMac() async throws {
    try await restart { try BrokerHarness(secureEnclave: false) }
    XCTAssertEqual(broker.condition, .unsupported)
    do {
      try await broker.setUp()
      XCTFail("setup must refuse")
    } catch {}
    XCTAssertFalse(FileManager.default.fileExists(atPath: harness.paths.vault.path))
    let desktop = try await harness.client()
    same(try await desktop.call("status").result, statusJSON("unsupported", "off"))
  }

  func testSetupReplacesOrphanedProtectedState() async throws {
    XCTAssertEqual(broker.condition, .notSetUp)
    XCTAssertFalse(FileManager.default.fileExists(atPath: harness.paths.vault.path))
    for name in ProtectedName.allCases {
      XCTAssertNil(try harness.protected.read(name), name.rawValue)
    }
    // What an interrupted setup or an earlier vault left is replaced.
    try harness.protected.write(.ownerAgreementKey, Data("garbage".utf8))
    try harness.protected.write(.settings, Data(#"{"agentSignIns":"off","v":1}"#.utf8))
    try await broker.setUp()
    XCTAssertEqual(broker.condition, .ready)
    XCTAssertTrue(broker.agentSignInsSetting, "setting up is the opt-in")
    XCTAssertEqual(try harness.headSeq(), 0)
    XCTAssertTrue(OwnerKeyPolicy.isCurrent(try harness.protected.read(.ownerKeyPolicy)))
  }

  /// S4.
  func testSetupRefusesAnExistingVault() async throws {
    try await harness.ready()
    do {
      try await broker.setUp()
      XCTFail("setup over a vault")
    } catch {}
    do {
      _ = try await harness.vault.setUp()
      XCTFail("setup over a vault")
    } catch {
      XCTAssertEqual(error as? VaultServiceError, .alreadySetUp)
    }
  }

  /// S5, S6.
  func testSettings() async throws {
    try await harness.ready()
    same(await harness.vault.agentSignIns(), true, "missing means on")
    try await harness.vault.setAgentSignIns(false)
    same(await harness.vault.agentSignIns(), false)
    try await harness.vault.setAgentSignIns(true)
    same(await harness.vault.agentSignIns(), true)
    for damaged in [
      #"{"agentSignIns":"yes","v":1}"#, #"{"agentSignIns":"on","v":2}"#, "on",
      #"{"agentSignIns":"on","v":1,"x":0}"#,
    ] {
      try harness.protected.write(.settings, Data(damaged.utf8))
      same(await harness.vault.agentSignIns(), false, damaged)
    }
  }

  /// Start Fresh is restricted to a vault that needs reset and removes grants.
  func testStartFresh() async throws {
    try await harness.ready(items: [Fixtures.login()])
    let desktop = try await harness.client()
    let id = UUID().uuidString.lowercased()
    let account = try unwrap(try await request(desktop, id)["accounts"]?[0])
    _ = try await desktop.allow(Fixtures.approve(id, account, remember: true))
    XCTAssertEqual(try harness.savedGrants().count, 1)
    do {
      try await broker.startFresh()
      XCTFail("a readable vault is never removed")
    } catch {}
    XCTAssertEqual(broker.condition, .ready)
    try harness.protected.delete(.checkpoint)
    await broker.reload()
    XCTAssertEqual(broker.condition, .needsReset(.damaged))
    XCTAssertTrue(
      FileManager.default.fileExists(atPath: harness.paths.vault.path), "nothing deleted")
    try await broker.startFresh()
    XCTAssertEqual(broker.condition, .notSetUp)
    XCTAssertFalse(FileManager.default.fileExists(atPath: harness.paths.vault.path))
    for name in ProtectedName.allCases {
      XCTAssertNil(try harness.protected.read(name), name.rawValue)
    }
    try await broker.setUp()
    XCTAssertEqual(broker.condition, .ready)
    XCTAssertTrue(try harness.savedGrants().isEmpty)
  }

  /// S8, S9.
  func testStatusAndItsEvents() async throws {
    let desktop = try await harness.client()
    same(try await status(desktop), statusJSON("not-set-up", "off"))
    try await harness.ready(items: [Fixtures.login()])
    try await broker.setAgentSignIns(false)
    try await broker.setAgentSignIns(true)
    _ = try await request(desktop, UUID().uuidString.lowercased())
    try await broker.setAgentSignIns(true)
    _ = try await desktop.call("status")
    let events = desktop.takeEvents()
    XCTAssertEqual(
      events, [statusJSON("ready", "on"), statusJSON("ready", "off"), statusJSON("ready", "on")],
      "one event per change, none for a sign-in or a change to the same value")
  }

  func testEraseVaultRemovesReadyVaultAndProtectedKeysWithoutPrompt() async throws {
    try await harness.ready(items: [Fixtures.login()])
    let desktop = try await harness.client()
    let id = UUID().uuidString.lowercased()
    let account = try unwrap(try await request(desktop, id)["accounts"]?[0])
    _ = try await desktop.allow(Fixtures.approve(id, account, remember: true))
    XCTAssertEqual(try harness.savedGrants().count, 1)
    let vault = try await current(desktop)
    same(try await erase(desktop, vault).result, .object([:]))
    XCTAssertEqual(broker.condition, .notSetUp)
    XCTAssertFalse(FileManager.default.fileExists(atPath: harness.paths.vault.path))
    for name in ProtectedName.allCases {
      XCTAssertNil(try harness.protected.read(name), name.rawValue)
    }
    same(try await status(desktop), statusJSON("not-set-up", "off"))
  }

  // MARK: Erasing one vault and no other

  private func current(_ desktop: TestClient) async throws -> String {
    let answer = try await desktop.call("vault.current")
    return try XCTUnwrap(answer.result?["vault"]?.string)
  }

  private func erase(_ desktop: TestClient, _ vault: String) async throws -> TestClient.Reply {
    try await desktop.call("vault.erase", .object(["vault": .string(vault)]))
  }

  /// The broker quits and starts again on the same files, or as `between` leaves them.
  @discardableResult
  private func restartBroker(_ between: () throws -> Void = {}) async throws -> TestClient {
    let directory = harness.directory
    await harness.stop(keepingFiles: true)
    try between()
    harness = try BrokerHarness(existing: directory)
    try await harness.start()
    return try await harness.client()
  }

  /// Another vault, set up later, with one login.
  private func setUpAgain() async throws {
    try await harness.ready(items: [Fixtures.login(password: "synthetic-newer-1")])
  }

  private func passwords() async throws -> Set<String?> {
    Set(try await harness.savedItems().map(\.password))
  }

  private func lists() async -> [Int] {
    [
      await harness.activity.entries().count, await harness.personActivity.entries().count,
      await harness.personSaves.entries().count,
    ]
  }

  /// What a broker that has no vault leaves in its folder, and what no list is left in.
  private func assertNothingIsKept(file: StaticString = #filePath, line: UInt = #line) async throws {
    let files = FileManager.default
    let kept = Set(try files.contentsOfDirectory(atPath: harness.directory.path))
    XCTAssertEqual(
      kept.subtracting(["ipc.sock", "Protected", ".Vault.lock"]), [], file: file, line: line)
    XCTAssertEqual(
      try files.contentsOfDirectory(atPath: harness.paths.protectedFiles.path), [], file: file,
      line: line)
    XCTAssertEqual(broker.condition, .notSetUp, file: file, line: line)
  }

  /// A vault with a login and a card, each used and saved the ordinary way.
  /// One more sign-in stays allowed and unused.
  private func usedVault() async throws -> TestClient {
    try await harness.ready(items: [Fixtures.login()])
    try broker.windowOpened()
    try await broker.saveCard(
      CardDraft(number: "4242424242424242", expiryMonth: 3, expiryYear: 2030, cvc: "123"))
    let card = try unwrap(try await broker.listCards().first)
    broker.windowClosed()
    let desktop = try await harness.client()

    let save = UUID().uuidString.lowercased()
    _ = try await desktop.call(
      "save.begin",
      .object([
        "transactionId": .string(save), "origin": .string("https://saved.example.org"),
        "username": .string("bob@example.org"), "password": .string("synthetic-typed-1"),
      ]))
    same(
      try await desktop.call("save.commit", Fixtures.transaction(save)).result,
      Wire.SaveCommitResult.saved.json)

    let fill = UUID().uuidString.lowercased()
    let own = try unwrap(
      try await desktop.call("fill.accounts", .object(["origin": .string("https://example.com")]))
        .result?["accounts"]?[0])
    _ = try await desktop.call(
      "fill.begin",
      .object([
        "transactionId": .string(fill), "loginId": own["id"] ?? .null,
        "revision": own["revision"] ?? .null, "origin": .string("https://example.com"),
        "presence": .string("here"),
      ]))
    same(
      try await desktop.call("signin.release", Fixtures.release(fill)).result?["released"],
      .bool(true))

    let payment = UUID().uuidString.lowercased()
    _ = try await desktop.call(
      "card.request", Fixtures.request(payment, extra: ["permissionVersion": .integer(7)]))
    _ = try await desktop.call(
      "card.approve",
      .object([
        "transactionId": .string(payment), "cardId": .string(card.id),
        "revision": .integer(card.revision), "permissionVersion": .integer(7),
      ]))
    _ = try await desktop.call("signin.commit", Fixtures.transaction(payment))
    same(
      try await desktop.call(
        "card.release",
        .object([
          "transactionId": .string(payment), "field": .string("number"),
          "topOrigin": .string("https://example.com"),
          "frameOrigin": .string("https://js.stripe.com"),
        ])
      ).result?["released"], .bool(true))

    let agent = UUID().uuidString.lowercased()
    let account = try unwrap(
      try await request(desktop, agent, session: "bsn_1")["accounts"]?[0])
    _ = try await desktop.allow(Fixtures.approve(agent, account, remember: true))
    let open = UUID().uuidString.lowercased()
    let other = try unwrap(
      try await request(desktop, open, session: "bsn_2", deployment: Fixtures.otherDeployment)[
        "accounts"]?[0])
    _ = try await desktop.allow(Fixtures.approve(open, other, remember: false))
    same(
      try await desktop.call("signin.release", Fixtures.release(agent)).result?["released"],
      .bool(true))

    same(await harness.activity.entries().count, 2, "the card and the agent's sign-in")
    same(await harness.personActivity.entries().count, 1)
    same(await harness.personSaves.entries().count, 1)
    return desktop
  }

  func testTheListsGoWithTheVaultAndANewOneStartsWithItsOwn() async throws {
    for startsFresh in [false, true] {
      try await restart { try BrokerHarness() }
      let desktop = try await usedVault()
      same(await lists(), [2, 1, 1], "the card and the agent's sign-in, a fill and a save")
      if startsFresh {
        try harness.protected.delete(.checkpoint)
        await broker.reload()
        XCTAssertEqual(broker.condition, .needsReset(.damaged))
        try await broker.startFresh()
      } else {
        same(try await erase(desktop, try await current(desktop)).result, .object([:]))
      }
      same(await lists(), [0, 0, 0])
      try await assertNothingIsKept()
      try await setUpAgain()
      // A sign-in that was still open ended with its vault, and says nothing in the next one's.
      XCTAssertTrue(broker.deadlines.isEmpty)
      desktop.close()
      try await Task.sleep(nanoseconds: 50_000_000)
      same(await lists(), [0, 0, 0])
    }
  }

  func testListsOfAnEarlierVersionMoveInWithTheirVaultOrGo() async throws {
    _ = try await usedVault()
    let before = await lists()
    let names = BrokerPaths.lists
    let files = FileManager.default
    let (folder, vault) = (harness.directory, harness.paths.vault)
    let desktop = try await restartBroker {
      for name in names {
        try files.moveItem(
          at: vault.appendingPathComponent(name), to: folder.appendingPathComponent(name))
      }
    }
    let after = await lists()
    XCTAssertEqual(after.dropFirst(), before.dropFirst())
    XCTAssertGreaterThanOrEqual(after[0], before[0], "and the sign-in the quit ended")
    XCTAssertEqual(try passwordsFolder().filter { names.contains($0) }, [])

    // Lists of an earlier version beside the vault go with it too.
    for name in names {
      try files.copyItem(
        at: harness.paths.vault.appendingPathComponent(name),
        to: harness.directory.appendingPathComponent(name))
    }
    same(try await erase(desktop, try await current(desktop)).result, .object([:]))
    try await restartBroker()
    try await assertNothingIsKept()
  }

  private func setImmutable(_ on: Bool, _ url: URL) throws {
    try FileManager.default.setAttributes([.immutable: on], ofItemAtPath: url.path)
  }

  /// A list from before that neither moves in nor goes: no erase counts as done and no vault is
  /// set up until it is gone, so that it can never end up in another one.
  func testAnOldListThatStaysNeverEndsUpInANewerVault() async throws {
    _ = try await usedVault()
    let (own, old) = (
      harness.paths.personSaves, harness.directory.appendingPathComponent(BrokerPaths.lists[2])
    )
    var desktop = try await restartBroker {
      try FileManager.default.moveItem(at: own, to: old)
      try setImmutable(true, old)
    }
    defer { try? setImmutable(false, old) }
    XCTAssertEqual(broker.condition, .ready, "a healthy vault opens all the same")
    let first = try await current(desktop)
    same(try await erase(desktop, first).errorCode, "internal")
    XCTAssertFalse(FileManager.default.fileExists(atPath: harness.paths.vault.path))
    do {
      try await broker.setUp()
      XCTFail("set up beside an earlier vault's list")
    } catch {}
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: harness.paths.protectedFiles.path), [])

    try setImmutable(false, old)
    try await setUpAgain()
    XCTAssertFalse(FileManager.default.fileExists(atPath: old.path))
    desktop = try await restartBroker()
    same(try await erase(desktop, first).result, .object([:]))
    same(try await passwords(), ["synthetic-newer-1"])
    same(await lists(), [0, 0, 0])
  }

  func testStartingFreshWaitsForAnOldListToo() async throws {
    _ = try await usedVault()
    let (own, old) = (
      harness.paths.personSaves, harness.directory.appendingPathComponent(BrokerPaths.lists[2])
    )
    try await restartBroker {
      try FileManager.default.moveItem(at: own, to: old)
      try setImmutable(true, old)
      try FileManager.default.removeItem(at: harness.paths.protectedFiles.appendingPathComponent(ProtectedName.checkpoint.rawValue))
    }
    defer { try? setImmutable(false, old) }
    XCTAssertEqual(broker.condition, .needsReset(.damaged))
    let window = PasswordsWindowModel(
      broker: broker, activityLog: harness.activity, runner: ImportRunner(worker: builtWorker))
    await window.startFresh()
    XCTAssertNotNil(window.message)
    XCTAssertEqual(window.screen, .needsReset(.damaged), "it is offered again")
    try setImmutable(false, old)
    await window.startFresh()
    XCTAssertNil(window.message)
    try await assertNothingIsKept()
  }

  private func passwordsFolder() throws -> [String] {
    try FileManager.default.contentsOfDirectory(atPath: harness.directory.path)
  }

  /// The desktop asks again until it hears that it is done: after a lost answer, a crash, or a
  /// later step that failed. By then the person may have set up another vault.
  func testAnEraseAskedForAgainNeverTakesANewerVault() async throws {
    var desktop = try await usedVault()
    let first = try await current(desktop)
    same(try await erase(desktop, first).result, .object([:]))
    same(try await current(desktop), "none")
    desktop = try await restartBroker()
    try await setUpAgain()
    let second = try await current(desktop)
    XCTAssertNotEqual(second, first)
    let id = UUID().uuidString.lowercased()
    _ = try await request(desktop, id)
    for old in [first, "none"] {
      same(try await erase(desktop, old).result, .object([:]))
      same(broker.deadlines.count, 1, "not even a sign-in under way ends")
    }
    desktop = try await restartBroker()
    same(try await erase(desktop, first).result, .object([:]))
    XCTAssertEqual(broker.condition, .ready)
    same(try await passwords(), ["synthetic-newer-1"])
    same(try await current(desktop), second, "it keeps its name")

    same(try await erase(desktop, second).result, .object([:]), "a removal of its own")
    try await assertNothingIsKept()
  }

  func testAnEraseThatNamesNoVaultIsRefused() async throws {
    try await harness.ready(items: [Fixtures.login()])
    let desktop = try await harness.client()
    let refused = try await desktop.call("vault.erase")
    same(refused.errorCode, "unavailable")
    XCTAssertEqual(refused.errorMessage?.contains("Update Opensteer"), true)
    XCTAssertEqual(broker.condition, .ready)
    same(try await passwords(), ["synthetic-password-1"])
  }

  private func setMode(_ mode: Int, _ urls: [URL]) throws {
    for url in urls {
      try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
    }
  }

  /// A folder that can't be looked at for a moment is not an empty one.
  func testAVaultThatCannotBeLookedAtIsNotTakenForGone() async throws {
    try await harness.ready(items: [Fixtures.login()])
    let desktop = try await harness.client()
    let vault = try await current(desktop)
    try setMode(0o000, [harness.directory])
    defer { try? setMode(0o700, [harness.directory]) }
    same(try await desktop.call("vault.current").errorCode, "internal")
    same(try await erase(desktop, vault).errorCode, "internal")
    await broker.reload()
    XCTAssertNotEqual(broker.condition, .notSetUp)
    do {
      _ = try await harness.vault.setUp()
      XCTFail("set up over a vault")
    } catch {}
    try? await broker.startFresh()
    try setMode(0o700, [harness.directory])
    try await restartBroker()
    XCTAssertEqual(broker.condition, .ready)
    same(try await passwords(), ["synthetic-password-1"])
  }

  /// Nothing of the vault could be removed: it opens as before, and is still the one asked for.
  func testAVaultThatCannotBeRemovedStillOpens() async throws {
    let desktop = try await usedVault()
    let vault = try await current(desktop)
    let folders = ["", "commits", "objects"].map { harness.paths.vault.appendingPathComponent($0) }
    try setMode(0o500, folders)
    defer { try? setMode(0o700, folders) }
    same(try await erase(desktop, vault).errorCode, "internal")
    XCTAssertEqual(broker.condition, .ready)
    same(try await passwords(), ["synthetic-password-1", "synthetic-typed-1"])
    try setMode(0o700, folders)
    same(try await erase(desktop, vault).result, .object([:]))
    try await assertNothingIsKept()
  }

  /// Only the empty folder is left. The person starts fresh and sets up again before the desktop
  /// asks once more.
  func testAVaultRemovedInPartIsStillTheOneAskedFor() async throws {
    try await harness.ready(items: [Fixtures.login()])
    let desktop = try await harness.client()
    let vault = try await current(desktop)
    try setMode(0o500, [harness.directory])
    defer { try? setMode(0o700, [harness.directory]) }
    same(try await erase(desktop, vault).errorCode, "internal")
    XCTAssertEqual(broker.condition, .needsReset(.damaged))
    same(try await current(desktop), vault)
    try setMode(0o700, [harness.directory])
    try await broker.startFresh()
    try await setUpAgain()
    same(try await erase(desktop, vault).result, .object([:]))
    same(try await passwords(), ["synthetic-newer-1"])
  }

  /// Keys that can't be removed before the Mac's first unlock: the desktop asks again, and a
  /// vault set up since has replaced them.
  func testKeysThatStayAreRemovedWhenAskedAgain() async throws {
    for setsUpAgain in [false, true] {
      try await restart { try BrokerHarness(controlledStore: true) }
      try await harness.ready(items: [Fixtures.login()])
      let desktop = try await harness.client()
      let vault = try await current(desktop)
      let store = try unwrap(harness.controlled)
      store.notUnlockedSinceRestart = true
      same(try await erase(desktop, vault).errorCode, "internal")
      XCTAssertFalse(FileManager.default.fileExists(atPath: harness.paths.vault.path))
      store.notUnlockedSinceRestart = false
      if setsUpAgain { try await setUpAgain() }
      same(try await erase(desktop, vault).result, .object([:]))
      if setsUpAgain {
        same(try await passwords(), ["synthetic-newer-1"])
      } else {
        try await assertNothingIsKept()
      }
    }
  }

  /// Two Homes removed at once each erase, also while the person sets up again.
  func testErasingAndSettingUpAtOnceLeaveWhatTheySay() async throws {
    let desktop = try await harness.client()
    for _ in 0..<20 {
      try await harness.ready()
      let vault = try await current(desktop)
      async let first: Void = broker.eraseVault(named: vault)
      async let second: Void = broker.eraseVault(named: vault)
      async let setup: Void = broker.setUp()
      _ = try await (first, second)
      try? await setup
      let exists = FileManager.default.fileExists(atPath: harness.paths.vault.path)
      XCTAssertEqual(broker.condition, exists ? .ready : .notSetUp)
      try await broker.eraseVault(named: try await current(desktop))
      try await assertNothingIsKept()
    }
  }
}
