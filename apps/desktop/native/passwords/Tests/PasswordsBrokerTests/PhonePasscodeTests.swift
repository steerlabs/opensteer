import Foundation
import PasswordsCore
import XCTest
@testable import PasswordsBrokerKit

@MainActor
final class PhonePasscodeTests: BrokerTestCase {
  private let phone = "00008140-0000000000000001"

  private func open(_ desktop: TestClient, _ phones: [Wire.Phone]) async throws {
    let answer = try await desktop.call("window.open", .object(["phones": .array(phones.map(\.json))]))
    same(answer.result, .object([:]))
  }

  private func passcode(_ desktop: TestClient, _ phone: String? = nil) async throws -> JSONValue? {
    try await desktop.call("phone.passcode", .object(["phone": .string(phone ?? self.phone)])).result
  }

  private func kept(_ reason: Wire.PhonePasscode.Reason) -> JSONValue { Wire.PhonePasscode.kept(reason).json }

  private func window() async throws -> PasswordsWindowModel {
    let window = PasswordsWindowModel(
      broker: broker, activityLog: harness.activity, runner: ImportRunner(worker: builtWorker))
    await window.loadPasswords()
    return window
  }

  func testThePersonSavesItOnceAndOnlyThisIPhoneGetsIt() async throws {
    let desktop = try await harness.client()
    same(try await passcode(desktop), kept(.notSaved), "nothing is set up")
    try await broker.setUp()
    same(try await passcode(desktop), kept(.notSaved))

    let window = try await window()
    XCTAssertTrue(window.phones.isEmpty)
    try await open(desktop, [Wire.Phone(id: phone, name: "Work iPhone")])
    XCTAssertEqual(harness.windows.opened, 1)
    try await harness.eventually("the iPhone is offered") { window.phones.map(\.name) == ["Work iPhone"] }
    let row = try XCTUnwrap(window.phones.first)
    XCTAssertEqual(row.passcode, .missing)
    let bad = await window.savePasscode("12\n34", for: row)
    XCTAssertEqual(bad, .stays(Copy.badPasscode))
    window.sheet = .passcode(row)
    let saved = await window.savePasscode("123456", for: row)
    XCTAssertEqual(saved, .saved)
    XCTAssertNil(window.sheet)
    XCTAssertEqual(window.phones.map(\.passcode), [.saved])
    XCTAssertEqual(window.screen, .ready, "a passcode is enough to not be empty")

    same(try await passcode(desktop)?["value"], .string("123456"))
    same(try await passcode(desktop, "another"), kept(.notSaved))
    let status = try CanonicalJSON.encode(try unwrap(try await desktop.call("status").result))
    XCTAssertFalse(String(decoding: status, as: UTF8.self).contains("123456"))

    // The switch that lets agents use what is saved here covers it too.
    await window.setAgentSignIns(false)
    same(try await passcode(desktop), kept(.passwordsOff))
    await window.setAgentSignIns(true)

    // An iPhone that is no longer set up here stays listed until the person deletes its passcode.
    try await open(desktop, [])
    try await harness.eventually("still listed") { window.phones.map(\.name) == ["Work iPhone"] }
    let saving = try XCTUnwrap(window.phones.first)
    window.sheet = .add
    await window.deletePasscode(of: saving)
    await window.deletePasscode(of: saving)
    XCTAssertNil(window.message, "deleting it twice is no problem to tell")
    XCTAssertEqual(window.sheet, .add, "and closes nothing the person opened since")
    XCTAssertTrue(window.phones.isEmpty)
    same(try await passcode(desktop), kept(.notSaved))
  }

  func testARefusedOneIsKeptBackUntilItIsSavedAgain() async throws {
    try await broker.setUp()
    let desktop = try await harness.client()
    let window = try await window()
    try await open(desktop, [Wire.Phone(id: phone, name: "Work iPhone")])
    try await harness.eventually("the iPhone is offered") { !window.phones.isEmpty }
    let row = try XCTUnwrap(window.phones.first)
    _ = await window.savePasscode("111111", for: row)
    func refuse(_ saved: JSONValue) async throws {
      let answer = try await desktop.call(
        "phone.passcode-refused", .object(["phone": .string(phone), "saved": saved]))
      same(answer.result, .object([:]))
    }
    let first = try unwrap(try await passcode(desktop)?["saved"])
    try await refuse(first)
    same(try await passcode(desktop), kept(.refused))
    try await harness.eventually("the window says so") { window.phones.map(\.passcode) == [.refused] }

    // Also after the vault is opened anew.
    await broker.reload()
    same(try await passcode(desktop), kept(.refused))

    await window.loadPasswords()
    _ = await window.savePasscode("222222", for: row)
    same(try await passcode(desktop)?["value"], .string("222222"))
    // A late word about an earlier one leaves this one usable, also after a delete in between.
    try await refuse(first)
    let second = try unwrap(try await passcode(desktop)?["saved"])
    await window.deletePasscode(of: try XCTUnwrap(window.phones.first))
    _ = await window.savePasscode("333333", for: row)
    try await refuse(second)
    same(try await passcode(desktop)?["value"], .string("333333"))
  }

  func testRemovingTheMacErasesIt() async throws {
    try await broker.setUp()
    let desktop = try await harness.client()
    try broker.windowOpened()
    try await broker.savePasscode(
      "123456", for: PhoneRow(Wire.Phone(id: phone, name: "Work iPhone"), saved: nil))
    let vault = try unwrap(try await desktop.call("vault.current").result?["vault"]?.string)
    try await broker.eraseVault(named: "another")
    same(try await passcode(desktop)?["value"], .string("123456"), "another vault's removal")
    try await broker.eraseVault(named: vault)
    same(try await passcode(desktop), kept(.notSaved))
    do {
      try await broker.savePasscode(
        "123456", for: PhoneRow(Wire.Phone(id: phone, name: "Work iPhone"), saved: nil))
      XCTFail("saved without a window")
    } catch VaultServiceError.windowClosed {}
  }

  func testParametersAreClosed() async throws {
    try await harness.ready()
    let desktop = try await harness.client()
    let cases: [(String, JSONValue)] = [
      ("phone.passcode", .object([:])),
      ("phone.passcode", .object(["phone": .string("")])),
      ("phone.passcode", .object(["phone": .string("a b")])),
      ("phone.passcode", .object(["phone": .string(phone), "site": .string("https://example.com")])),
      ("phone.passcode-refused", .object(["phone": .string(phone)])),
      ("window.open", .object(["phones": .string(phone)])),
      ("window.open", .object(["phones": .array([.object(["id": .string(phone)])])])),
      ("window.open", .object(["phones": .array([.object(["id": .string(phone), "name": .string("")])])])),
    ]
    for (method, params) in cases {
      same(try await desktop.call(method, params).errorCode, "invalid", method)
    }
    XCTAssertEqual(harness.windows.opened, 0)
  }
}
