import PasswordsCore
import XCTest

@testable import PasswordsBrokerKit

/// Window lifetime, saved items and imports driven through the window model.
@MainActor
final class WindowTests: BrokerTestCase {
  private func model() -> PasswordsWindowModel {
    PasswordsWindowModel(
      broker: broker, activityLog: harness.activity, runner: ImportRunner(worker: builtWorker))
  }

  private func shown(file: StaticString = #filePath, line: UInt = #line) async throws
    -> PasswordsWindowModel
  {
    let window = model()
    await window.loadPasswords()
    guard case .shown = window.logins else {
      XCTFail("the list should be showing", file: file, line: line)
      throw TestClient.Timeout()
    }
    XCTAssertNotNil(broker.windowSession, file: file, line: line)
    return window
  }

  func testScreens() async throws {
    let window = model()
    XCTAssertEqual(window.screen, .setUp)
    XCTAssertTrue(window.development)
    await window.setUp()
    await window.loadPasswords()
    XCTAssertEqual(window.screen, .addPasswords, "ready, but nothing an agent could use yet")
    XCTAssertEqual(window.logins, .shown([]), "the first list is empty")
    XCTAssertTrue(window.agentSignIns)
    _ = try await broker.addLogin(Fixtures.login())
    XCTAssertEqual(window.screen, .ready)
    XCTAssertTrue(window.filled, "the person's errand here is done")
    await window.setAgentSignIns(false)
    XCTAssertFalse(window.agentSignIns)
    XCTAssertEqual(broker.status?.agentSignIns, false)

    try harness.protected.delete(.ownerSigningKey)
    await window.tryAgain()
    try await harness.eventually("needs reset") { window.screen == .needsReset(.otherMac) }
    XCTAssertEqual(window.logins, .loading)
    try harness.protected.delete(.ownerKeyPolicy)
    await window.tryAgain()
    try await harness.eventually("an older version") { window.screen == .needsReset(.olderVersion) }
    XCTAssertNil(window.message)
    await window.startFresh()
    XCTAssertEqual(window.screen, .setUp)
  }

  func testSetupEnablesImportAndManualEntry() async throws {
    let window = model()
    await window.setUp()
    await window.loadPasswords()
    window.importPasswords(from: .chrome)
    XCTAssertEqual(window.importFlow?.stage, .steps(.chrome))
    window.importFlow?.back()
    XCTAssertNil(window.importFlow, "chosen on the screen, so Back returns to it")
    window.addPassword()
    XCTAssertEqual(window.sheet, .add)
  }

  /// An empty vault is the same step whenever the person comes back to it.
  func testAnEmptyVaultReturnsToTheFirstStep() async throws {
    let window = model()
    await window.setUp()
    await window.loadPasswords()
    window.windowClosed()
    XCTAssertEqual(window.screen, .addPasswords)
    XCTAssertEqual(window.logins, .loading)
    await window.loadPasswords()
    window.importPasswords(from: .safari)
    XCTAssertEqual(window.importFlow?.stage, .steps(.safari))
    window.importFlow?.close()

    let added = try await broker.addLogin(Fixtures.login())
    XCTAssertEqual(window.screen, .ready)
    _ = try await broker.deleteLogin(id: try XCTUnwrap(added?.first?.id))
    XCTAssertEqual(window.screen, .addPasswords, "deleting the last one starts over")
  }

  /// Cards are never imported, so the first step is how a person with only a card gets here.
  func testTheFirstCardNeedsNoPasswordFirst() async throws {
    let window = model()
    await window.setUp()
    await window.loadPasswords()
    window.windowClosed()
    await window.loadPasswords()
    window.addCard()
    XCTAssertEqual(window.sheet, .addCard)
    let saved = await window.saveCard(
      CardDraft(number: "4242424242424242", expiryMonth: 3, expiryYear: 2030, cvc: "123"), editing: nil)
    XCTAssertTrue(saved)
    XCTAssertEqual(window.screen, .ready, "a card is enough to not be empty")
    window.windowClosed()
    XCTAssertTrue(window.cards.isEmpty)
    await window.loadPasswords()
    let card = try XCTUnwrap(window.cards.first)
    var edit = try await window.cardForEditing(id: card.id).draft
    edit.number = "5555555555554444"
    same(await window.saveCard(edit, editing: card), true)
    XCTAssertEqual(window.cards.first?.lastFour, "4444")
  }

  func testWindowLoadsAndSearchesSavedLogins() async throws {
    try await harness.ready(items: [
      Fixtures.login(username: "zed@example.com"), Fixtures.login("github.com", username: "sam"),
    ])
    let window = model()
    XCTAssertEqual(window.logins, .loading)
    await window.loadPasswords()
    XCTAssertEqual(window.visibleLogins.map(\.site), ["example.com", "github.com"])
    window.search = "GIT"
    XCTAssertEqual(window.visibleLogins.map(\.username), ["sam"])
    window.windowClosed()
    XCTAssertEqual(window.visibleLogins, [])
    XCTAssertEqual(window.search, "")
    XCTAssertNil(broker.windowSession)
    await window.loadPasswords()
    XCTAssertEqual(window.visibleLogins.count, 2)
  }

  func testAddEditImportAndDelete() async throws {
    try await harness.ready()
    let window = try await shown()
    same(
      await window.add(
        website: "example.com", username: "ana", password: "synthetic-1", twoFactor: "", label: ""),
      .saved)
    let login = try XCTUnwrap(window.visibleLogins.first)
    same(
      await window.edit(
        login, websites: "example.com", username: "ana", newPassword: "synthetic-2",
        twoFactor: "JBSWY3DPEHPK3PXP",
        removeTwoFactor: false, label: "Work"), .saved)
    window.startImport()
    let flow = try XCTUnwrap(window.importFlow)
    await flow.read(try export(), from: .other)
    await flow.importNow()
    XCTAssertEqual(flow.stage, .done(count: 1))
    await window.delete(try XCTUnwrap(window.visibleLogins.first { $0.username == "ana" }))
    same(try await harness.savedItems().map(\.username), ["a"])
  }

  func testCloseLockAndSleepClearTheWindow() async throws {
    try await harness.ready(items: [Fixtures.login()])
    for (what, end) in [
      ("closing the window", { (window: PasswordsWindowModel) in window.windowClosed() }),
      ("a screen lock", { (_: PasswordsWindowModel) in self.broker.screenLocked() }),
      ("sleep", { (_: PasswordsWindowModel) in self.broker.willSleep() }),
    ] {
      let window = try await shown()
      window.sheet = .add
      window.search = "example"
      end(window)
      XCTAssertNil(window.sheet)
      XCTAssertEqual(window.search, "")
      XCTAssertEqual(window.logins, .loading, what)
      XCTAssertNil(broker.windowSession, what)
    }
  }

  func testLateListCannotRepopulateClosedWindow() async throws {
    try await restart { try BrokerHarness(controlledStore: true) }
    try await harness.ready(items: [Fixtures.login()])
    let store = try unwrap(harness.controlled)
    let window = model()
    store.close()
    defer { store.open() }
    let reading = Task { await window.loadPasswords() }
    try await harness.eventually("list blocked") { store.waitingReads == 1 }
    window.windowClosed()
    store.open()
    await reading.value
    XCTAssertTrue(window.visibleLogins.isEmpty)
    XCTAssertNil(window.message)
    XCTAssertNil(broker.windowSession)
  }

  func testChangeDuringOpeningInvalidatesTheFirstList() async throws {
    try await restart { try BrokerHarness(controlledStore: true) }
    try await harness.ready()
    let store = try unwrap(harness.controlled)
    let window = model()
    store.close()
    defer { store.open() }
    let opening = Task { await window.loadPasswords() }
    try await harness.eventually("first list blocked") { store.waitingReads == 1 }

    // Queue a save behind the first list. Publish a change while the window is
    // still loading, so it has to read again to see the new login.
    let draft = Fixtures.login()
    let save = Task { try await self.harness.vault.change { _ in VaultChanges(add: [draft]) } }
    let setting = Task { try await self.broker.setPersonFill(false) }
    try await harness.eventually("change delivered") { !window.personFill }
    store.open()
    _ = try await save.value
    try await setting.value
    await opening.value
    XCTAssertEqual(window.visibleLogins.map(\.username), [draft.username])
  }

  func testInFlightRefreshCannotRepopulateAfterCloseLockOrSleep() async throws {
    try await restart { try BrokerHarness(controlledStore: true) }
    try await harness.ready(items: [Fixtures.login()])
    let store = try unwrap(harness.controlled)
    defer { store.open() }
    let window = model()
    for end in [window.windowClosed, broker.screenLocked, broker.willSleep] {
      await window.loadPasswords()
      XCTAssertEqual(window.visibleLogins.count, 1)
      store.close()
      try await broker.setAgentSignIns(!window.agentSignIns)
      try await harness.eventually("refresh blocked") { store.waitingReads == 1 }
      end()
      store.open()
      _ = try await harness.vault.summaries()
      XCTAssertEqual(window.logins, .loading)
      XCTAssertTrue(window.cards.isEmpty)
      XCTAssertNil(window.message)
      XCTAssertNil(broker.windowSession)
    }
  }

  func testBrokerRefusesWindowActionsOutsideAnOpenWindow() async throws {
    try await harness.ready(items: [Fixtures.login()])
    let id = try unwrap(try await harness.savedItems().first).id
    let seq = try harness.headSeq()
    let attempts: [(String, () async throws -> Void)] = [
      ("list", { _ = try await self.broker.listLogins() }),
      ("add", { _ = try await self.broker.addLogin(Fixtures.login("example.org")) }),
      (
        "edit",
        {
          _ = try await self.broker.updateLogin(
            LoginEdit(
              id: id, revision: 1, origins: ["https://example.com"], loginURL: "https://example.com/login",
              username: "alice@example.com",
              password: "synthetic-x", totp: nil, label: nil))
        }
      ),
      ("delete", { _ = try await self.broker.deleteLogin(id: id) }),
      ("import", { _ = try self.broker.beginImport() }),
    ]
    for (what, attempt) in attempts {
      do {
        try await attempt()
        XCTFail("\(what) outside a window")
      } catch {
        XCTAssertEqual(error as? VaultServiceError, .windowClosed, what)
      }
    }
    XCTAssertEqual(try harness.headSeq(), seq, "nothing written")

    // A window still drawn as shown after it closed.
    let window = try await shown()
    let stale = PasswordsWindowModel(
      broker: broker, activityLog: harness.activity, runner: ImportRunner(worker: builtWorker))
    window.windowClosed()
    same(
      await stale.add(
        website: "example.net", username: "x", password: "synthetic", twoFactor: "", label: ""),
      .stays(nil))
    XCTAssertEqual(try harness.headSeq(), seq)
  }

  func testDestinationEditsRequireReviewBeforeWriting() async throws {
    try await harness.ready()
    let window = try await shown()
    _ = await window.add(
      website: "example.com", username: "ana", password: "synthetic-1", twoFactor: "", label: "")
    for (websites, username, what) in [
      ("example.com", "ana@example.com", "username"),
      ("example.com\nlogin.example.com", "ana@example.com", "websites"),
      ("login.example.com", "ana@example.com", "login page"),
    ] {
      let seq = try harness.headSeq()
      let login = try XCTUnwrap(window.visibleLogins.first)
      let outcome = await window.edit(
        login, websites: websites, username: username, newPassword: "", twoFactor: "",
        removeTwoFactor: false, label: "Work")
      guard case .review(let edit) = outcome else { return XCTFail(what) }
      XCTAssertTrue(Copy.loginChanges(edit).contains(username))
      XCTAssertTrue(Copy.loginChanges(edit).contains(edit.loginURL))
      XCTAssertEqual(try harness.headSeq(), seq, "no write before review")
      same(await window.saveEdit(edit), .saved, what)
    }
    let saved = try unwrap(try await harness.savedItems().first)
    XCTAssertEqual(saved.origins, ["https://login.example.com"])
    XCTAssertEqual(saved.loginURL, "https://login.example.com/")
    XCTAssertEqual(saved.username, "ana@example.com")
  }

  func testDestinationReviewCannotOverwriteANewerLogin() async throws {
    try await harness.ready(items: [Fixtures.login()])
    let window = try await shown()
    let login = try XCTUnwrap(window.visibleLogins.first)
    let outcome = await window.edit(login, websites: "example.org", username: login.username,
      newPassword: "", twoFactor: "", removeTwoFactor: false, label: "")
    guard case .review(let edit) = outcome else { return XCTFail("expected review") }
    same(await window.edit(login, websites: "example.com", username: login.username,
      newPassword: "synthetic-new", twoFactor: "", removeTwoFactor: false, label: ""), .saved)
    same(await window.saveEdit(edit), .stays(Copy.changedElsewhere))
    same(try await harness.savedItems().first?.origins, login.origins)
  }

  func testInvalidFormsAreRejected() async throws {
    try await harness.ready()
    let window = try await shown()
    for (website, password, twoFactor, expected) in [
      ("", "x", "", Copy.badWebsite), ("http://example.com", "x", "", Copy.badWebsite),
      ("127.0.0.1", "x", "", Copy.badWebsite),
      ("example.com", "", "", Copy.noPassword),
      ("example.com", "x", "not base32!", Copy.badTwoFactor),
      ("example.com", String(repeating: "p", count: 4_097), "", Copy.tooLong),
    ] {
      let outcome = await window.add(
        website: website, username: "a", password: password, twoFactor: twoFactor, label: "")
      XCTAssertEqual(outcome, .stays(expected), website)
    }
    _ = await window.add(
      website: "example.com", username: "a", password: "synthetic", twoFactor: "", label: "")
    let login = try XCTUnwrap(window.visibleLogins.first)
    same(
      await window.edit(
        login, websites: "http://example.com", username: "b", newPassword: "", twoFactor: "",
        removeTwoFactor: false, label: ""),
      .stays(Copy.badWebsite), "a bad destination edit asks nothing")
  }

  /// U8: one commit per action.
  func testAddEditDeleteAreOneCommitEach() async throws {
    try await harness.ready()
    let window = try await shown()
    var seq = try harness.headSeq()

    let added = await window.add(
      website: "https://example.com/login", username: "ana@example.com", password: "synthetic-1",
      twoFactor: "JBSWY3DPEHPK3PXP", label: "Work")
    XCTAssertEqual(added, .saved)
    XCTAssertEqual(try harness.headSeq(), seq + 1)
    seq += 1
    let login = try XCTUnwrap(
      window.visibleLogins.first, "the list shows the change without asking again")
    XCTAssertEqual(login.loginURL, "https://example.com/login")
    XCTAssertTrue(login.hasTOTP)

    let edited = await window.edit(
      login, websites: "example.com\nlogin.example.com", username: "ana@example.com",
      newPassword: "", twoFactor: "",
      removeTwoFactor: true, label: "Work")
    guard case .review(let edit) = edited else { return XCTFail("expected review") }
    same(await window.saveEdit(edit), .saved)
    XCTAssertEqual(try harness.headSeq(), seq + 1)
    seq += 1
    let saved = try await harness.savedItems()
    XCTAssertEqual(saved.first?.origins, ["https://example.com", "https://login.example.com"])
    XCTAssertEqual(
      saved.first?.password, "synthetic-1", "an empty new password keeps the saved one")
    XCTAssertNil(saved.first?.totp)
    XCTAssertEqual(window.visibleLogins.first?.hasTOTP, false)

    let unchanged = await window.edit(
      try XCTUnwrap(window.visibleLogins.first), websites: "example.com\nlogin.example.com",
      username: "ana@example.com",
      newPassword: "", twoFactor: "", removeTwoFactor: false, label: "Work")
    XCTAssertEqual(unchanged, .saved)
    XCTAssertEqual(try harness.headSeq(), seq, "an edit that changes nothing writes nothing")

    await window.delete(try XCTUnwrap(window.visibleLogins.first))
    XCTAssertEqual(try harness.headSeq(), seq + 1)
    XCTAssertEqual(window.logins, .shown([]))
    let remaining = try await harness.savedItems()
    XCTAssertTrue(remaining.isEmpty)
  }

  /// U23, G14: each login says which personal Deployments may use it, each with Remove.
  func testLoginsShowWhereAgentsMayUseThem() async throws {
    try await restart { try BrokerHarness(controlledStore: true) }
    try await harness.ready(items: [Fixtures.login()])
    let desktop = try await harness.client()
    for deployment in [Fixtures.deployment, Fixtures.otherDeployment] {
      let id = UUID().uuidString.lowercased()
      let account = try unwrap(try await request(desktop, id, deployment: deployment)["accounts"]?[0])
      _ = try await desktop.allow(Fixtures.approve(id, account, remember: true))
      _ = try await desktop.call("signin.cancel", Fixtures.transaction(id))
    }
    let window = try await shown()
    let login = try XCTUnwrap(window.visibleLogins.first)
    XCTAssertEqual(login.grants.map(\.deploymentName), ["Personal", "Other Opensteer"])
    XCTAssertEqual(Copy.allowedIn("Personal", site: nil), "Allowed for your agent in: Personal")
    XCTAssertEqual(
      Copy.allowedIn("Personal", site: "example.org"),
      "Allowed for your agent in: Personal, on example.org")
    // The background read starts before removal and finishes listing cards
    // afterward. Its old list must not bring the removed grant back.
    let store = try unwrap(harness.controlled)
    store.close()
    defer { store.open() }
    try await broker.setAgentSignIns(false)
    try await harness.eventually("refresh blocked") { store.waitingReads == 1 }
    Task { store.open() }
    await window.removeGrant(try XCTUnwrap(login.grants.first))
    XCTAssertEqual(
      window.visibleLogins.first?.grants.map(\.deploymentName), ["Other Opensteer"],
      "the list follows at once")
    _ = try await harness.vault.summaries()
    XCTAssertEqual(window.visibleLogins.first?.grants.map(\.deploymentName), ["Other Opensteer"])
    XCTAssertEqual(try harness.savedGrants().map(\.deploymentName), ["Other Opensteer"])
  }

  func testImportIsOneCommit() async throws {
    try await harness.ready(items: [Fixtures.login(username: "alice", password: "synthetic-same")])
    let window = try await shown()
    window.startImport()
    let flow = try XCTUnwrap(window.importFlow)
    XCTAssertEqual(window.sheet, .importing)
    flow.choose(.other)
    XCTAssertEqual(flow.stage, .steps(.other))
    let export = harness.directory.appendingPathComponent("export.csv")
    let csv = """
      url,username,password
      https://example.com,alice,synthetic-same
      https://example.org,bob,synthetic-bob
      https://example.net,carol,synthetic-carol
      http://plain.example,dave,synthetic-dave
      https://example.org,erin,
      """
    try Data(csv.utf8).write(to: export)
    let seq = try harness.headSeq()

    await flow.read(export, from: .other)
    guard case .preview(_, let preview) = flow.stage else { return XCTFail("\(flow.stage)") }
    XCTAssertEqual(preview.new, 2)
    XCTAssertEqual(preview.updates, 0)
    XCTAssertEqual(preview.alreadySaved, 1)
    XCTAssertEqual(
      preview.skipped,
      [
        ImportPreview.SkippedRow(row: 5, reason: "not an https website"),
        ImportPreview.SkippedRow(row: 6, reason: "no password"),
      ])
    XCTAssertEqual(
      Copy.importCounts(new: 2, updates: 0, already: 1, skipped: 2),
      "2 new · 1 already saved · 2 skipped")
    XCTAssertEqual(Copy.importCounts(new: 0, updates: 1, already: 0, skipped: 0), "1 update")
    XCTAssertEqual(try harness.headSeq(), seq, "nothing is written before Import")

    await flow.importNow()
    XCTAssertEqual(flow.stage, .done(count: 2))
    XCTAssertEqual(try harness.headSeq(), seq + 1, "one commit")
    let usernames = try await harness.savedItems().map(\.username).sorted()
    XCTAssertEqual(usernames, ["alice", "bob", "carol"])

    flow.moveFileToTrash()
    XCTAssertFalse(FileManager.default.fileExists(atPath: export.path))
    XCTAssertNil(window.importFlow)
    try await harness.eventually("the list read again") { window.visibleLogins.count == 3 }
  }

  func testImportReportsConflictsPlainly() async throws {
    try await harness.ready()
    let window = try await shown()
    window.startImport()
    let flow = try XCTUnwrap(window.importFlow)
    let export = harness.directory.appendingPathComponent("seeds.csv")
    try Data(
      """
      url,username,password,totp
      https://example.com,alice,synthetic,JBSWY3DPEHPK3PXP
      https://example.com,alice,synthetic,GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
      """.utf8
    ).write(to: export)
    await flow.read(export, from: .other)
    guard case .preview(_, let preview) = flow.stage else { return XCTFail("\(flow.stage)") }
    XCTAssertEqual(preview.importCount, 0)
    XCTAssertEqual(
      preview.skipped.map(\.reason), [ImportText.conflictInFile, ImportText.conflictInFile])
    flow.close()
    try await harness.eventually("the prepared import is dropped") { window.importFlow == nil }
  }

  func testScreenLockDropsAPreparedImport() async throws {
    try await harness.ready()
    let window = try await shown()
    window.startImport()
    let flow = try XCTUnwrap(window.importFlow)
    let export = harness.directory.appendingPathComponent("export.csv")
    try Data("url,username,password\nhttps://example.com,a,synthetic\n".utf8).write(to: export)
    await flow.read(export, from: .chrome)
    guard case .preview = flow.stage else { return XCTFail("\(flow.stage)") }
    let id = try XCTUnwrap(flow.importID)
    let seq = try harness.headSeq()
    broker.screenLocked()
    XCTAssertNil(window.importFlow, "the sheet closes with the window")
    XCTAssertEqual(window.logins, .loading)
    await assertEnded(id, seq: seq)
  }

  /// U11: quitting ends the import before the process does.
  func testStopEndsTheImport() async throws {
    try await harness.ready()
    let window = try await shown()
    window.startImport()
    let flow = try XCTUnwrap(window.importFlow)
    await flow.read(try export(), from: .other)
    guard case .preview = flow.stage else { return XCTFail("\(flow.stage)") }
    let id = try XCTUnwrap(flow.importID)
    let seq = try harness.headSeq()
    broker.stop()
    await assertEnded(id, seq: seq)
  }

  /// Import `id` cannot be committed, nothing was written, and the vault it unlocked is dropped.
  private func assertEnded(
    _ id: ImportID, seq: Int64, file: StaticString = #filePath, line: UInt = #line
  ) async {
    do {
      _ = try await broker.commitImport(id)
      XCTFail("an ended import cannot be committed", file: file, line: line)
    } catch {
      XCTAssertEqual(error as? VaultServiceError, .noImport, file: file, line: line)
    }
    XCTAssertEqual(try? harness.headSeq(), seq, "nothing was written", file: file, line: line)
    let holds = await harness.vault.holdsImport
    XCTAssertFalse(holds, "the vault unlocked for it is dropped", file: file, line: line)
  }

  private func export(_ name: String = "export.csv") throws -> URL {
    let url = harness.directory.appendingPathComponent(name)
    try Data("url,username,password\nhttps://example.com,a,synthetic-import\n".utf8).write(to: url)
    return url
  }

  /// U11: closing the window ends the import, whatever the sheet showed.
  func testClosingTheWindowEndsTheImport() async throws {
    try await harness.ready()
    let window = try await shown()
    window.startImport()
    let flow = try XCTUnwrap(window.importFlow)
    await flow.read(try export(), from: .other)
    guard case .preview = flow.stage else { return XCTFail("\(flow.stage)") }
    let id = try XCTUnwrap(flow.importID)
    let holds = await harness.vault.holdsImport
    XCTAssertTrue(holds)
    let seq = try harness.headSeq()
    window.windowClosed()
    XCTAssertNil(window.importFlow)
    XCTAssertNil(broker.windowSession)
    await assertEnded(id, seq: seq)
  }

  /// U12: a file read that finishes after the window closed does not bring the import back.
  func testLateCompletionsDoNotReopenAnImport() async throws {
    try await harness.ready()
    let slow = harness.directory.appendingPathComponent("slow-worker")
    try Data("#!/bin/sh\n/bin/sleep 0.5\nexec '\(builtWorker.path)'\n".utf8).write(to: slow)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: slow.path)
    let window = PasswordsWindowModel(
      broker: broker, activityLog: harness.activity, runner: ImportRunner(worker: slow))
    await window.loadPasswords()
    window.startImport()
    let reading = try XCTUnwrap(window.importFlow)
    let first = try export()
    let parse = Task { await reading.read(first, from: .other) }
    try await harness.eventually("reading") { reading.stage == .reading(.other) }
    let parsing = try XCTUnwrap(reading.importID)
    window.windowClosed()
    await parse.value
    await assertEnded(parsing, seq: try harness.headSeq())
  }

  /// U16: a named pipe in place of the export is refused at once, not waited on.
  func testNamedPipeExportIsRefusedAtOnce() async throws {
    try await harness.ready()
    let window = try await shown()
    window.startImport()
    let flow = try XCTUnwrap(window.importFlow)
    let pipe = harness.directory.appendingPathComponent("export.csv")
    XCTAssertEqual(mkfifo(pipe.path, 0o600), 0)
    let started = Date()
    await flow.read(pipe, from: .other)
    XCTAssertLessThan(Date().timeIntervalSince(started), 1, "nothing waited for a writer")
    XCTAssertEqual(flow.stage, .failed(.other, Copy.couldNotRead))
  }

  /// I24 in the preview: web addresses Bitwarden never fills are left out and listed.
  func testImportListsLeftOutAddresses() async throws {
    try await harness.ready()
    let window = try await shown()
    window.startImport()
    let flow = try XCTUnwrap(window.importFlow)
    let export = harness.directory.appendingPathComponent("bitwarden.json")
    try Data(
      #"{"encrypted":false,"items":[{"type":1,"name":"Work","login":{"uris":[{"match":null,"uri":"https://work.example.com"},{"match":5,"uri":"https://kiosk.example.org"}],"username":"a","password":"synthetic","totp":null}}]}"#
        .utf8
    ).write(to: export)
    await flow.read(export, from: .bitwarden)
    guard case .preview(_, let preview) = flow.stage else { return XCTFail("\(flow.stage)") }
    XCTAssertEqual(preview.new, 1)
    XCTAssertEqual(
      preview.leftOut,
      [ImportPreview.SkippedRow(row: 1, reason: "Bitwarden is set never to fill it there")])
    XCTAssertEqual(
      Copy.leftOutAddress(1, "Bitwarden is set never to fill it there"),
      "Row 1, one web address: Bitwarden is set never to fill it there")
    flow.close()
  }

  func testUnreadableExportsSaySo() async throws {
    try await harness.ready()
    let window = try await shown()
    window.startImport()
    let flow = try XCTUnwrap(window.importFlow)
    let export = harness.directory.appendingPathComponent("encrypted.json")
    try Data(contentsOf: coreFixtures.appendingPathComponent("bitwarden-encrypted.json")).write(
      to: export)
    await flow.read(export, from: .bitwarden)
    XCTAssertEqual(
      flow.stage, .failed(.bitwarden, "Export from Bitwarden without a password, then import."))
  }

  func testBrowserSaveRefreshesOpenWindowList() async throws {
    try await harness.ready()
    let window = try await shown()
    XCTAssertEqual(window.screen, .addPasswords)
    XCTAssertEqual(window.visibleLogins, [])

    let client = try await harness.client(greet: false)
    _ = try await client.hello(version: 10)
    let id = UUID().uuidString.lowercased()
    let began = try await client.call(
      "save.begin",
      .object([
        "transactionId": .string(id),
        "origin": .string("https://example.com"),
        "username": .string("alice@example.com"),
        "password": .string("synthetic-typed-1"),
      ])
    ).result
    XCTAssertEqual(began?["decision"], .string("offer"))
    let committed = try await client.call("save.commit", Fixtures.transaction(id)).result
    XCTAssertEqual(committed, Wire.SaveCommitResult.saved.json)

    try await harness.eventually("open Passwords window reloads logins saved from the browser") {
      window.screen == .ready && window.visibleLogins.map(\.username) == ["alice@example.com"]
    }
  }
}
