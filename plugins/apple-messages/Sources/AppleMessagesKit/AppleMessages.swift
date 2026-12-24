import Foundation
import MacPluginKit
import OpensteerAppleData

/// Messages on this Mac: the history read from `chat.db` under this app's Full Disk Access, names
/// from its access to Contacts, and sends made through the Messages app under its Automation
/// permission.
///
/// Reading and sending go two ways on purpose. `chat.db` is the only complete history and is
/// readable with nothing running; sending is the app's own business, and a row written to the
/// database is a message nobody delivers.
public struct AppleMessages: MacPlugin {
  let query: MessagesQuery
  let files: MessagesFiles
  let automation: MessagesAutomation
  /// The one queue: an agent's sends and the chat channel's, so Messages is never asked two things
  /// at once.
  let outbox: MessagesOutbox
  let channel: IMessageChannel

  public static func standard() -> AppleMessages {
    guard let app = PluginAppIdentity.current else {
      preconditionFailure("Messages is served only by its own app.")
    }
    return serving(app)
  }

  /// Every folder below the home folder is named as it should be, and a link in its place is refused
  /// where it is opened: only this app's Full Disk Access would reach what is behind one.
  static func serving(_ app: PluginAppIdentity) -> AppleMessages {
    let library = app.home.appendingPathComponent("Library", isDirectory: true)
    let messages = library.appendingPathComponent("Messages", isDirectory: true)
    let database = messages.appendingPathComponent("chat.db").path
    let automation = MessagesAutomation(
      target: MessagesApp(), allowed: app.folder.appendingPathComponent("automation-allowed"))
    let outbox = MessagesOutbox(run: { await MessagesSender.runOsascript($0) })
    return AppleMessages(
      query: MessagesQuery(path: database, clock: .mac, contacts: { try MessagesContacts.records(budget: $0) }),
      files: MessagesFiles(
        databasePath: database,
        attachmentRoots: [
          messages.appendingPathComponent("Attachments"),
          library.appendingPathComponent("SMS/Attachments"),
        ],
        stagingRoot: messages.appendingPathComponent("Attachments/opensteer"),
        folder: app.files),
      automation: automation,
      outbox: outbox,
      channel: IMessageChannel(
        databasePath: database, clock: .mac,
        account: { polling in
          // Every script the channel runs asks Messages which account it uses first, so this one
          // check keeps them all from ever becoming the consent prompt in front of the person,
          // whenever a poll comes.
          try await automation.allowSending(polling: polling)
          return try await IMessageChannel.messagesAccount()
        },
        outbox: outbox,
        sendRecords: app.folder.appendingPathComponent("imessage-sends.json")))
  }

  public var permissions: [any PluginPermission] {
    [FullDiskAccessPermission(), MessagesContacts.permission, automation]
  }

  /// Names come from Contacts only where a query asks for one, so reading does not need them.
  public func needs(_ tool: PluginTool) -> [any PluginPermission] {
    tool.readOnly ? [FullDiskAccessPermission()] : [automation]
  }

  public func call(_ tool: String, arguments: [String: JSONValue], budget: WorkBudget) async throws
    -> JSONValue
  {
    switch tool {
    case "query_messages":
      struct Arguments: Decodable { let sql: String }
      let asked = try DataArguments.decode(Arguments.self, from: arguments)
      return try query.run(asked.sql, budget: budget)
    case "export_attachment":
      struct Arguments: Decodable { let attachmentId: String }
      let asked = try DataArguments.decode(Arguments.self, from: arguments)
      return try files.export(asked.attachmentId, budget: budget)
    case "send_message":
      let asked = try DataArguments.decode(MessagesSender.Arguments.self, from: arguments)
      _ = try MessagesSender.requests(asked, staged: asked.files ?? [])
      // Only ever a definite answer found without asking: an agent's send never becomes the
      // consent prompt in front of the person.
      try await automation.allowSending()
      let staged = try files.stage(asked.files ?? [], budget: budget)
      _ = try await outbox.run(MessagesSender.requests(asked, staged: staged), budget: budget)
      // Messages says it accepted the message, never that it arrived.
      return .object(["accepted": .bool(true)])
    default:
      throw HelperError(.unsupported, "This operation is not supported.")
    }
  }

  /// The chat channel's, which the desktop takes only from the channel itself.
  public func request(_ method: String, params: [String: JSONValue], budget: WorkBudget)
    async throws -> JSONValue
  {
    switch method {
    case "imessage/account":
      return try JSONValue(encoding: await channel.account())
    case "imessage/poll":
      struct Params: Decodable {
        let accountId: String
        let after: IMessagePosition
        let limit: Int
        let owner: String
      }
      let asked = try DataArguments.decode(Params.self, from: params)
      return try JSONValue(
        encoding: await channel.poll(
          owner: asked.owner, accountId: asked.accountId, after: asked.after, limit: asked.limit))
    case "imessage/send":
      struct Params: Decodable {
        let accountId: String
        let key: String
        let owner: String
        let text: String
        let to: String
      }
      let asked = try DataArguments.decode(Params.self, from: params)
      return try JSONValue(
        encoding: await channel.send(
          owner: asked.owner, accountId: asked.accountId, key: asked.key, to: asked.to,
          text: asked.text, budget: budget))
    default:
      throw HelperError(.unsupported, "Messages has no \(method).")
    }
  }
}
