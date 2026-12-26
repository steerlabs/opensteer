import Foundation
import PasswordsCore

/// The Passwords window's state and actions.
@MainActor
public final class PasswordsWindowModel: ObservableObject {
  public enum Screen: Equatable {
    case updateRequired
    case unsupported
    case setUp
    case settingUp
    /// Nothing saved yet, so nothing an agent could use: the step that fixes that.
    case addPasswords
    case ready
    case needsReset(NeedsReset)
    /// The Mac has not been unlocked since it started.
    case unavailable
  }

  public enum Logins: Equatable {
    case loading
    case failed
    case shown([LoginSummary])
  }

  public enum Sheet: Identifiable, Equatable {
    case addCard
    case editCard(Wire.CardChoice)
    case passcode(PhoneRow)
    case add
    case edit(LoginSummary)
    case importing

    public var id: String {
      switch self {
      case .addCard: return "add-card"
      case .editCard(let card): return "card-\(card.id)"
      case .passcode(let phone): return "passcode-\(phone.id)"
      case .add: return "add"
      case .edit(let login): return "edit-\(login.id)"
      case .importing: return "import"
      }
    }
  }

  @Published public private(set) var screen: Screen = .setUp
  @Published public private(set) var agentSignIns = false
  @Published public private(set) var personFill = false
  @Published public private(set) var personSave = false
  /// Newest first.
  @Published public private(set) var activity: [RecentSignIn] = []
  @Published public private(set) var logins: Logins = .loading
  @Published public private(set) var cards: [Wire.CardChoice] = []
  /// The iPhones this Mac drives, and any other with a saved passcode.
  @Published public private(set) var phones: [PhoneRow] = []
  @Published public var search = ""
  @Published public var sheet: Sheet?
  @Published public private(set) var importFlow: ImportFlow?
  /// One sentence about the last action that did not work.
  @Published public var message: String?
  @Published public private(set) var working = false
  /// This window saved the first passwords: the person's errand here is done.
  @Published public private(set) var filled = false

  public let development: Bool
  /// Closes the window and returns to where the person came from.
  public var leave: @MainActor () -> Void = {}
  private let broker: Broker
  private let activityLog: ActivityLog
  private let runner: ImportRunner
  private var observation: UUID?
  private var generation = 0
  private var passwordRead: Task<Void, Error>?
  private var passwordRevision = 0

  public init(broker: Broker, activityLog: ActivityLog, runner: ImportRunner) {
    self.broker = broker
    self.activityLog = activityLog
    self.runner = runner
    development = broker.development
    observation = broker.observe { [weak self] event in self?.brokerChanged(event) }
    refresh()
  }

  var hasLoadedPasswords: Bool {
    if case .shown = logins { return true }
    return false
  }

  public var visibleLogins: [LoginSummary] {
    guard case .shown(let all) = logins else { return [] }
    let query = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let sorted = all.sorted {
      ($0.site, $0.username.lowercased(), $0.id) < ($1.site, $1.username.lowercased(), $1.id)
    }
    guard !query.isEmpty else { return sorted }
    return sorted.filter {
      $0.site.lowercased().contains(query) || $0.username.lowercased().contains(query)
        || ($0.label?.lowercased().contains(query) ?? false)
        || $0.origins.contains { $0.lowercased().contains(query) }
    }
  }

  // MARK: Following the broker

  private func brokerChanged(_ event: BrokerEvent) {
    if case .windowClosed = event { clearWindow() }
    refresh()
    if case .changed = event, broker.condition == .ready, hasLoadedPasswords || passwordRead != nil {
      // A failed background read leaves the last successful list visible.
      _ = reloadPasswords()
    }
  }

  private func refresh() {
    let next: Screen
    switch broker.condition {
    case .updateRequired: next = .updateRequired
    case .unsupported: next = .unsupported
    case .needsReset(let reason): next = .needsReset(reason)
    case .notSetUp: next = screen == .settingUp ? .settingUp : .setUp
    case .ready: next = broker.vaultIsEmpty ? .addPasswords : .ready
    case .unavailable: next = .unavailable
    }
    if screen == .addPasswords && next == .ready { filled = true }
    if next != screen { screen = next }
    agentSignIns = broker.agentSignInsSetting
    personFill = broker.personFillSetting
    personSave = broker.personSaveSetting
    Task { await loadActivity() }
  }

  func loadActivity() async {
    let entries = await activityLog.entries()
    let people = await broker.personActivity.entries()
    let saves = await broker.personSaves.entries()
    activity = Array(RecentSignIn.merge(entries, people, saves).prefix(20))
  }

  private func clearWindow() {
    generation += 1
    passwordRead = nil
    logins = .loading
    cards = []
    phones = []
    search = ""
    sheet = nil
    importFlow = nil
    message = nil
    filled = false
    working = false
  }

  public func windowClosed() {
    if broker.windowSession == nil { clearWindow() }
    else { broker.windowClosed() }
  }

  // MARK: Setup and state

  public func setUp() async {
    message = nil
    screen = .settingUp
    do {
      try await broker.setUp()
      refresh()
    } catch {
      screen = .setUp
      message = Copy.couldNotSave
      refresh()
    }
  }

  public func setAgentSignIns(_ on: Bool) async {
    do {
      try await broker.setAgentSignIns(on)
    } catch {
      message = Copy.couldNotSave
    }
    agentSignIns = broker.agentSignInsSetting
    personFill = broker.personFillSetting
    personSave = broker.personSaveSetting
  }

  public func setPersonFill(_ on: Bool) async {
    do { try await broker.setPersonFill(on) }
    catch { message = Copy.couldNotSave }
    personFill = broker.personFillSetting
  }

  public func setPersonSave(_ on: Bool) async {
    do { try await broker.setPersonSave(on) }
    catch { message = Copy.couldNotSave }
    personSave = broker.personSaveSetting
  }

  public func startFresh() async {
    do {
      try await broker.startFresh()
      message = nil
    } catch {
      message = Copy.couldNotSave
    }
    refresh()
  }

  public func tryAgain() async {
    await broker.reload()
  }

  // MARK: Saved passwords

  /// Called when the open window first has a ready vault, including after setup.
  public func loadPasswords() async {
    guard !Task.isCancelled, broker.condition == .ready, !hasLoadedPasswords else { return }
    let generation = self.generation
    message = nil
    logins = .loading
    do {
      try broker.windowOpened()
      try await reloadPasswords().value
    } catch {
      guard generation == self.generation else { return }
      logins = .failed
      message = Self.sentence(for: error)
    }
  }

  /// One reader per window. A change during either read invalidates the pair,
  /// including while the window is first opening.
  private func reloadPasswords() -> Task<Void, Error> {
    passwordRevision += 1
    if let passwordRead { return passwordRead }
    let generation = self.generation
    let read = Task {
      defer { if generation == self.generation { passwordRead = nil } }
      while generation == self.generation {
        let revision = passwordRevision
        let list = try await broker.listLogins()
        let choices = try await broker.listCards()
        let rows = try await broker.listPhones()
        guard generation == self.generation else { return }
        guard revision == passwordRevision else { continue }
        cards = choices
        phones = rows
        logins = .shown(list)
        return
      }
    }
    passwordRead = read
    return read
  }

  public enum FormOutcome: Equatable {
    case saved
    case stays(String?)
    case review(LoginEdit)
  }

  public func add(website: String, username: String, password: String, twoFactor: String, label: String) async
    -> FormOutcome
  {
    guard let target = Self.website(website) else { return .stays(Copy.badWebsite) }
    guard !password.isEmpty else { return .stays(Copy.noPassword) }
    let totp: TOTPParameters?
    switch Self.twoFactor(twoFactor) {
    case .invalid: return .stays(Copy.badTwoFactor)
    case .none: totp = nil
    case .key(let parameters): totp = parameters
    }
    let draft = ItemDraft(
      origins: [target.origin], loginURL: target.loginURL, username: username, password: password, totp: totp,
      label: Self.optional(label))
    do {
      try draft.validate()
    } catch {
      return .stays(Copy.tooLong)
    }
    return await perform { try await self.broker.addLogin(draft) }
  }

  public func edit(
    _ login: LoginSummary, websites: String, username: String, newPassword: String, twoFactor: String,
    removeTwoFactor: Bool, label: String
  ) async -> FormOutcome {
    var origins: [String] = []
    for line in websites.split(whereSeparator: \.isNewline) where !line.trimmingCharacters(in: .whitespaces).isEmpty {
      guard let target = Self.website(String(line)) else { return .stays(Copy.badWebsite) }
      if !origins.contains(target.origin) { origins.append(target.origin) }
    }
    guard !origins.isEmpty else { return .stays(Copy.badWebsite) }
    guard origins.count <= VaultLimits.maxOrigins else { return .stays(Copy.tooManyWebsites) }
    let keepsLoginPage = Origins.normalizeOrigin(login.loginURL).map(origins.contains) ?? false
    let loginURL = keepsLoginPage ? login.loginURL : origins[0] + "/"
    let totp: TOTPParameters??
    if removeTwoFactor {
      totp = .some(nil)
    } else {
      switch Self.twoFactor(twoFactor) {
      case .invalid: return .stays(Copy.badTwoFactor)
      case .none: totp = nil
      case .key(let parameters): totp = .some(parameters)
      }
    }
    let edit = LoginEdit(
      id: login.id, revision: login.revision, origins: origins, loginURL: loginURL, username: username,
      password: newPassword.isEmpty ? nil : newPassword, totp: totp, label: Self.optional(label))
    do {
      try edit.draftForValidation.validate()
    } catch {
      return .stays(Copy.tooLong)
    }
    if login.repoints(origins: origins, loginURL: loginURL, username: username) {
      return .review(edit)
    }
    return await saveEdit(edit)
  }

  func saveEdit(_ edit: LoginEdit) async -> FormOutcome {
    await perform { try await self.broker.updateLogin(edit) }
  }

  public func delete(_ login: LoginSummary) async {
    if case .stays(let problem) = await perform({ try await self.broker.deleteLogin(id: login.id) }) {
      message = problem
    }
  }

  /// Remove on one of the login's "Allowed for your agent in" lines.
  public func removeGrant(_ grant: Grant) async {
    if case .stays(let problem) = await perform({ try await self.broker.removeGrant(grant) }) {
      message = problem
    }
  }

  /// A late result must not replace the list or dismiss a form in a new window.
  private func perform(_ change: () async throws -> [LoginSummary]?) async -> FormOutcome {
    let generation = self.generation
    working = true
    defer { if generation == self.generation { working = false } }
    do {
      let revision = passwordRevision
      guard let list = try await change(), generation == self.generation else { return .stays(nil) }
      sheet = nil
      if revision == passwordRevision {
        passwordRevision += 1
        logins = .shown(list)
      } else {
        // The returned list may predate a change made while the write was finishing.
        await showUpdatedList()
      }
      return .saved
    } catch VaultServiceError.windowClosed {
      return .stays(nil)
    } catch {
      return .stays(Self.sentence(for: error))
    }
  }

  public func cardForEditing(id: String) async throws -> CardItem {
    try await broker.cardForEditing(id: id)
  }

  public func saveCard(_ draft: CardDraft, editing card: Wire.CardChoice?) async -> Bool {
    let generation = self.generation
    working = true
    defer { if generation == self.generation { working = false } }
    do {
      try await broker.saveCard(draft, editing: card)
      let choices = try await broker.listCards()
      guard generation == self.generation, case .shown = logins else { return false }
      passwordRevision += 1
      cards = choices
      sheet = nil
      return true
    } catch {
      guard generation == self.generation else { return false }
      if case VaultError.invalidItem = error {
        message = "Check the card details and try again."
      } else {
        message = Self.sentence(for: error)
      }
      return false
    }
  }

  public func deleteCard(id: String) async {
    let generation = self.generation
    do {
      try await broker.deleteCard(id: id)
      let choices = try await broker.listCards()
      if generation == self.generation, case .shown = logins {
        passwordRevision += 1
        cards = choices
      }
    } catch {
      if generation == self.generation { message = Self.sentence(for: error) }
    }
  }

  public func savePasscode(_ passcode: String, for phone: PhoneRow) async -> FormOutcome {
    let outcome = await changePhones { try await self.broker.savePasscode(passcode, for: phone) }
    if outcome == .saved { sheet = nil }
    return outcome
  }

  public func deletePasscode(of phone: PhoneRow) async {
    if case .stays(let problem) = await changePhones({ try await self.broker.deletePasscode(of: phone) }) {
      message = problem
    }
  }

  private func changePhones(_ change: () async throws -> Void) async -> FormOutcome {
    let generation = self.generation
    working = true
    defer { if generation == self.generation { working = false } }
    do {
      try await change()
      let rows = try await broker.listPhones()
      guard generation == self.generation, case .shown = logins else { return .stays(nil) }
      passwordRevision += 1
      phones = rows
      return .saved
    } catch VaultServiceError.windowClosed {
      return .stays(nil)
    } catch VaultError.invalidItem {
      return .stays(Copy.badPasscode)
    } catch {
      return .stays(Self.sentence(for: error))
    }
  }

  // MARK: Import

  public func startImport(from source: ImportSource? = nil) {
    let generation = self.generation
    importFlow = ImportFlow(
      broker: broker, runner: runner, from: source,
      committed: { [weak self] in
        guard self?.generation == generation else { return }
        await self?.showUpdatedList()
      },
      finished: { [weak self] in
        guard self?.generation == generation else { return }
        self?.importFlow = nil
        self?.sheet = nil
      })
    sheet = .importing
  }

  public func importPasswords(from source: ImportSource) {
    if case .shown = logins { startImport(from: source) }
  }

  public func addPassword() {
    if case .shown = logins { sheet = .add }
  }

  public func addCard() {
    if case .shown = logins { sheet = .addCard }
  }

  private func showUpdatedList() async {
    guard case .shown = logins else { return }
    let generation = self.generation
    do {
      try await reloadPasswords().value
    } catch {
      guard generation == self.generation else { return }
      logins = .failed
      message = Self.sentence(for: error)
    }
  }

  // MARK: Helpers

  static func sentence(for error: Error) -> String {
    switch error {
    case VaultError.headMoved: return Copy.changedElsewhere
    case VaultError.invalidPasskeyOrigins: return "Keep a website on each saved passkey’s site."
    case VaultError.invalidItem, VaultError.tooManyItems: return Copy.tooLong
    case is VaultError, VaultServiceError.notReady: return Copy.couldNotOpen
    default: return Copy.couldNotSave
    }
  }

  /// What the person typed as a website: a bare host becomes `https://host/`.
  static func website(_ text: String) -> (origin: String, loginURL: String)? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let url = trimmed.contains("://") ? trimmed : "https://" + trimmed
    guard let origin = Origins.normalizeOrigin(url), let loginURL = Origins.normalizeLoginURL(url) else { return nil }
    return (origin, loginURL)
  }

  enum TwoFactor {
    case none
    case key(TOTPParameters)
    case invalid
  }

  static func twoFactor(_ text: String) -> TwoFactor {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return .none }
    guard let parameters = try? TOTPParameters(parsing: trimmed) else { return .invalid }
    return .key(parameters)
  }

  private static func optional(_ text: String) -> String? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
}
