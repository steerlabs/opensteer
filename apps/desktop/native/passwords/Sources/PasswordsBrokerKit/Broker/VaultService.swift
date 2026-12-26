import Foundation
import PasswordsCore

/// What this Mac's vault is right now.
public enum VaultCondition: Equatable, Sendable {
  case notSetUp
  case ready
  /// No Secure Enclave: this Mac cannot hold a vault.
  case unsupported
  case updateRequired
  case needsReset(NeedsReset)
  /// The Mac has not been unlocked since it started, so the keys cannot be
  /// read yet. Nothing is wrong with the vault.
  case unavailable

  /// Nil while `unavailable`: the wire's states describe the vault, and this
  /// says nothing about it.
  public var wire: Wire.VaultState? {
    switch self {
    case .notSetUp: return .notSetUp
    case .ready: return .ready
    case .unsupported: return .unsupported
    case .needsReset: return .needsReset
    case .unavailable, .updateRequired: return nil
    }
  }
}

public enum NeedsReset: Equatable, Sendable {
  /// This Mac's keys are missing or are not the vault's owners: the files
  /// came from another Mac (Migration Assistant, a restored backup).
  case otherMac
  /// The keys are here but the vault failed verification or could not be read.
  case damaged
  /// Set up by an earlier version, whose keys needed the person for every
  /// use (`OwnerKeyPolicy`). It is not migrated.
  case olderVersion
}

/// Where the owner keys come from. Production: the Secure Enclave. Tests:
/// software keys, so nothing can prompt.
public protocol OwnerKeyProvider: Sendable {
  var isAvailable: Bool { get }
  func load(from store: any ProtectedStore) throws -> any OwnerKeyStore
  func create(in store: any ProtectedStore) throws -> any OwnerKeyStore
}

public struct SecureEnclaveOwnerKeys: OwnerKeyProvider {
  public init() {}
  public var isAvailable: Bool { SecureEnclaveOwnerKeyStore.isAvailable }
  public func load(from store: any ProtectedStore) throws -> any OwnerKeyStore {
    try SecureEnclaveOwnerKeyStore.load(from: store)
  }
  public func create(in store: any ProtectedStore) throws -> any OwnerKeyStore {
    try SecureEnclaveOwnerKeyStore.create(in: store)
  }
}

public enum VaultServiceError: Error, Equatable, Sendable {
  case notReady
  case alreadySetUp
  case unsupported
  /// The import ended or was never prepared.
  case noImport
  /// The window that requested the work is no longer open.
  case windowClosed
}

/// What an approval's vault work found. Nothing is written unless it is
/// `approved`.
enum Approval: Sendable {
  /// The login as it is now; with a grant, the grant was written.
  case approved(Item)
  /// The login changed, or is no longer within the site: the site's logins
  /// as they are now, without passwords.
  case changed([LoginSummary])
  /// Agent sign-ins were off.
  case off
}

/// What a sign-in request finds for its site.
public enum SiteLookup: Sendable {
  /// A grant for the request's personal Deployment and site names this
  /// login, which still has an origin within the site.
  case granted(Item)
  /// The site's logins to choose from, without passwords.
  case choose([LoginSummary])
}

/// A saved login as the window lists it and the card offers it: no
/// password, no TOTP secret. `grants` are the personal Deployments allowed to use it.
public struct LoginSummary: Equatable, Sendable, Identifiable {
  public let id: String
  public let revision: Int64
  /// The registrable domain of the first origin, e.g. `github.com`.
  public let site: String
  public let origins: [String]
  public let loginURL: String
  public let username: String
  public let label: String?
  public let updatedAt: Int64
  public let hasTOTP: Bool
  public let grants: [Grant]

  init(_ item: Item, grants: [Grant] = []) {
    id = item.id
    revision = item.revision
    origins = item.origins
    loginURL = item.loginURL
    username = item.username
    label = item.label
    updatedAt = item.updatedAt
    hasTOTP = item.totp != nil
    self.grants = grants.filter {
      $0.loginId == item.id && $0.revision == item.revision && $0.isCurrentPermission
    }
    let host = item.origins.first.map { String($0.dropFirst("https://".count)) } ?? ""
    let bare = host.split(separator: ":").first.map(String.init) ?? host
    site = Origins.registrableDomain(bare) ?? bare
  }

  /// Whether an edit to these values would sign in somewhere else, or as
  /// someone else. The form asks the person to review these changes.
  func repoints(origins: [String], loginURL: String, username: String) -> Bool {
    origins.count != self.origins.count
      || !zip(origins, self.origins).allSatisfy { $0.utf8.elementsEqual($1.utf8) }
      || !loginURL.utf8.elementsEqual(self.loginURL.utf8)
      || !username.utf8.elementsEqual(self.username.utf8)
  }
}

/// An iPhone as the window lists it: whether its passcode is saved, never the passcode.
public struct PhoneRow: Equatable, Sendable, Identifiable {
  public enum Passcode: Equatable, Sendable { case missing, saved, refused }
  public let id: String
  public let name: String
  public let passcode: Passcode
  /// The saved entry, once there is one.
  let itemID: String?

  init(_ phone: Wire.Phone, saved: PhoneItem?) {
    id = phone.id
    name = Display.name(phone.name, unnamed: "iPhone", limit: 60)
    passcode = saved.map { $0.refused ? .refused : .saved } ?? .missing
    itemID = saved?.id
  }
}

/// What an import would do, counted for the preview. No passwords.
public struct ImportPreview: Equatable, Sendable {
  public let new: Int
  public let updates: Int
  public let alreadySaved: Int
  /// Rows the file had that cannot be imported, with the reason in plain words.
  public let skipped: [SkippedRow]
  /// Web addresses left out of logins that are imported (Bitwarden's
  /// "Never" and pattern URIs), with the reason.
  public let leftOut: [SkippedRow]
  /// The rows `commitImport` will write.
  public var importCount: Int { new + updates }

  public struct SkippedRow: Equatable, Sendable {
    public let row: Int
    public let reason: String
  }
}

/// The vault, its keys and the broker's protected settings, used only on one
/// serial queue: `Vault` is not thread-safe.
public final class VaultService: @unchecked Sendable {
  private let queue = DispatchQueue(label: "com.opensteer.passwords.vault")
  private let root: URL
  private let protectedStore: any ProtectedStore
  private let keys: any OwnerKeyProvider
  private let deviceName: String
  // Confined to `queue`.
  private var vault: Vault?
  private var owner: (any OwnerKeyStore)?
  private var pendingImport:
    (id: ImportID, unlocked: UnlockedVault, plan: ImportPlan, rows: Set<Int>)?

  public init(
    root: URL, protectedStore: any ProtectedStore, keys: any OwnerKeyProvider, deviceName: String
  ) {
    self.root = root
    self.protectedStore = protectedStore
    self.keys = keys
    self.deviceName = deviceName
  }

  private func run<T: Sendable>(_ body: @escaping @Sendable () throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
      queue.async { continuation.resume(with: Result { try body() }) }
    }
  }

  // MARK: State

  /// Loads the keys and opens the vault from public data.
  public func examine() async -> VaultCondition {
    (try? await run { self.examineNow() }) ?? .needsReset(.damaged)
  }

  private func examineNow() -> VaultCondition {
    discardImportNow()
    vault = nil
    owner = nil
    guard keys.isAvailable else { return .unsupported }
    guard Vault.exists(at: root) else { return .notSetUp }
    do {
      return try open()
    } catch VaultError.unsupportedVersion {
      return .updateRequired
    } catch is NotUnlockedSinceRestart {
      return .unavailable
    } catch {
      Log.vault.error("The vault could not be opened.")
      return .needsReset(.damaged)
    }
  }

  /// Every protected read can fail with `NotUnlockedSinceRestart`, which
  /// passes through: it says nothing about the vault.
  private func open() throws -> VaultCondition {
    guard OwnerKeyPolicy.isCurrent(try protectedStore.read(.ownerKeyPolicy)) else {
      return .needsReset(.olderVersion)
    }
    let loaded: any OwnerKeyStore
    do {
      loaded = try keys.load(from: protectedStore)
    } catch let error as NotUnlockedSinceRestart {
      throw error
    } catch OwnerKeyError.keysMissing {
      return .needsReset(.otherMac)
    } catch is StorageError {
      Log.vault.error("The owner keys could not be read.")
      return .needsReset(.damaged)
    } catch {
      // A key representation this Secure Enclave cannot open was made on another Mac.
      return .needsReset(.otherMac)
    }
    let opened: Vault
    do {
      opened = try Vault.open(root: root, protectedStore: protectedStore)
      let agreement = KeyID.of(loaded.agreementPublicKey)
      guard opened.head.owners.contains(where: { $0.agreementKeyID == agreement }) else {
        return .needsReset(.otherMac)
      }
      let checked = try opened.unlock(owner: loaded)
      checked.close()
    } catch VaultError.unsupportedVersion {
      return .updateRequired
    } catch let error as NotUnlockedSinceRestart {
      throw error
    } catch {
      Log.vault.error("The vault could not be opened.")
      return .needsReset(.damaged)
    }
    vault = opened
    owner = loaded
    return .ready
  }

  /// Creates new owner keys, records their policy and creates the vault.
  /// Whatever an earlier setup or vault left in protected state is replaced:
  /// no vault depends on it, and setup is the opt-in, so the settings go too.
  public func setUp() async throws -> VaultCondition {
    return try await run {
      guard self.keys.isAvailable else { throw VaultServiceError.unsupported }
      guard !Vault.exists(at: self.root) else { throw VaultServiceError.alreadySetUp }
      try self.removeOldLists()
      for name in ProtectedName.allCases { try self.protectedStore.delete(name) }
      let owner = try self.keys.create(in: self.protectedStore)
      try self.protectedStore.write(.ownerKeyPolicy, try OwnerKeyPolicy.record())
      _ = try Vault.create(
        root: self.root, protectedStore: self.protectedStore, deviceName: self.deviceName,
        owner: owner)
      return self.examineNow()
    }
  }

  /// Removes the vault folder, grants included, and every protected value.
  public func startFresh() async throws -> VaultCondition {
    try await run {
      guard case .needsReset = self.examineNow() else { throw VaultServiceError.notReady }
      try self.removeOldLists()
      self.discardImportNow()
      self.vault = nil
      self.owner = nil
      if AtomicFile.exists(self.root) { try FileManager.default.removeItem(at: self.root) }
      for name in ProtectedName.allCases { try self.protectedStore.delete(name) }
      return self.examineNow()
    }
  }

  /// What an erase calls the vault by: its folder, whatever the vault in it is
  /// worth. One set up later is another one.
  public func name() async throws -> String {
    try await run { try self.nameNow() }
  }

  static let noVault = "none"

  private func nameNow() throws -> String {
    guard AtomicFile.exists(root) else { return Self.noVault }
    let folder = try FileManager.default.attributesOfItem(atPath: root.path)
    guard let number = folder[.systemFileNumber] as? UInt64, let made = folder[.creationDate] as? Date
    else { throw VaultServiceError.notReady }
    return "\(number)-\(Int(made.timeIntervalSince1970 * 1_000))"
  }

  /// Removes the vault of that name (saved logins, cards, grants and lists) and
  /// the protected values, when this Mac is removed from Opensteer. Another
  /// vault is left alone (nil), so this can be asked for again whatever came of
  /// it.
  public func erase(named name: String) async throws -> VaultCondition? {
    try await run {
      if AtomicFile.exists(self.root) {
        guard try self.nameNow() == name else { return nil }
        self.discardImportNow()
        self.vault = nil
        self.owner = nil
        try FileManager.default.removeItem(at: self.root)
        guard !AtomicFile.exists(self.root) else { throw VaultServiceError.notReady }
      }
      for name in ProtectedName.allCases { try self.protectedStore.delete(name) }
      try self.removeOldLists()
      return self.examineNow()
    }
  }

  /// Earlier versions kept the lists beside the vault. They move in with the
  /// vault they are from. No erase counts as done, and no
  /// other vault is set up, before those that didn't are gone.
  public func takeInLists() async {
    try? await run {
      guard AtomicFile.exists(self.root) else { return try self.removeOldLists() }
      for name in BrokerPaths.lists {
        try? FileManager.default.moveItem(
          at: self.oldList(name), to: self.root.appendingPathComponent(name))
      }
    }
  }

  private func oldList(_ name: String) -> URL {
    root.deletingLastPathComponent().appendingPathComponent(name)
  }

  private func removeOldLists() throws {
    for name in BrokerPaths.lists { try AtomicFile.remove(oldList(name)) }
  }

  // MARK: Settings

  /// "Agents can use saved passwords and cards". Missing means on (setting up
  /// was the opt-in); unreadable means off, so a damaged value never lets
  /// agents in.
  public func agentSignIns() async -> Bool {
    (try? await run { self.agentSignInsNow() }) ?? false
  }

  /// On this queue, so it reads the switch as `setAgentSignIns` left it for
  /// the work queued after it.
  private func agentSignInsNow() -> Bool {
    let stored: Data?
    do {
      stored = try protectedStore.read(.settings)
    } catch {
      return false
    }
    guard let data = stored else { return true }
    guard let value = try? CanonicalJSON.parseCanonical(data),
      let object = try? StrictObject(value, keys: ["agentSignIns", "v"], context: "settings"),
      (try? object.integer("v")) == 1
    else {
      Log.vault.error("The settings are unreadable; agent sign-ins are off.")
      return false
    }
    switch try? object.string("agentSignIns") {
    case "on": return true
    case "off": return false
    default:
      Log.vault.error("The settings are unreadable; agent sign-ins are off.")
      return false
    }
  }

  public func setAgentSignIns(_ on: Bool) async throws {
    try await run {
      try self.protectedStore.write(
        .settings,
        try CanonicalJSON.encode(
          .object(["agentSignIns": .string(on ? "on" : "off"), "v": .integer(1)])))
    }
  }

  public func personFill() async -> Bool {
    (try? await run { self.personFillNow() }) ?? false
  }

  private func personFillNow() -> Bool {
    do {
      guard let data = try protectedStore.read(.personFill) else { return true }
      let object = try StrictObject(CanonicalJSON.parseCanonical(data), keys: ["v", "personFill"], context: "person fill")
      guard try object.integer("v") == 1 else { return false }
      return try object.string("personFill") == "on"
    } catch { return false }
  }

  public func setPersonFill(_ on: Bool) async throws {
    try await run {
      try self.protectedStore.write(.personFill, CanonicalJSON.encode(
        .object(["v": .integer(1), "personFill": .string(on ? "on" : "off")])))
    }
  }

  /// "Offer to save passwords in Opensteer": missing means on, unreadable off.
  public func personSave() async -> Bool {
    (try? await run { self.personSaveNow() }) ?? false
  }

  private func personSaveNow() -> Bool {
    do {
      guard let data = try protectedStore.read(.personSave) else { return true }
      let object = try StrictObject(CanonicalJSON.parseCanonical(data), keys: ["v", "personSave"], context: "person save")
      guard try object.integer("v") == 1 else { return false }
      return try object.string("personSave") == "on"
    } catch { return false }
  }

  public func setPersonSave(_ on: Bool) async throws {
    try await run {
      try self.protectedStore.write(.personSave, CanonicalJSON.encode(
        .object(["v": .integer(1), "personSave": .string(on ? "on" : "off")])))
    }
  }

  /// Whether a login the vault would release on `login`'s site already has
  /// its username, byte for byte. Never asks anyone.
  func hasUsername(of login: CapturedLogin) async throws -> Bool {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      return try Self.hasUsername(of: login, in: unlocked)
    }
  }

  private static func hasUsername(of login: CapturedLogin, in unlocked: UnlockedVault) throws -> Bool {
    try unlocked.items(withinSite: login.site).contains { $0.username.utf8.elementsEqual(login.username.utf8) }
  }

  enum CapturedLoginOutcome: Sendable { case added, alreadySaved, off }
  /// The person tapped Save for a login they just typed in the browser.
  /// This adds exactly that login (its
  /// origin, username and password, nothing else, no grant) and can change
  /// nothing already saved. Nil when the save ended first.
  func addCapturedLogin(_ login: CapturedLogin, authority: TransactionAuthority) async throws
    -> CapturedLoginOutcome?
  {
    try await run {
      guard self.personSaveNow() else { return .off }
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      if try Self.hasUsername(of: login, in: unlocked) { return .alreadySaved }
      let draft = login.draft
      try draft.validate()
      return try authority.whileLive {
        guard login.expiresAt > Date() else { return nil }
        _ = try unlocked.commit(VaultChanges(add: [draft]))
        return .added
      } ?? nil
    }
  }

  func fillAccounts(withinSite site: String) async throws -> [LoginSummary] {
    try await run {
      guard self.personFillNow() else { return [] }
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      return Self.accountChoices(try unlocked.items(withinSite: site))
    }
  }

  enum PersonAuthorization: Sendable { case authorized(Wire.Login), changed, off }
  func authorizePerson(_ params: Wire.FillBeginParams, authority: TransactionAuthority, expiresAt: Date) async throws -> PersonAuthorization? {
    try await run {
      guard self.personFillNow() else { return .off }
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      guard let item = try? unlocked.item(id: params.loginId), item.revision == params.revision,
        item.password != nil, item.origins.contains(where: { Origins.isWithinSite($0, site: params.site) })
      else { return .changed }
      return authority.whileLive {
        guard expiresAt > Date() else { return nil }
        return .authorized(Wire.Login(id: item.id, revision: item.revision,
          account: String(Display.maskedAccount(item.username).prefix(200)), hasTOTP: item.totp != nil))
      } ?? nil
    }
  }

  // MARK: Sign-ins

  /// Whether a saved login has an origin within `site`. Never asks anyone.
  /// Whether nothing is saved yet. Never asks anyone.
  public func isEmpty() async throws -> Bool {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      return unlocked.isEmpty
    }
  }

  public func hasLogin(withinSite site: String) async throws -> Bool {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      return try unlocked.items(withinSite: site).contains { $0.password != nil }
    }
  }

  /// A request's read: the granted login, when the grant for `grant` names
  /// one that is still within the site, or else the site's logins to choose
  /// from. Never asks anyone; reads the vault as it is now (the unlock
  /// verifies it against the checkpoint under the vault lock, and this queue
  /// orders the read with every commit).
  public func lookUp(
    withinSite site: String, grant key: GrantKey, permissionVersion: Int64,
    allowRemembered: Bool = true
  ) async throws -> SiteLookup {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      let items = try unlocked.items(withinSite: site).filter { $0.password != nil }
      if allowRemembered, let grant = try unlocked.grant(for: key),
        grant.authorizes(permissionVersion: permissionVersion),
        let item = items.first(where: { $0.id == grant.loginId && $0.revision == grant.revision })
      {
        return .granted(item)
      }
      return .choose(Self.accountChoices(items))
    }
  }

  private static func accountChoices(_ items: [Item]) -> [LoginSummary] {
    let newestFirst = items.sorted {
      $0.updatedAt == $1.updatedAt ? $0.id < $1.id : $0.updatedAt > $1.updatedAt
    }
    struct Identity: Hashable {
      let username: [UInt8]
      let password: [UInt8]
    }
    var originsByIdentity: [Identity: Set<String>] = [:]
    var kept: [Item] = []
    for item in newestFirst {
      guard let password = item.password else { continue }
      let identity = Identity(
        username: Array(item.username.utf8), password: Array(password.utf8))
      let origins = Set(item.origins)
      if let seen = originsByIdentity[identity], !seen.isDisjoint(with: origins) { continue }
      originsByIdentity[identity, default: []].formUnion(origins)
      kept.append(item)
    }
    return kept.map { LoginSummary($0) }
  }

  /// The person allowed `loginId` at `revision`. Decided in one unlock, in
  /// queue order with every other vault change and with the switch's own
  /// write: agent sign-ins are on, the login is still that revision within
  /// the site, and the sign-in is still live, and only then is `grant`
  /// written (Allow). Nil when the sign-in ended first; nothing is written
  /// unless the answer is `approved`.
  func approve(
    withinSite site: String, loginId: String, revision: Int64, grant: GrantChange?,
    authority: TransactionAuthority, expiresAt: Date
  ) async throws -> Approval? {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      guard self.agentSignInsNow() else { return .off }
      let items = try unlocked.items(withinSite: site).filter { $0.password != nil }
      guard let item = items.first(where: { $0.id == loginId && $0.revision == revision }) else {
        return .changed(Self.accountChoices(items))
      }
      guard expiresAt > Date() else { return nil }
      return try authority.whileLive {
        if let grant {
          do {
            _ = try unlocked.commit(VaultChanges(grant: [grant]))
          } catch VaultError.noChanges {
            // Allowed already, as this login.
          }
        }
        return .approved(item)
      }
    }
  }

  /// Runs in queue order with login edits, revocations and the off switch.
  func release(
    _ params: Wire.ReleaseParams, login: Wire.Login, site: String, grant key: GrantKey?,
    permissionVersion: Int64, authority: TransactionAuthority, expiresAt: Date, kind: Transaction.Kind = .login
  ) async throws -> Wire.ReleaseResult {
    try await run {
      guard expiresAt > Date() else { return .refused(.ended) }
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      guard kind == .person ? self.personFillNow() : self.agentSignInsNow() else { return .refused(.passwordsOff) }
      guard kind != .card, kind != .person || (key == nil && params.destination != .app) else { return .refused(.revoked) }
      guard let item = try? unlocked.item(id: login.id), item.revision == login.revision,
        let password = item.password
      else {
        return .refused(.revoked)
      }
      if let key {
        guard let grant = try unlocked.grant(for: key), grant.loginId == login.id,
          grant.revision == login.revision, grant.authorizes(permissionVersion: permissionVersion)
        else {
          return .refused(.revoked)
        }
      }
      // A login covers its whole registrable site, as approval offered it.
      guard item.origins.contains(where: { Origins.isWithinSite($0, site: site) }) else {
        return .refused(.wrongSite)
      }
      switch params.destination {
      case .app:
        guard permissionVersion == 6 else { return .refused(.revoked) }
      case .browser(let origin):
        guard Origins.isWithinSite(origin, site: site) else { return .refused(.wrongSite) }
      }
      return try authority.whileLive {
        guard expiresAt > Date() else { return .refused(.ended) }
        switch params.field {
        case .username: return .released(item.username)
        case .password: return .released(password)
        case .totp:
          guard let totp = item.totp else { return .refused(.noTOTP) }
          return .released(try totp.code(at: Date()))
        }
      } ?? .refused(.ended)
    }
  }

  func cardChoices() async throws -> [Wire.CardChoice] {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      return try unlocked.cards().map(Wire.CardChoice.init).sorted {
        ($0.label ?? "", $0.brand, $0.lastFour, $0.id) < ($1.label ?? "", $1.brand, $1.lastFour, $1.id)
      }
    }
  }

  func releaseCard(_ params: Wire.CardReleaseParams, card: Wire.CardChoice, site: String,
                   authority: TransactionAuthority, expiresAt: Date) async throws -> JSONValue {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      guard self.agentSignInsNow() else { return Wire.cardRefused("passwords-off") }
      guard let current = try? unlocked.card(id: card.id), current.revision == card.revision else {
        return Wire.cardRefused("revoked")
      }
      guard Origins.isWithinSite(params.topOrigin, site: site), WireRules.origin(params.frameOrigin) else {
        return Wire.cardRefused("wrong-site")
      }
      return authority.whileLive {
        guard expiresAt > Date() else { return Wire.cardRefused("ended") }
        let draft = current.draft
        let value: String?
        switch params.field {
        case .number: value = draft.number
        case .expiry: value = String(format: "%02lld/%02lld", draft.expiryMonth, draft.expiryYear % 100)
        case .expiryMonth: value = String(format: "%02lld", draft.expiryMonth)
        case .expiryYear: value = String(format: "%04lld", draft.expiryYear)
        case .cvc: value = draft.cvc
        case .name: value = draft.name
        case .postalCode: value = draft.postalCode
        }
        guard let value else { return Wire.cardRefused("no-field") }
        return Wire.ReleaseResult.released(value).json
      } ?? Wire.cardRefused("ended")
    }
  }

  func readCard(id: String) async throws -> CardItem {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      return try unlocked.card(id: id)
    }
  }

  // MARK: iPhone passcodes

  /// The passcode saved for `phone`, for the desktop app to type on it. It
  /// follows the switch that lets agents use what is saved here.
  func passcode(for phone: String) async throws -> Wire.PhonePasscode {
    try await run {
      guard self.agentSignInsNow() else { return .kept(.passwordsOff) }
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      guard let saved = try unlocked.phones().first(where: { $0.draft.phone == phone }) else {
        return .kept(.notSaved)
      }
      return saved.refused ? .kept(.refused) : .released(saved.draft.passcode, saved: saved.saved)
    }
  }

  /// The iPhone refused the passcode that was `saved`; one saved since stays usable.
  func passcodeRefused(for phone: String, saved: String) async throws {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      guard let item = try unlocked.phones().first(where: { $0.draft.phone == phone && $0.saved == saved })
      else { return }
      _ = try unlocked.commit(VaultChanges(refusePhone: item.id))
    }
  }

  /// `phones`, and any other with a saved passcode, as the window lists them.
  func phoneRows(_ phones: [Wire.Phone]) async throws -> [PhoneRow] {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      let saved = try unlocked.phones()
      let driven = phones.map { phone in
        PhoneRow(phone, saved: saved.first { $0.draft.phone == phone.id })
      }
      let others = saved.filter { item in !phones.contains { $0.id == item.draft.phone } }
        .map { PhoneRow(Wire.Phone(id: $0.draft.phone, name: $0.draft.name), saved: $0) }
      return (driven + others).sorted { ($0.name, $0.id) < ($1.name, $1.id) }
    }
  }

  // MARK: The Passwords window

  /// Every login, without passwords, with its grants.
  public func summaries() async throws -> [LoginSummary] {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      return try Self.summaries(unlocked)
    }
  }

  /// One commit: `build` sees the unlocked vault and returns the changes, or
  /// nil when there is nothing to write. With `listing`, the logins after the
  /// change are read in the same unlock.
  @discardableResult
  public func change(
    listing: Bool = false,
    _ build: @escaping @Sendable (UnlockedVault) throws -> VaultChanges?
  ) async throws -> [LoginSummary]? {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      if let changes = try build(unlocked) { _ = try unlocked.commit(changes) }
      return listing ? try Self.summaries(unlocked) : nil
    }
  }

  /// Removes `grant`: its key's grant, while it still names the same login.
  /// One that an Allow put in its place since is not the one the person
  /// removed, and stays.
  @discardableResult
  public func removeGrant(_ grant: Grant, listing: Bool) async throws -> [LoginSummary]? {
    try await run {
      let unlocked = try self.unlockNow()
      defer { unlocked.close() }
      if try unlocked.grant(for: grant.key) == grant {
        _ = try unlocked.commit(VaultChanges(revoke: [grant.key]))
      }
      return listing ? try Self.summaries(unlocked) : nil
    }
  }

  private static func summaries(_ unlocked: UnlockedVault) throws -> [LoginSummary] {
    let grants = unlocked.grants.filter(\.isCurrentPermission)
    return try unlocked.items().map { LoginSummary($0, grants: grants) }
  }

  // MARK: Import

  /// Unlocks and plans import `id` against the saved logins. The unlocked
  /// vault waits, on this queue only, for `commitImport` or `discardImport`
  /// of the same ID. Only the broker's open import comes here; another still
  /// pending has ended and its discard has not run yet.
  public func prepareImport(_ result: ImportResult, id: ImportID)
    async throws
    -> ImportPreview
  {
    return try await run {
      self.discardImportNow()
      let unlocked = try self.unlockNow()
      do {
        let plan = try ImportPlan(candidates: result.candidates, existing: try unlocked.items())
        var rows = Set<Int>()
        var new = 0
        var updates = 0
        var already = 0
        var skipped = result.skipped.map {
          ImportPreview.SkippedRow(row: $0.row, reason: ImportText.reason($0.reason))
        }
        let groupSizes = Dictionary(grouping: plan.entries, by: \.group).mapValues(\.count)
        for entry in plan.entries {
          switch entry.classification {
          case .new:
            new += 1
            rows.insert(entry.candidate.sourceRow)
          case .update:
            updates += 1
            rows.insert(entry.candidate.sourceRow)
          case .duplicate:
            already += 1
          case .conflict:
            // The file disagrees with itself, or several saved logins match:
            // nothing here can say which password or two-factor key is
            // right, so none is guessed and the person is told why.
            let inFile = groupSizes[entry.group, default: 1] > 1
            skipped.append(
              ImportPreview.SkippedRow(
                row: entry.candidate.sourceRow,
                reason: inFile ? ImportText.conflictInFile : ImportText.conflictWithSaved))
          }
        }
        skipped.sort { $0.row < $1.row }
        self.pendingImport = (id, unlocked, plan, rows)
        let leftOut = result.ignoredURLs.map {
          ImportPreview.SkippedRow(row: $0.row, reason: ImportText.reason($0.reason))
        }
        return ImportPreview(
          new: new, updates: updates, alreadySaved: already, skipped: skipped, leftOut: leftOut)
      } catch {
        unlocked.close()
        throw error
      }
    }
  }

  /// Writes prepared import `id` as one commit and closes the vault.
  public func commitImport(_ id: ImportID) async throws -> Int {
    try await run {
      guard let pending = self.pendingImport, pending.id == id else {
        throw VaultServiceError.noImport
      }
      self.pendingImport = nil
      defer { pending.unlocked.close() }
      guard !pending.rows.isEmpty else { return 0 }
      let result = try pending.unlocked.commit(try pending.plan.changes(selecting: pending.rows))
      return result.added.count + result.updated.count
    }
  }

  /// Queued at once, so every vault call made after it runs after it.
  public func discardImport(_ id: ImportID) {
    queue.async {
      if self.pendingImport?.id == id { self.discardImportNow() }
    }
  }

  /// Whether a prepared import holds the vault unlocked.
  var holdsImport: Bool {
    get async { (try? await run { self.pendingImport != nil }) ?? false }
  }

  private func discardImportNow() {
    pendingImport?.unlocked.close()
    pendingImport = nil
  }

  private func unlockNow() throws -> UnlockedVault {
    guard let vault, let owner else { throw VaultServiceError.notReady }
    return try vault.unlock(owner: owner)
  }
}

/// Carries a non-Sendable value onto the vault queue, where it is used alone.
struct Unchecked<Value>: @unchecked Sendable {
  let value: Value
  init(_ value: Value) { self.value = value }
}

/// What the person reads about rows an import leaves out.
public enum ImportText {
  public static let conflictInFile =
    "the file has this login more than once, with different passwords or two-factor keys"
  public static let conflictWithSaved = "more than one saved password matches it"

  public static func reason(_ reason: ImportSkipReason) -> String {
    switch reason {
    case .notHTTPS: return "not an https website"
    case .noPassword: return "no password"
    case .noURL: return "no website"
    case .unsupportedURL: return "not a website address"
    case .invalidTOTP: return "a two-factor code Opensteer can’t read"
    case .tooLarge: return "too long"
    case .notLogin: return "not a login"
    case .columnCount: return "the row doesn’t line up with the columns"
    case .urlsSpanSites:
      return
        "its web addresses belong to different sites; import Bitwarden’s .json export to keep them"
    case .neverMatch: return "Bitwarden is set never to fill it there"
    case .regexMatch: return "Bitwarden matches it with a pattern Opensteer can’t use"
    }
  }
}
