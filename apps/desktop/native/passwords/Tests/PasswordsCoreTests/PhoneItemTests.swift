import XCTest
@testable import PasswordsCore

final class PhoneItemTests: XCTestCase {
  private func phone(_ passcode: String = "123456", id: String = "00008140-1") -> PhoneDraft {
    PhoneDraft(phone: id, name: "Work iPhone", passcode: passcode)
  }

  func testValidation() throws {
    for passcode in ["1", "123456", "Ab 12!~", String(repeating: "a", count: 64)] {
      XCTAssertNoThrow(try phone(passcode).validate())
    }
    for passcode in ["", "123\n456", "é12345", "１２３４", String(repeating: "a", count: 65)] {
      XCTAssertThrowsError(try phone(passcode).validate())
    }
    for id in ["", "a b", "é", String(repeating: "a", count: 129)] {
      XCTAssertThrowsError(try phone(id: id).validate())
    }
  }

  /// One passcode for each iPhone. Saving again replaces it and lifts a refusal.
  func testSavedOncePerPhoneAndRefusedUntilSavedAgain() throws {
    let fixture = try VaultFixture(items: [draft()])
    try fixture.withUnlocked { _ = try $0.commit(VaultChanges(savePhone: self.phone())) }
    try fixture.withUnlocked { _ = try $0.commit(VaultChanges(savePhone: self.phone("654321", id: "00008140-2"))) }
    let first = try fixture.withUnlocked { try XCTUnwrap($0.phones().first { $0.draft.phone == "00008140-1" }) }
    XCTAssertEqual(first.draft, phone())
    XCTAssertFalse(first.refused)
    XCTAssertEqual(first.revision, 1)

    try fixture.withUnlocked { _ = try $0.commit(VaultChanges(refusePhone: first.id)) }
    try fixture.withUnlocked { vault in
      let phones = try vault.phones()
      XCTAssertEqual(phones.count, 2)
      XCTAssertEqual(phones.filter(\.refused).map(\.id), [first.id])
    }
    // The same passcode again is the person's word that it is right.
    try fixture.withUnlocked { _ = try $0.commit(VaultChanges(savePhone: self.phone())) }
    try fixture.withUnlocked { vault in
      let saved = try XCTUnwrap(vault.phones().first { $0.id == first.id })
      XCTAssertFalse(saved.refused)
      XCTAssertEqual(saved.revision, 3)
      XCTAssertEqual(saved.createdAt, first.createdAt)
      // It is neither a login nor a card, and no website reaches it.
      XCTAssertEqual(try vault.items().count, 1)
      XCTAssertTrue(try vault.cards().isEmpty)
      XCTAssertThrowsError(try vault.item(id: first.id))
      XCTAssertThrowsError(try vault.card(id: first.id))
      _ = try vault.commit(VaultChanges(delete: [first.id]))
      XCTAssertEqual(try vault.phones().map(\.draft.phone), ["00008140-2"])
    }
  }

  /// An Opensteer from before iPhone passcodes reads the entry as a login of a version it does not
  /// know, which every reader leaves out.
  func testAnEarlierVersionLeavesItOut() throws {
    let item = PhoneItem(
      id: "00000000-0000-4000-8000-000000000001", draft: phone(), refused: false, createdAt: 0, updatedAt: 0,
      revision: 1)
    XCTAssertThrowsError(try Item(json: item.json, revision: 1)) { error in
      guard case VaultError.unsupportedVersion = error else { return XCTFail("\(error)") }
    }
  }
}
