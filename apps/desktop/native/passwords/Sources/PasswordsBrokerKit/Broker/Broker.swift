import Foundation
import PasswordsCore

public struct BrokerConfiguration: Sendable {
  /// Compiled into the executable; reported truthfully in `hello`.
  public var development: Bool
  public var brokerVersion: String

  public init(development: Bool, brokerVersion: String) {
    self.development = development
    self.brokerVersion = brokerVersion
  }
}

/// One import, from the file the person picked to its commit or its end.
/// Only the broker makes them, so a sheet can name its import but never
/// bring back one that ended.
public struct ImportID: Hashable, Sendable {
  fileprivate let serial: Int
}

public enum BrokerEvent: Sendable {
  /// The status, the vault's condition or the history changed.
  case changed
  /// Drop the window's lists, forms and import.
  case windowClosed
}

/// The broker's state machine: connections, sign-in transactions, the
/// vault's condition, settings and window lifetime.
///
/// Everything runs on the main actor. Frames arrive in order per connection.
/// Work that waits on the vault queue resumes here and
/// re-checks that its transaction is still the one it started for. Vault
/// work that writes for a sign-in also holds its transaction's authority,
/// because the queue runs it whether or not the sign-in has ended.
@MainActor
public final class Broker: IPCServerDelegate {
  /// Sign-ins being looked up or released, at once.
  public static let maxUnderWay = 4
  /// Sign-ins waiting for approval on the card, at once. Counted apart from those under way, so cards nobody
  /// answered never hold back an account the person allowed.
  public static let maxWaitingForThePerson = 4
  /// A request never waits longer than this, whatever `expiresAt` says.
  public static let maxLifetime: TimeInterval = 60 * 60
  /// Typed logins one connection may hold for the person's answer, at once.
  public static let maxHeldSaves = 8
  public static let saveLifetime: TimeInterval = 2 * 60

  private struct Connection {
    let connection: IPCConnection
    var protocolVersion: Int64?
  }

  private struct OpenImport {
    let id: ImportID
    var prepared = false
  }

  private let configuration: BrokerConfiguration
  private let vault: VaultService
  private let activity: ActivityLog
  public let personActivity: PersonActivityLog
  public let personSaves: PersonSaveLog
  public weak var windows: PasswordsWindowPresenter?

  public private(set) var condition: VaultCondition = .notSetUp
  /// The stored setting; agents can sign in only when the vault is also ready.
  public private(set) var agentSignInsSetting = false
  public private(set) var personFillSetting = false
  public private(set) var personSaveSetting = false
  /// Whether a ready vault holds nothing yet, which the window answers with its first step.
  public private(set) var vaultIsEmpty = false
  private var connections: [Int: Connection] = [:]
  private var transactions: [String: Transaction] = [:]
  private var saves: [String: HeldSave] = [:]
  /// The iPhones this Mac drives, as Opensteer named them when it last opened the window.
  private var phones: [Wire.Phone] = []
  private var lastStatus: Wire.Status?
  private var serial = 0
  private var observers: [UUID: @MainActor (BrokerEvent) -> Void] = [:]
  /// A window owns its queued work until close, lock, sleep or vault replacement.
  private(set) var windowSession: TransactionAuthority?
  /// The one import the window may show. The broker alone ends it.
  private var openImport: OpenImport?

  public init(
    configuration: BrokerConfiguration, vault: VaultService,
    activity: ActivityLog, personActivity: PersonActivityLog, personSaves: PersonSaveLog
  ) {
    self.configuration = configuration
    self.vault = vault
    self.activity = activity
    self.personActivity = personActivity
    self.personSaves = personSaves
  }

  /// Reads the vault's condition and the setting. Call before serving.
  public func load() async {
    await vault.takeInLists()
    condition = await vault.examine()
    agentSignInsSetting = await vault.agentSignIns()
    personFillSetting = await vault.personFill()
    personSaveSetting = await vault.personSave()
    await readContents()
    publish()
  }

  public var development: Bool { configuration.development }

  /// Nil while the Mac has not been unlocked since it started: the wire's
  /// states describe the vault, and nothing is known about it yet.
  public var status: Wire.Status? {
    condition.wire.map {
      Wire.Status(vault: $0, agentSignIns: condition == .ready && agentSignInsSetting,
        personFill: condition == .ready && personFillSetting,
        personSave: condition == .ready && personSaveSetting)
    }
  }

  /// Each open sign-in's deadline, by transaction ID.
  var deadlines: [String: Date] { transactions.mapValues(\.expiresAt) }
  /// Each held typed login's deadline, by transaction ID.
  var heldSaves: [String: Date] { saves.mapValues(\.expiresAt) }

  public func observe(_ handler: @escaping @MainActor (BrokerEvent) -> Void) -> UUID {
    let token = UUID()
    observers[token] = handler
    return token
  }

  public func stopObserving(_ token: UUID) {
    observers[token] = nil
  }

  // MARK: Connections

  public func connectionOpened(_ connection: IPCConnection) {
    connections[connection.id] = Connection(connection: connection)
  }

  public func connectionClosed(_ connection: IPCConnection) {
    connections[connection.id] = nil
    for transaction in transactions.values where transaction.connectionID == connection.id {
      // Usage is recorded at password release; connection loss ends authority.
      end(transaction, outcome: .cancelled, failure: nil)
    }
    dropSaves { $0.connectionID == connection.id }
  }

  public func connection(_ connection: IPCConnection, received frame: Data) {
    guard let state = connections[connection.id] else { return }
    guard let request = Wire.Request.parse(frame) else {
      Log.ipc.error(
        "Closing connection \(connection.id, privacy: .public): a frame was not a request.")
      connection.close()
      return
    }
    guard state.protocolVersion != nil else {
      greet(connection, request)
      return
    }
    let call = HeldCall(connectionID: connection.id, requestID: request.id)
    guard let method = Wire.Method(rawValue: request.method) else {
      reply(call, failure: .invalid("Opensteer Passwords has no method by that name."))
      return
    }
    answering(call) { try self.handle(method, request.params, call: call) }
  }

  private func greet(_ connection: IPCConnection, _ request: Wire.Request) {
    let call = HeldCall(connectionID: connection.id, requestID: request.id)
    guard request.method == Wire.Method.hello.rawValue else {
      reply(call, failure: .invalid("The first message on a connection must be hello."))
      connection.close()
      return
    }
    let hello: Wire.HelloParams
    do {
      hello = try Wire.HelloParams(json: request.params)
    } catch {
      reply(call, failure: .invalid("Opensteer Passwords could not read that hello."))
      connection.close()
      return
    }
    reply(
      call,
      Wire.HelloResult(
        brokerVersion: configuration.brokerVersion, development: configuration.development,
        protocolVersion: Wire.supportedProtocolVersions.contains(hello.protocolVersion)
          ? hello.protocolVersion : Wire.latestProtocolVersion
      ).json)
    // Another version learns this broker's from the answer, which is how the
    // desktop tells the person to update; nothing else is served to it.
    guard Wire.supportedProtocolVersions.contains(hello.protocolVersion) else {
      connection.close()
      return
    }
    connections[connection.id]?.protocolVersion = hello.protocolVersion
  }

  private func handle(_ method: Wire.Method, _ params: JSONValue, call: HeldCall) throws {
    guard let version = connections[call.connectionID]?.protocolVersion else { return }
    switch method {
    case .saveBegin:
      let params = try Wire.SaveBeginParams(json: params)
      whenExamined(call) { try self.saveBegin(params, call: call) }
    case .saveCommit:
      saveCommit(try Wire.TransactionParams(json: params), call: call)
    case .saveCancel:
      let cancel = try Wire.TransactionParams(json: params)
      if let held = saves[cancel.transactionId], held.connectionID == call.connectionID { drop(held) }
      reply(call, Wire.emptyResult)
    case .fillAccounts:
      let params = try Wire.FillAccountsParams(json: params)
      whenExamined(call) { self.fillAccounts(params, call: call) }
    case .fillBegin:
      let params = try Wire.FillBeginParams(json: params)
      whenExamined(call) { try self.fillBegin(params, call: call) }
    case .cardProbe:
      try Wire.empty(params)
      whenExamined(call) { self.cardProbe(call) }
    case .cardRequest:
      let request = try Wire.CardRequestParams(json: params)
      whenExamined(call) { try self.requestCard(request.request, call: call) }
    case .cardApprove:
      try approveCard(try Wire.CardApproveParams(json: params), call: call)
    case .cardRelease:
      try releaseCard(try Wire.CardReleaseParams(json: params), call: call)
    case .hello:
      throw Wire.Failure.invalid("This connection already said hello.")
    case .status:
      try Wire.empty(params)
      whenExamined(call) {
        guard let status = self.status else { throw self.unavailableFailure }
        self.reply(call, status.json(protocolVersion: version))
      }
    case .vaultCurrent:
      try Wire.empty(params)
      nameVault(call: call)
    case .vaultErase:
      // An erase names its vault; an earlier desktop's names none.
      guard params != .object([:]) else {
        throw Wire.Failure(
          .unavailable, "Update Opensteer on this Mac before it erases saved passwords.")
      }
      let asked = try Wire.VaultName(json: params)
      whenExamined(call) { self.eraseVault(named: asked.vault, call: call) }
    case .windowOpen:
      phones = try Wire.WindowOpenParams(json: params).phones
      reply(call, Wire.emptyResult)
      notify(.changed)
      windows?.openPasswordsWindow()
    case .phonePasscode:
      let params = try Wire.PhonePasscodeParams(json: params)
      whenExamined(call) { self.passcode(params, call: call) }
    case .phonePasscodeRefused:
      let params = try Wire.PhonePasscodeRefusedParams(json: params)
      whenExamined(call) { self.passcodeRefused(params, call: call) }
    case .signInProbe:
      let probe = try Wire.ProbeParams(json: params)
      whenExamined(call) { self.probe(probe, call: call) }
    case .signInRequest:
      let request = try Wire.SignInRequestParams(json: params, protocolVersion: version)
      whenExamined(call) { try self.signInRequest(request, call: call) }
    case .signInCommit:
      try commit(try Wire.TransactionParams(json: params), call: call)
    case .signInApprove:
      try approve(try Wire.ApproveParams(json: params), call: call)
    case .signInRelease:
      try release(try Wire.ReleaseParams(json: params, protocolVersion: version), call: call)
    case .signInCancel:
      let cancel = try Wire.TransactionParams(json: params)
      // Cancelling what already ended (an expiry) is done already.
      if let transaction = transactions[cancel.transactionId],
        transaction.connectionID == call.connectionID
      {
        end(transaction, outcome: .cancelled, failure: Self.ended)
      }
      reply(call, Wire.emptyResult)
    }
  }

  /// Runs `body` now, or after examining the vault again while the Mac had
  /// not been unlocked since it started: it may have been since.
  private func whenExamined(_ call: HeldCall, _ body: @escaping @MainActor () throws -> Void) {
    guard condition == .unavailable else { return answering(call, body) }
    Task {
      await reload()
      answering(call, body)
    }
  }

  private func answering(_ call: HeldCall, _ body: () throws -> Void) {
    do {
      try body()
    } catch let failure as Wire.Failure {
      reply(call, failure: failure)
    } catch {
      reply(call, failure: Wire.Failure(.internal, "Opensteer Passwords could not do that."))
    }
  }

  // MARK: iPhone passcodes

  private func passcode(_ params: Wire.PhonePasscodeParams, call: HeldCall) {
    switch condition {
    case .ready: break
    case .notSetUp, .unsupported: return reply(call, Wire.PhonePasscode.kept(.notSaved).json)
    case .unavailable, .updateRequired, .needsReset:
      return reply(call, Wire.PhonePasscode.kept(.unavailable).json)
    }
    Task {
      let found = try? await vaultWork { try await self.vault.passcode(for: params.phone) }
      reply(call, (found ?? .kept(.unavailable)).json)
    }
  }

  private func passcodeRefused(_ params: Wire.PhonePasscodeRefusedParams, call: HeldCall) {
    Task {
      do {
        try await vaultWork { try await self.vault.passcodeRefused(for: params.phone, saved: params.saved) }
        reply(call, Wire.emptyResult)
        notify(.changed)
      } catch {
        reply(call, failure: Wire.Failure(.internal, "Opensteer Passwords could not do that."))
      }
    }
  }

  // MARK: Person filling

  private var fillRefusal: Wire.FillUnavailableReason? {
    guard condition == .ready else { return .notSetUp }
    return personFillSetting ? nil : .off
  }

  private func fillAccounts(_ params: Wire.FillAccountsParams, call: HeldCall) {
    guard condition == .ready else { return reply(call, Wire.fillAccounts(.notSetUp)) }
    guard personFillSetting else { return reply(call, Wire.fillAccounts(.off)) }
    guard let host = URL(string: params.origin)?.host,
      let domain = Origins.registrableDomain(host) else { return reply(call, Wire.fillAccounts(.on)) }
    let site = "https://" + domain
    Task {
      do {
        let logins = try await vault.fillAccounts(withinSite: site)
        guard connections[call.connectionID] != nil else { return }
        guard condition == .ready else { return reply(call, Wire.fillAccounts(.notSetUp)) }
        guard personFillSetting else { return reply(call, Wire.fillAccounts(.off)) }
        let ranked = logins.sorted {
          let a = $0.origins.contains { URL(string: $0)?.host == host }
          let b = $1.origins.contains { URL(string: $0)?.host == host }
          if a != b { return a }
          if $0.username.lowercased() != $1.username.lowercased() { return $0.username.lowercased() < $1.username.lowercased() }
          if $0.updatedAt != $1.updatedAt { return $0.updatedAt > $1.updatedAt }
          return $0.id < $1.id
        }
        let accounts = ranked.prefix(Wire.maxAccounts).map {
          Wire.FillAccount(id: $0.id, revision: $0.revision, username: $0.username,
            label: Self.accountLabel($0, siteHost: domain), hasCode: $0.hasTOTP)
        }
        let result = Wire.fillAccounts(.on, accounts)
        guard Wire.result(id: call.requestID, result).count <= Frame.maxBytes else {
          return reply(call, failure: .invalid("The saved account list is too large to display."))
        }
        reply(call, result)
      } catch {
        reply(call, Wire.fillAccounts(.notSetUp))
        await reload()
      }
    }
  }

  private func fillBegin(_ params: Wire.FillBeginParams, call: HeldCall) throws {
    guard connections[call.connectionID] != nil else { return }
    guard transactions[params.transactionId] == nil else { throw Wire.Failure.invalid(Copy.signInMovedOn) }
    if let reason = fillRefusal { return reply(call, Wire.FillDecision.unavailable(reason).json) }
    guard transactions.values.filter({ !$0.waitsForThePerson && $0.pending != nil }).count < Self.maxUnderWay else {
      return reply(call, Wire.FillDecision.unavailable(.busy).json)
    }
    let transaction = Transaction(person: params, connectionID: call.connectionID,
      expiresAt: Date().addingTimeInterval(5 * 60))
    transactions[transaction.id] = transaction
    scheduleExpiry(transaction)
    hold(transaction, .fillBegin, call) { serial in
      @MainActor func finish(_ decision: Wire.FillDecision) {
        transaction.pending = nil
        self.reply(call, decision.json)
        self.end(transaction, outcome: nil, failure: nil)
      }
      do {
        guard self.isCurrent(transaction, serial) else { return }
        if let reason = self.fillRefusal { return finish(.unavailable(reason)) }
        let found = try await self.vault.authorizePerson(params, authority: transaction.authority, expiresAt: transaction.expiresAt)
        guard self.isCurrent(transaction, serial) else { return }
        if let reason = self.fillRefusal { return finish(.unavailable(reason)) }
        guard case .authorized(let login) = found else {
          return finish(self.personDecision(found))
        }
        guard transaction.expiresAt > Date() else { return finish(.cancelled) }
        transaction.pending = nil
        transaction.stage = .authorized(login: login, remembered: false)
        transaction.account = login.account
        self.reply(call, Wire.FillDecision.authorized(transaction.expiresAt).json)
      } catch {
        guard self.isCurrent(transaction, serial) else { return }
        if let reason = self.fillRefusal { return finish(.unavailable(reason)) }
        finish(.unavailable(.notSetUp))
        await self.reload()
      }
    }
  }

  private func personDecision(_ found: VaultService.PersonAuthorization?) -> Wire.FillDecision {
    switch found {
    case .off: return .unavailable(.off)
    case .changed: return .changed
    case .authorized, nil: return .cancelled
    }
  }

  private static func accountLabel(_ login: LoginSummary, siteHost: String) -> String? {
    let label = login.label?.trimmingCharacters(in: .whitespacesAndNewlines)
    let repeated = label.map { text in
      let lower = text.lowercased()
      return lower == siteHost || login.origins.contains {
        lower == $0.lowercased() || lower == URL(string: $0)?.host?.lowercased()
      }
    } ?? false
    return repeated || label?.isEmpty == true ? nil : label
  }

  // MARK: Saving for people

  /// Why a typed login cannot be offered now. Checked again after every wait.
  private var saveRefusal: Wire.SaveSkipReason? {
    switch condition {
    case .ready: return personSaveSetting ? nil : .off
    case .notSetUp, .unsupported: return .notSetUp
    case .unavailable, .updateRequired, .needsReset: return .unavailable
    }
  }

  private var commitRefusal: Wire.SaveRefusal? {
    saveRefusal.map { $0 == .off ? .off : .unavailable }
  }

  /// Holds the typed login only when nothing saved for its site has the
  /// username. Never asks anyone and writes nothing.
  private func saveBegin(_ params: Wire.SaveBeginParams, call: HeldCall) throws {
    guard connections[call.connectionID] != nil else { return }
    guard saves[params.transactionId] == nil, transactions[params.transactionId] == nil else {
      throw Wire.Failure.invalid(Copy.signInMovedOn)
    }
    func skip(_ reason: Wire.SaveSkipReason) { reply(call, Wire.SaveDecision.skip(reason).json) }
    if let reason = saveRefusal { return skip(reason) }
    guard let login = CapturedLogin(params, expiresAt: Date().addingTimeInterval(Self.saveLifetime)) else {
      return skip(.unsaveable)
    }
    guard saves.values.filter({ $0.connectionID == call.connectionID }).count < Self.maxHeldSaves else {
      return skip(.unavailable)
    }
    let held = HeldSave(id: params.transactionId, connectionID: call.connectionID, login: login)
    saves[held.id] = held
    scheduleExpiry(held)
    Task {
      let found: Bool
      do {
        found = try await vault.hasUsername(of: login)
      } catch {
        drop(held)
        skip(.unavailable)
        await reload()
        return
      }
      guard saves[held.id] === held else { return skip(saveRefusal ?? .unavailable) }
      if let reason = saveRefusal {
        drop(held)
        return skip(reason)
      }
      guard !found else {
        drop(held)
        return skip(.saved)
      }
      guard held.expiresAt > Date() else {
        drop(held)
        return skip(.unavailable)
      }
      held.stage = .offered
      reply(call, Wire.SaveDecision.offer(held.expiresAt).json)
    }
  }

  /// Consumes the held login: adds it once, or nothing.
  private func saveCommit(_ params: Wire.TransactionParams, call: HeldCall) {
    func answer(_ result: Wire.SaveCommitResult) { reply(call, result.json) }
    guard let held = saves[params.transactionId], held.connectionID == call.connectionID,
      held.stage == .offered, let login = held.login
    else { return answer(.refused(.ended)) }
    guard held.expiresAt > Date() else {
      drop(held)
      return answer(.refused(.ended))
    }
    if let refusal = commitRefusal {
      drop(held)
      return answer(.refused(refusal))
    }
    held.stage = .committing
    held.login = nil
    Task {
      let outcome: VaultService.CapturedLoginOutcome?
      do {
        outcome = try await vault.addCapturedLogin(login, authority: held.authority)
      } catch {
        drop(held)
        Log.broker.error("A typed login could not be saved.")
        answer(.refused(.unavailable))
        if let error = error as? VaultError, Self.meansReload(error) { await reload() }
        return
      }
      drop(held)
      switch outcome {
      case .added?:
        personSaves.append(PersonSaveEntry(at: Date(), site: login.siteHost,
          account: String(Display.maskedAccount(login.username).prefix(200))))
        answer(.saved)
        await contentsChanged()
        notify(.changed)
      case .alreadySaved?: answer(.refused(.saved))
      case .off?: answer(.refused(.off))
      case nil: answer(.refused(commitRefusal ?? .ended))
      }
    }
  }

  private func scheduleExpiry(_ held: HeldSave) {
    let work = DispatchWorkItem { [weak self, weak held] in
      MainActor.assumeIsolated {
        guard let self, let held else { return }
        self.drop(held)
      }
    }
    held.expiry = work
    DispatchQueue.main.asyncAfter(
      wallDeadline: .now() + max(0, held.expiresAt.timeIntervalSinceNow), execute: work)
  }

  /// Lets the typed login go; vault work it queued writes nothing from now on.
  private func drop(_ held: HeldSave) {
    held.authority.revoke()
    held.expiry?.cancel()
    held.expiry = nil
    held.login = nil
    if saves[held.id] === held { saves[held.id] = nil }
  }

  private func dropSaves(where shouldDrop: (HeldSave) -> Bool = { _ in true }) {
    for held in Array(saves.values) where shouldDrop(held) { drop(held) }
  }

  // MARK: Probe and request

  private func probe(_ params: Wire.ProbeParams, call: HeldCall) {
    switch condition {
    case .unavailable, .updateRequired: return reply(call, Wire.Availability.unavailable.json)
    case .notSetUp, .needsReset, .unsupported: return reply(call, Wire.Availability.notSetUp.json)
    case .ready: break
    }
    guard agentSignInsSetting else { return reply(call, Wire.Availability.off.json) }
    Task {
      do {
        let found = try await vault.hasLogin(withinSite: params.site)
        reply(call, (found ? Wire.Availability.hasLogin : .noLogin).json)
      } catch {
        Log.broker.error("The vault could not be read for a sign-in.")
        reply(call, Wire.Availability.unavailable.json)
        await reload()
      }
    }
  }

  private func signInRequest(_ params: Wire.SignInRequestParams, call: HeldCall) throws {
    guard transactions[params.transactionId] == nil else {
      throw Wire.Failure.invalid("That sign-in was already requested.")
    }
    if let refusal = releaseRefusal { return answer(call, refusal) }
    let now = Date()
    guard params.expiresAt > now else {
      throw Wire.Failure.invalid("That sign-in already expired.")
    }
    let key = params.transactionKey
    guard !transactions.values.contains(where: { $0.key == ["login"] + key }),
      transactions.values.filter({ !$0.waitsForThePerson && $0.pending != nil }).count
        < Self.maxUnderWay
    else { return reply(call, Wire.Decision.unavailable(.busy).json) }
    let transaction = Transaction(
      request: params, connectionID: call.connectionID,
      expiresAt: min(params.expiresAt, now.addingTimeInterval(Self.maxLifetime)))
    transactions[transaction.id] = transaction
    scheduleExpiry(transaction)
    hold(transaction, .lookup, call) { serial in
      await self.lookUp(transaction, serial: serial, call: call)
    }
  }

  /// Authorizes the granted login, or offers the site's accounts. No one is
  /// asked either way.
  private func lookUp(_ transaction: Transaction, serial: Int, call: HeldCall) async {
    guard let request = transaction.request else { return }
    let found: SiteLookup
    do {
      found = try await vault.lookUp(
        withinSite: request.site, grant: request.grantKey,
        permissionVersion: transaction.permissionVersion, allowRemembered: !request.alwaysAsk)
    } catch {
      guard isCurrent(transaction, serial) else { return }
      return vaultFailed(transaction, error)
    }
    guard isCurrent(transaction, serial) else { return }
    transaction.pending = nil
    switch found {
    case .granted(let item):
      // The switch or the vault may have changed during the read.
      if let refusal = releaseRefusal { return refuse(transaction, refusal, call) }
      authorize(item, for: transaction, call: call, remembered: true, automatic: true)
    case .choose(let logins):
      guard transactions.values.filter(\.waitsForThePerson).count < Self.maxWaitingForThePerson
      else {
        // Refused like a request that was never admitted: nobody saw it.
        reply(call, Wire.Decision.unavailable(.busy).json)
        return end(transaction, outcome: nil, failure: nil)
      }
      offerAccounts(logins, transaction: transaction, call: call)
    }
  }

  private static func accounts(_ logins: [LoginSummary], request: Wire.SignInRequestParams) -> [Wire
    .Account]
  {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return logins.compactMap { login -> (Wire.Account, Int64)? in
      let onPage = false
      guard
        let origin = login.origins.first(where: { Origins.isWithinSite($0, site: request.site) }),
        let host = URL(string: origin)?.host
      else { return nil }
      return (
        Wire.Account(
          host: host, onPage: onPage,
          updatedAt: formatter.string(
            from: Date(timeIntervalSince1970: Double(login.updatedAt) / 1000)),
          id: login.id, revision: login.revision, username: login.username,
          label: Self.accountLabel(login, siteHost: request.siteHost)), login.updatedAt
      )
    }.sorted {
      let left = $0.0
      let right = $1.0
      if left.onPage != right.onPage { return left.onPage }
      if left.host != right.host { return left.host < right.host }
      let a = left.username.lowercased()
      let b = right.username.lowercased()
      if a != b { return a < b }
      if $0.1 != $1.1 { return $0.1 > $1.1 }
      return left.id < right.id
    }.prefix(Wire.maxAccounts).map { $0.0 }
  }

  private func offerAccounts(
    _ logins: [LoginSummary], transaction: Transaction, call: HeldCall, changedID: String? = nil
  ) {
    guard let request = transaction.request else { return }
    let accounts = Self.accounts(logins, request: request)
    let message = changedID.map { id in
      accounts.contains { $0.id == id } ? Copy.accountChanged : Copy.accountGone
    }
    let decision = Wire.Decision.approve(accounts, message: message).json
    guard Wire.result(id: call.requestID, decision).count <= Frame.maxBytes else {
      reply(call, failure: .invalid("The saved account list is too large to display."))
      return end(transaction, outcome: nil, failure: nil)
    }
    transaction.stage = .choosing(accounts)
    reply(call, decision)
  }

  // MARK: The person's answers on the card

  /// Prepare the exact offered revision without writing a grant or enabling release.
  /// The authenticated Host owns consent; only its later commit enables use.
  private func approve(_ params: Wire.ApproveParams, call: HeldCall) throws {
    let transaction = try owned(params.transactionId, by: call.connectionID)
    guard case .choosing(let accounts) = transaction.stage, transaction.pending == nil else {
      throw Wire.Failure.invalid(Copy.signInMovedOn)
    }
    guard let account = accounts.first(where: { $0.id == params.loginId }) else {
      throw Wire.Failure.invalid(Copy.notOffered)
    }
    if let refusal = releaseRefusal { return refuse(transaction, refusal, call) }
    // The card is behind what is offered: it is told, and nobody is asked.
    guard account.revision == params.revision else {
      return reply(call, Wire.Decision.approve(accounts, message: Copy.accountChanged).json)
    }
    guard params.permissionVersion == transaction.permissionVersion else {
      throw Wire.Failure.invalid("The sign-in consent changed. Read the request again.")
    }
    hold(transaction, .approve, call) { serial in
      await self.approve(
        transaction, serial: serial, account: account,
        remember: params.remember && transaction.request?.alwaysAsk != true, call: call)
    }
  }

  private func approve(
    _ transaction: Transaction, serial: Int, account: Wire.Account, remember: Bool, call: HeldCall
  ) async {
    guard isCurrent(transaction, serial) else { return }
    if let refusal = releaseRefusal { return refuse(transaction, refusal, call) }
    guard let request = transaction.request else { return }
    let approval: Approval?
    do {
      approval = try await vault.approve(
        withinSite: request.site, loginId: account.id, revision: account.revision, grant: nil,
        authority: transaction.authority, expiresAt: transaction.expiresAt)
    } catch {
      guard isCurrent(transaction, serial) else { return }
      if let refusal = releaseRefusal { return refuse(transaction, refusal, call) }
      return vaultFailed(transaction, error)
    }
    guard isCurrent(transaction, serial), let approval else { return }
    // The switch or the vault may have changed since the vault work ran.
    if let refusal = releaseRefusal { return refuse(transaction, refusal, call) }
    switch approval {
    case .approved(let item):
      transaction.pending = nil
      let login = Wire.Login(
        id: item.id, revision: item.revision,
        account: String(Display.maskedAccount(item.username).prefix(200)), hasTOTP: item.totp != nil
      )
      transaction.stage = .prepared(login: login, remember: remember)
      reply(call, Wire.Decision.authorized(login).json)
    case .changed(let logins):
      transaction.pending = nil
      offerAccounts(logins, transaction: transaction, call: call, changedID: account.id)
    case .off:
      refuse(transaction, .reason(.passwordsOff), call)
    }
  }

  /// The Host sends this only after the Request's durable settlement committed.
  /// Until then no grant exists and release refuses the prepared transaction.
  private func commit(_ params: Wire.TransactionParams, call: HeldCall) throws {
    let transaction = try owned(params.transactionId, by: call.connectionID)
    guard !transaction.isPerson else { throw Wire.Failure.invalid(Copy.signInMovedOn) }
    if transaction.isCard { return try commitCard(transaction, call: call) }
    if case .authorized = transaction.stage {
      return reply(call, .object(["committed": .bool(true)]))
    }
    guard case .prepared(let login, let remember) = transaction.stage, transaction.pending == nil
    else {
      throw Wire.Failure.invalid(Copy.signInMovedOn)
    }
    guard let request = transaction.request else { return }
    let names = Self.grantNames(request)
    let grant =
      remember
      ? GrantChange(
        key: request.grantKey, login: .saved(id: login.id),
        deploymentName: names,
        permissionVersion: transaction.permissionVersion) : nil
    hold(transaction, .approve, call) { serial in
      do {
        let approval = try await self.vault.approve(
          withinSite: request.site,
          loginId: login.id, revision: login.revision, grant: grant,
          authority: transaction.authority, expiresAt: transaction.expiresAt)
        guard self.isCurrent(transaction, serial) else { return }
        transaction.pending = nil
        guard case .approved = approval else {
          self.reply(call, .object(["committed": .bool(false)]))
          return self.end(transaction, outcome: nil, failure: nil)
        }
        transaction.stage = .authorized(login: login, remembered: remember)
        transaction.account = login.account
        self.reply(call, .object(["committed": .bool(true)]))
      } catch {
        guard self.isCurrent(transaction, serial) else { return }
        transaction.pending = nil
        self.reply(call, .object(["committed": .bool(false)]))
        self.end(transaction, outcome: nil, failure: nil)
      }
    }
  }

  private static func grantNames(_ request: Wire.SignInRequestParams) -> String {
    Display.name(request.deploymentName, unnamed: Copy.unnamedDeployment)
  }

  /// Pins every authorization, including Only this time, without a field value.
  private func authorize(
    _ item: Item, for transaction: Transaction, call: HeldCall, remembered: Bool, automatic: Bool
  ) {
    guard transaction.expiresAt > Date() else {
      reply(call, failure: Wire.Failure(.unavailable, "This sign-in expired."))
      return end(transaction, outcome: .expired, failure: nil)
    }
    guard item.origins.contains(where: { Origins.isWithinSite($0, site: transaction.site) })
    else {
      return reply(call, failure: .invalid(Copy.accountChanged))
    }
    let login = Wire.Login(
      id: item.id, revision: item.revision,
      account: String(Display.maskedAccount(item.username).prefix(200)), hasTOTP: item.totp != nil)
    transaction.stage = .authorized(login: login, remembered: remembered)
    transaction.account = login.account
    transaction.automatic = automatic
    reply(call, Wire.Decision.authorized(login).json)
  }

  /// Read and validate afresh for each field; no secret survives in the transaction.
  private func release(_ params: Wire.ReleaseParams, call: HeldCall) throws {
    guard let transaction = transactions[params.transactionId],
      transaction.connectionID == call.connectionID,
      transaction.expiresAt > Date(),
      case .authorized(let login, let remembered) = transaction.stage
    else {
      return reply(call, Wire.ReleaseResult.refused(.ended).json)
    }
    guard transaction.pending == nil else { throw Wire.Failure.invalid(Copy.signInMovedOn) }
    guard condition == .ready else { return reply(call, Wire.ReleaseResult.refused(.revoked).json) }
    guard transaction.isPerson ? personFillSetting : agentSignInsSetting else {
      return reply(call, Wire.ReleaseResult.refused(.passwordsOff).json)
    }
    guard params.destination != .app || (!transaction.isPerson && transaction.permissionVersion == 6) else {
      return reply(call, Wire.ReleaseResult.refused(.revoked).json)
    }
    let authority = transaction.authority
    let expiresAt = transaction.expiresAt
    hold(transaction, .release, call) { serial in
      let result: Wire.ReleaseResult
      do {
        result = try await self.vault.release(
          params, login: login, site: transaction.site,
          grant: remembered ? transaction.request?.grantKey : nil,
          permissionVersion: transaction.permissionVersion,
          authority: authority, expiresAt: expiresAt, kind: transaction.kind)
      } catch {
        guard self.isCurrent(transaction, serial) else { return }
        transaction.pending = nil
        self.reply(call, Wire.ReleaseResult.refused(.revoked).json)
        await self.reload()
        return
      }
      guard self.isCurrent(transaction, serial) else { return }
      transaction.pending = nil
      guard transaction.expiresAt > Date() else {
        self.reply(call, Wire.ReleaseResult.refused(.ended).json)
        return self.end(transaction, outcome: .expired, failure: nil)
      }
      guard self.condition == .ready else {
        return self.reply(call, Wire.ReleaseResult.refused(.revoked).json)
      }
      guard transaction.isPerson ? self.personFillSetting : self.agentSignInsSetting else {
        return self.reply(call, Wire.ReleaseResult.refused(.passwordsOff).json)
      }
      if case .released = result, !transaction.used,
        params.field == .password || (transaction.isPerson && params.field == .totp) {
        transaction.used = true
        if let person = transaction.person {
          self.personActivity.append(PersonActivityEntry(at: Date(), site: person.siteHost,
            account: login.account, kind: params.field == .totp ? .code : .password,
            presence: person.presence))
          self.notify(.changed)
        } else { self.record(transaction, outcome: .used) }
      }
      self.reply(call, result.json)
    }
  }

  private func cardProbe(_ call: HeldCall) {
    func answer(_ value: String) { reply(call, .object(["cards": .string(value)])) }
    guard condition == .ready else {
      return answer(condition == .unavailable || condition == .updateRequired ? "unavailable" : "not-set-up")
    }
    guard agentSignInsSetting else { return answer("off") }
    Task {
      do {
        let cards = try await vault.cardChoices()
        guard connections[call.connectionID] != nil else { return }
        guard condition == .ready else { return answer("unavailable") }
        guard agentSignInsSetting else { return answer("off") }
        answer(cards.isEmpty ? "no-card" : "has-card")
      } catch { answer("unavailable") }
    }
  }

  private func requestCard(_ request: Wire.SignInRequestParams, call: HeldCall) throws {
    guard connections[call.connectionID]?.protocolVersion == 10 else { return }
    guard transactions[request.transactionId] == nil else { throw Wire.Failure.invalid(Copy.signInMovedOn) }
    if let refusal = releaseRefusal { return answer(call, refusal) }
    let now = Date()
    guard request.expiresAt > now else { throw Wire.Failure.invalid(Copy.signInEnded) }
    guard !transactions.values.contains(where: { $0.isCard && $0.request?.transactionKey == request.transactionKey }),
      transactions.values.filter({ !$0.waitsForThePerson && $0.pending != nil }).count < Self.maxUnderWay,
      transactions.values.filter(\.waitsForThePerson).count < Self.maxWaitingForThePerson
    else { return reply(call, Wire.Decision.unavailable(.busy).json) }
    let transaction = Transaction(request: request, connectionID: call.connectionID,
      expiresAt: min(request.expiresAt, now.addingTimeInterval(30 * 60)), kind: .card)
    transactions[transaction.id] = transaction
    scheduleExpiry(transaction)
    hold(transaction, .lookup, call) { serial in
      do {
        let cards = try await self.vault.cardChoices()
        guard self.isCurrent(transaction, serial) else { return }
        transaction.pending = nil
        if let refusal = self.releaseRefusal { return self.refuse(transaction, refusal, call) }
        guard transaction.expiresAt > Date() else {
          self.reply(call, failure: Wire.Failure(.unavailable, "This sign-in expired."))
          return self.expire(transaction)
        }
        guard self.transactions.values.filter(\.waitsForThePerson).count < Self.maxWaitingForThePerson else {
          self.reply(call, Wire.Decision.unavailable(.busy).json)
          return self.end(transaction, outcome: nil, failure: nil)
        }
        transaction.stage = .choosingCards(cards)
        self.reply(call, Wire.cardChoices(cards))
      } catch {
        guard self.isCurrent(transaction, serial) else { return }
        self.vaultFailed(transaction, error)
      }
    }
  }

  private func approveCard(_ params: Wire.CardApproveParams, call: HeldCall) throws {
    let transaction = try owned(params.transactionId, by: call.connectionID)
    guard transaction.isCard, case .choosingCards(let cards) = transaction.stage,
      transaction.pending == nil, cards.contains(where: { $0.id == params.cardId }) else {
      throw Wire.Failure.invalid(Copy.notOffered)
    }
    prepareCard(transaction, id: params.cardId, revision: params.revision, commit: false, call: call)
  }

  private func commitCard(_ transaction: Transaction, call: HeldCall) throws {
    guard transaction.expiresAt > Date() else {
      reply(call, .object(["committed": .bool(false)]))
      return expire(transaction)
    }
    if case .authorizedCard = transaction.stage {
      return reply(call, .object(["committed": .bool(true)]))
    }
    guard case .preparedCard(let card) = transaction.stage, transaction.pending == nil else {
      throw Wire.Failure.invalid(Copy.signInMovedOn)
    }
    prepareCard(transaction, id: card.id, revision: card.revision, commit: true, call: call)
  }

  private func prepareCard(_ transaction: Transaction, id: String, revision: Int64, commit: Bool, call: HeldCall) {
    if let refusal = releaseRefusal { return refuse(transaction, refusal, call) }
    hold(transaction, .approve, call) { serial in
      do {
        let cards = try await self.vault.cardChoices()
        guard self.isCurrent(transaction, serial) else { return }
        transaction.pending = nil
        if let refusal = self.releaseRefusal { return self.refuse(transaction, refusal, call) }
        guard transaction.expiresAt > Date() else {
          self.reply(call, failure: Wire.Failure(.unavailable, "This sign-in expired."))
          return self.expire(transaction)
        }
        guard let card = cards.first(where: { $0.id == id && $0.revision == revision }) else {
          transaction.stage = .choosingCards(cards)
          return self.reply(call, commit ? .object(["committed": .bool(false)]) : Wire.cardChoices(cards, message: Copy.accountChanged))
        }
        transaction.stage = commit ? .authorizedCard(card) : .preparedCard(card)
        self.reply(call, commit ? .object(["committed": .bool(true)]) :
          .object(["decision": .string("authorized"), "card": card.descriptor]))
      } catch {
        guard self.isCurrent(transaction, serial) else { return }
        self.vaultFailed(transaction, error)
      }
    }
  }

  private func releaseCard(_ params: Wire.CardReleaseParams, call: HeldCall) throws {
    guard let transaction = transactions[params.transactionId], transaction.connectionID == call.connectionID,
      transaction.isCard, transaction.expiresAt > Date(), case .authorizedCard(let card) = transaction.stage else {
      return reply(call, Wire.cardRefused("ended"))
    }
    guard transaction.pending == nil else { throw Wire.Failure.invalid(Copy.signInMovedOn) }
    guard condition == .ready else { return reply(call, Wire.cardRefused("revoked")) }
    guard agentSignInsSetting else { return reply(call, Wire.cardRefused("passwords-off")) }
    hold(transaction, .release, call) { serial in
      do {
        let result = try await self.vault.releaseCard(params, card: card, site: transaction.site,
          authority: transaction.authority, expiresAt: transaction.expiresAt)
        guard self.isCurrent(transaction, serial) else { return }
        transaction.pending = nil
        guard transaction.expiresAt > Date() else {
          self.reply(call, Wire.cardRefused("ended"))
          return self.expire(transaction)
        }
        guard self.condition == .ready else { return self.reply(call, Wire.cardRefused("revoked")) }
        guard self.agentSignInsSetting else { return self.reply(call, Wire.cardRefused("passwords-off")) }
        if case .object(let fields) = result, fields["released"] == .bool(true), !transaction.used {
          transaction.used = true
          self.record(transaction, outcome: .used)
        }
        self.reply(call, result)
      } catch {
        guard self.isCurrent(transaction, serial) else { return }
        transaction.pending = nil
        self.reply(call, Wire.cardRefused("revoked"))
      }
    }
  }

  private func owned(_ transactionId: String, by connectionID: Int) throws -> Transaction {
    // Another connection's transaction does not exist from here.
    guard let transaction = transactions[transactionId], transaction.connectionID == connectionID
    else {
      throw Wire.Failure.invalid(Copy.signInEnded)
    }
    return transaction
  }

  /// Holds `call` on `transaction` while `work` waits. Ending the
  /// transaction cancels the work, revokes queued vault access and answers the call.
  private func hold(
    _ transaction: Transaction, _ kind: Transaction.Pending.Kind, _ call: HeldCall,
    _ work: @escaping @MainActor (Int) async -> Void
  ) {
    let serial = nextSerial()
    transaction.pending = Transaction.Pending(serial: serial, kind: kind, call: call)
    transaction.pending?.task = Task { await work(serial) }
  }

  private func isCurrent(_ transaction: Transaction, _ serial: Int) -> Bool {
    transactions[transaction.id] === transaction && transaction.pending?.serial == serial
  }

  private enum Refusal {
    /// The vault is not ready, or the person turned agent sign-ins off.
    case reason(Wire.UnavailableReason)
    /// The Mac has not been unlocked since it started: nothing is known
    /// about the vault, so it is the unlock sentence, as `status` says.
    case notUnlocked
  }

  /// Why nothing may be released right now. Checked again after every wait.
  private var releaseRefusal: Refusal? {
    switch condition {
    case .ready: return agentSignInsSetting ? nil : .reason(.passwordsOff)
    case .unavailable, .updateRequired: return .notUnlocked
    case .notSetUp, .needsReset, .unsupported: return .reason(.notSetUp)
    }
  }

  private func answer(_ call: HeldCall, _ refusal: Refusal) {
    switch refusal {
    case .reason(let reason): reply(call, Wire.Decision.unavailable(reason).json)
    case .notUnlocked: reply(call, failure: unavailableFailure)
    }
  }

  /// Answers the refusal and ends the sign-in, which leaves the desktop
  /// nothing to finish, as when a request is refused.
  private func refuse(_ transaction: Transaction, _ refusal: Refusal, _ call: HeldCall) {
    transaction.pending = nil
    answer(call, refusal)
    end(transaction, outcome: .cancelled, failure: nil)
  }

  private func vaultFailed(_ transaction: Transaction, _ error: Error) {
    Log.broker.error("The vault could not be read for a sign-in.")
    end(transaction, outcome: .failed, failure: Wire.Failure(.internal, Copy.couldNotOpenForSignIn))
    Task { await reload() }
  }

  // MARK: Ending

  private static let ended = Wire.Failure(.unavailable, Copy.signInEnded)
  private var unavailableFailure: Wire.Failure {
    condition == .updateRequired
      ? Wire.Failure(.unavailable, Copy.updateRequired) : Self.notUnlocked
  }

  private static let notUnlocked = Wire.Failure(.unavailable, Copy.notUnlockedSinceRestart)

  /// The screen locked: the window's saved logins are hidden again. Sign-ins
  /// carry on: an allowed account still signs in while the Mac is locked.
  public func screenLocked() {
    windows?.closePasswordsWindow()
    windowClosed()
    dropSaves()
  }

  /// The Mac is going to sleep.
  public func willSleep() {
    windows?.closePasswordsWindow()
    windowClosed()
    dropSaves()
  }

  /// The screen unlocked: a vault that could not be read before the Mac's
  /// first unlock can be now.
  public func screenUnlocked() {
    guard condition == .unavailable else { return }
    Task { await reload() }
  }

  /// End window work and imports before the broker quits.
  public func stop() {
    windowClosed()
    dropSaves()
  }

  /// After a wake: deadlines that passed while the Mac slept end now.
  public func sweepExpired(now: Date = Date()) {
    for transaction in transactions.values where transaction.expiresAt <= now {
      expire(transaction)
    }
    dropSaves { $0.expiresAt <= now }
  }

  private func scheduleExpiry(_ transaction: Transaction) {
    let work = DispatchWorkItem { [weak self, weak transaction] in
      MainActor.assumeIsolated {
        guard let self, let transaction else { return }
        self.expire(transaction)
      }
    }
    transaction.expiry = work
    DispatchQueue.main.asyncAfter(
      wallDeadline: .now() + max(0, transaction.expiresAt.timeIntervalSinceNow), execute: work)
  }

  private func expire(_ transaction: Transaction) {
    end(
      transaction, outcome: .expired, failure: Wire.Failure(.unavailable, "This sign-in expired."))
  }

  /// Ends `transaction` once, with one Activity entry, or none when it
  /// never reached the person (`outcome` nil). Vault work it queued writes
  /// nothing from now on. A call still held is answered with `failure`; nil:
  /// the connection is gone, or the call was answered already.
  private func end(_ transaction: Transaction, outcome: ActivityOutcome?, failure: Wire.Failure?) {
    guard transactions[transaction.id] === transaction else { return }
    transactions[transaction.id] = nil
    transaction.authority.revoke()
    transaction.expiry?.cancel()
    transaction.expiry = nil
    if let pending = transaction.pending {
      pending.task?.cancel()
      if case .release = pending.kind {
        if connections[transaction.connectionID] != nil {
          reply(pending.call, Wire.ReleaseResult.refused(.ended).json)
        }
      } else if case .fillBegin = pending.kind {
        reply(pending.call, Wire.FillDecision.cancelled.json)
      } else if let failure {
        reply(pending.call, failure: failure)
      }
    }
    transaction.pending = nil
    guard let outcome, !transaction.used else { return }
    record(transaction, outcome: outcome)
  }

  private func record(_ transaction: Transaction, outcome: ActivityOutcome) {
    if transaction.isPerson || (transaction.isCard && outcome != .used) { return }
    guard let request = transaction.request else { return }
    let card: Wire.CardChoice?
    if case .authorizedCard(let chosen) = transaction.stage { card = chosen } else { card = nil }
    activity.append(
      ActivityEntry(
        at: Date(), site: request.siteHost, account: transaction.account,
        deployment: Display.clean(request.deploymentName, limit: 120),
        thread: Display.clean(request.threadTitle, limit: 200), automatic: transaction.automatic,
        outcome: outcome, brand: card?.brand, lastFour: card?.lastFour))
    notify(.changed)
  }

  // MARK: Status

  private func publish() {
    let current = status
    if current != lastStatus {
      lastStatus = current
      if let current {
        for state in connections.values {
          if let version = state.protocolVersion {
            state.connection.send(Wire.statusChanged(current, protocolVersion: version))
          }
        }
      }
    }
    notify(.changed)
  }

  private func notify(_ event: BrokerEvent) {
    for observer in Array(observers.values) { observer(event) }
  }

  private func reply(_ call: HeldCall, _ result: JSONValue) {
    connections[call.connectionID]?.connection.send(Wire.result(id: call.requestID, result))
  }

  private func reply(_ call: HeldCall, failure: Wire.Failure) {
    connections[call.connectionID]?.connection.send(Wire.error(id: call.requestID, failure))
  }

  private func nextSerial() -> Int {
    serial += 1
    return serial
  }

  // MARK: Vault state

  /// Reads the vault's condition again (Try Again, after an error, or once
  /// the Mac is unlocked), which drops a prepared import.
  public func reload() async {
    endImport()
    apply(await vault.examine())
    agentSignInsSetting = await vault.agentSignIns()
    personFillSetting = await vault.personFill()
    personSaveSetting = await vault.personSave()
    if !personSaveSetting { dropSaves() }
    await readContents()
    publish()
  }

  /// Unknown reads as not empty: the window then shows the list it can always open.
  private func readContents() async {
    vaultIsEmpty = condition == .ready ? ((try? await vault.isEmpty()) ?? false) : false
  }

  /// After a change to what is saved: the window may move on to the next step.
  private func contentsChanged() async {
    let wasEmpty = vaultIsEmpty
    await readContents()
    if vaultIsEmpty != wasEmpty { notify(.changed) }
  }

  private func apply(_ next: VaultCondition) {
    condition = next
    if next != .ready {
      windowClosed()
      dropSaves()
    }
  }

  public func setUp() async throws {
    guard condition == .notSetUp else { throw VaultServiceError.alreadySetUp }
    let next = try await vault.setUp()
    apply(next)
    agentSignInsSetting = await vault.agentSignIns()
    personFillSetting = await vault.personFill()
    personSaveSetting = await vault.personSave()
    await readContents()
    publish()
  }

  /// Off stops every later field release.
  public func setAgentSignIns(_ on: Bool) async throws {
    try await vault.setAgentSignIns(on)
    agentSignInsSetting = on
    publish()
  }

  public func setPersonFill(_ on: Bool) async throws {
    if !on {
      personFillSetting = false
      for transaction in transactions.values where transaction.isPerson {
        if let pending = transaction.pending, case .fillBegin = pending.kind {
          reply(pending.call, Wire.FillDecision.unavailable(.off).json)
          pending.task?.cancel()
          transaction.pending = nil
        }
        end(transaction, outcome: nil, failure: nil)
      }
      publish()
    }
    try await vault.setPersonFill(on)
    personFillSetting = on
    publish()
  }

  /// Off lets every held typed login go.
  public func setPersonSave(_ on: Bool) async throws {
    if !on {
      personSaveSetting = false
      dropSaves()
      publish()
    }
    try await vault.setPersonSave(on)
    personSaveSetting = on
    publish()
  }

  public func startFresh() async throws {
    guard case .needsReset = condition else { throw VaultServiceError.notReady }
    await letGo()
    apply(try await vault.startFresh())
    agentSignInsSetting = await vault.agentSignIns()
    personFillSetting = await vault.personFill()
    personSaveSetting = await vault.personSave()
    await readContents()
    publish()
  }

  /// Before a vault goes: ends all that uses it, and lets its lists be written to the end, so that
  /// nothing of it comes after, into its folder or a newer vault's.
  private func letGo() async {
    for transaction in Array(transactions.values) {
      end(
        transaction, outcome: nil,
        failure: Wire.Failure(.unavailable, "Saved passwords on this Mac were erased."))
    }
    windowClosed()
    dropSaves()
    await activity.flush()
    await personActivity.flush()
    await personSaves.flush()
  }

  private func nameVault(call: HeldCall) {
    Task { @MainActor in
      do {
        self.reply(call, Wire.VaultName(vault: try await self.vault.name()).json)
      } catch {
        self.reply(
          call,
          failure: Wire.Failure(.internal, "Opensteer Passwords could not look at its vault."))
      }
    }
  }

  private func eraseVault(named name: String, call: HeldCall) {
    Task { @MainActor in
      do {
        try await self.eraseVault(named: name)
        self.reply(call, Wire.emptyResult)
      } catch {
        self.reply(
          call,
          failure: Wire.Failure(.internal, "Opensteer Passwords could not erase saved passwords."))
      }
    }
  }

  /// Erases the vault of that name, with its lists and keys, when this Mac is removed. Of another
  /// one nothing is touched, not even a sign-in under way.
  public func eraseVault(named name: String) async throws {
    let present = try await vault.name()
    guard present == name || present == VaultService.noVault else { return }
    await letGo()
    do {
      guard let next = try await vault.erase(named: name) else { return }
      apply(next)
    } catch {
      await reload()
      throw error
    }
    agentSignInsSetting = await vault.agentSignIns()
    personFillSetting = await vault.personFill()
    personSaveSetting = await vault.personSave()
    await readContents()
    publish()
  }

  // MARK: The Passwords window

  func windowOpened() throws {
    guard condition == .ready else { throw VaultServiceError.notReady }
    if windowSession == nil { windowSession = TransactionAuthority() }
  }

  public func windowClosed() {
    endImport()
    guard let session = windowSession else { return }
    windowSession = nil
    session.revoke()
    notify(.windowClosed)
  }

  private func currentWindow() throws -> TransactionAuthority {
    guard let session = windowSession else { throw VaultServiceError.windowClosed }
    return session
  }

  private func windowRead<T>(_ read: () async throws -> T) async throws -> T {
    let session = try currentWindow()
    let result = try await vaultWork(read)
    guard windowSession === session else { throw VaultServiceError.windowClosed }
    return result
  }

  public func listLogins() async throws -> [LoginSummary] {
    try await windowRead { try await self.vault.summaries() }
  }

  public func addLogin(_ draft: ItemDraft) async throws -> [LoginSummary]? {
    try draft.validate()
    return try await windowChange { _ in VaultChanges(add: [draft]) }
  }

  /// Apply only to the revision the person saw in the form.
  public func updateLogin(_ edit: LoginEdit) async throws -> [LoginSummary]? {
    try edit.draftForValidation.validate()
    return try await windowChange { unlocked in
      let saved = try unlocked.item(id: edit.id)
      guard saved.revision == edit.revision else { throw VaultError.headMoved }
      var item = saved
      item.origins = edit.origins
      item.loginURL = edit.loginURL
      item.username = edit.username
      if let password = edit.password { item.password = password }
      if let totp = edit.totp { item.totp = totp }
      item.label = edit.label
      return item.isIdentical(to: saved) ? nil : VaultChanges(update: [item])
    }
  }

  public func deleteLogin(id: String) async throws -> [LoginSummary]? {
    try await windowChange { unlocked in
      _ = try unlocked.item(id: id)
      return VaultChanges(delete: [id])
    }
  }

  public func listCards() async throws -> [Wire.CardChoice] {
    try await windowRead { try await self.vault.cardChoices() }
  }

  public func cardForEditing(id: String) async throws -> CardItem {
    try await windowRead { try await self.vault.readCard(id: id) }
  }

  public func saveCard(_ draft: CardDraft, editing card: Wire.CardChoice? = nil) async throws {
    try draft.validate()
    _ = try await windowChange(listing: false) { unlocked in
      guard let card else { return VaultChanges(addCards: [draft]) }
      var saved = try unlocked.card(id: card.id)
      guard saved.revision == card.revision else { throw VaultError.headMoved }
      saved.draft = draft
      return VaultChanges(updateCards: [saved])
    }
  }

  public func deleteCard(id: String) async throws {
    _ = try await windowChange(listing: false) { unlocked in
      _ = try unlocked.card(id: id)
      return VaultChanges(delete: [id])
    }
  }

  public func listPhones() async throws -> [PhoneRow] {
    try await windowRead { try await self.vault.phoneRows(self.phones) }
  }

  public func savePasscode(_ passcode: String, for phone: PhoneRow) async throws {
    let draft = PhoneDraft(phone: phone.id, name: phone.name, passcode: passcode)
    try draft.validate()
    _ = try await windowChange(listing: false) { _ in VaultChanges(savePhone: draft) }
  }

  public func deletePasscode(of phone: PhoneRow) async throws {
    guard let id = phone.itemID else { return }
    _ = try await windowChange(listing: false) { unlocked in
      try unlocked.phones().contains { $0.id == id } ? VaultChanges(delete: [id]) : nil
    }
  }

  /// Remove only the grant the person saw, never a replacement.
  public func removeGrant(_ grant: Grant) async throws -> [LoginSummary]? {
    let session = windowSession
    let list = try await vaultWork { try await self.vault.removeGrant(grant, listing: session != nil) }
    return windowSession === session ? list : nil
  }

  /// Reject queued changes if the window closed while the vault was opening.
  /// Only the requesting window may receive the updated list.
  private func windowChange(
    listing: Bool = true,
    _ build: @escaping @Sendable (UnlockedVault) throws -> VaultChanges?
  ) async throws -> [LoginSummary]? {
    let session = try currentWindow()
    let list = try await vaultWork {
      try await self.vault.change(listing: listing) { unlocked in
        guard let change = try session.whileLive({ try build(unlocked) }) else {
          throw VaultServiceError.windowClosed
        }
        return change
      }
    }
    await contentsChanged()
    guard windowSession === session else { throw VaultServiceError.windowClosed }
    return list
  }

  /// A vault error that means the vault is no longer what it was reloads it.
  private func vaultWork<T>(_ body: () async throws -> T) async throws -> T {
    do {
      return try await body()
    } catch let error as VaultError where Self.meansReload(error) {
      await reload()
      throw error
    }
  }

  private static func meansReload(_ error: VaultError) -> Bool {
    switch error {
    case .invalidItem, .itemNotFound, .noChanges, .closed, .tooManyItems, .invalidGrant,
      .tooManyGrants, .headMoved:
      return false
    default: return true
    }
  }

  // MARK: Import

  /// Only one import belongs to the open window.
  public func beginImport() throws -> ImportID {
    _ = try currentWindow()
    endImport()
    let id = ImportID(serial: nextSerial())
    openImport = OpenImport(id: id)
    return id
  }

  /// The import is checked again after the wait, so a file read that
  /// finishes after it ended prepares nothing. A failure ends the import.
  public func prepareImport(_ result: ImportResult, for id: ImportID) async throws -> ImportPreview
  {
    guard let open = openImport, open.id == id, !open.prepared else { throw VaultServiceError.noImport }
    do {
      let preview = try await vaultWork {
        try await self.vault.prepareImport(result, id: id)
      }
      guard openImport?.id == id else {
        vault.discardImport(id)
        throw VaultServiceError.noImport
      }
      openImport?.prepared = true
      return preview
    } catch {
      endImport(id)
      throw error
    }
  }

  /// Commits prepared import `id`, which ends it either way.
  public func commitImport(_ id: ImportID) async throws -> Int {
    guard let open = openImport, open.id == id, open.prepared else { throw VaultServiceError.noImport }
    defer { endImport(id) }
    let count = try await vault.commitImport(id)
    await contentsChanged()
    return count
  }

  /// Ends import `id`, or whichever is open when nil, whatever the sheet
  /// shows: the vault it unlocked is dropped.
  public func endImport(_ id: ImportID? = nil) {
    guard let open = openImport, id == nil || open.id == id else { return }
    openImport = nil
    vault.discardImport(open.id)
  }
}

/// The Edit form's result.
public struct LoginEdit: Sendable, Equatable {
  public let id: String
  public let revision: Int64
  public let origins: [String]
  public let loginURL: String
  public let username: String
  /// Nil keeps the saved password.
  public let password: String?
  /// Nil keeps the saved two-factor setup; `.some(nil)` removes it.
  public let totp: TOTPParameters??
  public let label: String?

  public init(
    id: String, revision: Int64, origins: [String], loginURL: String, username: String, password: String?,
    totp: TOTPParameters??,
    label: String?
  ) {
    self.id = id
    self.revision = revision
    self.origins = origins
    self.loginURL = loginURL
    self.username = username
    self.password = password
    self.totp = totp
    self.label = label
  }

  /// A placeholder stands in for the saved password during form validation.
  var draftForValidation: ItemDraft {
    ItemDraft(
      origins: origins, loginURL: loginURL, username: username, password: password ?? "unchanged",
      totp: totp ?? nil, label: label)
  }
}
