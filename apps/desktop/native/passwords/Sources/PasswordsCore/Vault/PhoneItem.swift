import Foundation

/// The passcode of one iPhone this Mac drives, as the person typed it.
public struct PhoneDraft: Sendable, Equatable {
  /// What this Mac knows the iPhone by.
  public var phone: String
  /// Its name when this was saved, for the window to show.
  public var name: String
  public var passcode: String

  public init(phone: String, name: String, passcode: String) {
    self.phone = phone
    self.name = name
    self.passcode = passcode
  }

  /// A passcode is what the iPhone's keyboard entry can type.
  public func validate() throws {
    guard PhoneDraft.isIdentifier(phone), (1...400).contains(name.utf8.count),
      (1...64).contains(passcode.utf8.count), passcode.utf8.allSatisfy({ (0x20...0x7e).contains($0) })
    else { throw VaultError.invalidItem("invalid iPhone passcode") }
  }

  /// Printable ASCII, so that two of them are equal only when they are the same.
  public static func isIdentifier(_ phone: String) -> Bool {
    (1...128).contains(phone.utf8.count) && phone.utf8.allSatisfy { (0x21...0x7e).contains($0) }
  }
}

/// At most one for each iPhone.
public struct PhoneItem: Sendable {
  public let id: String
  public let draft: PhoneDraft
  /// The iPhone refused it, so it is not typed again until the person saves it again.
  public let refused: Bool
  public let createdAt: Int64
  public let updatedAt: Int64
  public let revision: Int64

  /// Names this entry as it was saved: another one, or a later save, has another name.
  public var saved: String { "\(id).\(revision)" }

  init(id: String, draft: PhoneDraft, refused: Bool, createdAt: Int64, updatedAt: Int64, revision: Int64) {
    self.id = id
    self.draft = draft
    self.refused = refused
    self.createdAt = createdAt
    self.updatedAt = updatedAt
    self.revision = revision
  }

  var json: JSONValue {
    .object(["v": .integer(4), "kind": .string("phone"), "id": .string(id),
      "createdAt": .integer(createdAt), "updatedAt": .integer(updatedAt),
      "phone": .string(draft.phone), "name": .string(draft.name), "passcode": .string(draft.passcode),
      "refused": .integer(refused ? 1 : 0)])
  }

  init(json: JSONValue, revision: Int64) throws {
    let object = try StrictObject(json, keys: ["v", "kind", "id", "createdAt", "updatedAt",
      "phone", "name", "passcode", "refused"], context: "iPhone passcode")
    guard try object.integer("v") == 4, try object.string("kind") == "phone" else {
      throw VaultError.invalidItem("invalid iPhone passcode kind")
    }
    id = try object.string("id")
    createdAt = try object.integer("createdAt")
    updatedAt = try object.integer("updatedAt")
    self.revision = revision
    draft = PhoneDraft(
      phone: try object.string("phone"), name: try object.string("name"), passcode: try object.string("passcode"))
    refused = try object.integer("refused") != 0
    try draft.validate()
    guard VaultIDs.isUUID(id), createdAt >= 0, updatedAt >= createdAt else {
      throw VaultError.invalidItem("invalid iPhone passcode identity")
    }
  }
}
