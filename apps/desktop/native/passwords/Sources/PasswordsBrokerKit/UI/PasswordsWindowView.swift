import PasswordsCore
import SwiftUI

/// The Passwords window: setup, the saved passwords and where agents may use
/// them, the switch and the history, or the one sentence that explains why
/// this Mac cannot open them.
public struct PasswordsWindowView: View {
  @ObservedObject var model: PasswordsWindowModel

  public init(model: PasswordsWindowModel) {
    self.model = model
  }

  public var body: some View {
    VStack(spacing: 0) {
      if model.development {
        Text(Copy.developmentBanner)
          .font(.callout.weight(.medium))
          .frame(maxWidth: .infinity)
          .padding(.vertical, 6)
          .background(Color.yellow.opacity(0.35))
      }
      content
        .transition(.opacity)
        .animation(.easeInOut(duration: 0.18), value: model.screen)
    }
    .frame(minWidth: 520, idealWidth: 560, minHeight: 440, idealHeight: 640)
    .task(id: model.screen == .ready || model.screen == .addPasswords) {
      await model.loadPasswords()
    }
    .sheet(item: $model.sheet) { sheet in
      switch sheet {
      case .addCard: CardForm(model: model, editing: nil)
      case .editCard(let card): CardForm(model: model, editing: card)
      case .passcode(let phone): PasscodeForm(model: model, phone: phone)
      case .add: LoginForm(model: model, editing: nil)
      case .edit(let login): LoginForm(model: model, editing: login)
      case .importing:
        if let flow = model.importFlow { ImportSheet(flow: flow) }
      }
    }
  }

  @ViewBuilder private var content: some View {
    switch model.screen {
    case .updateRequired:
      CenteredScreen(symbol: "lock", title: Copy.appName, lead: Copy.updateRequired) { EmptyView() }
    case .unsupported:
      CenteredScreen(symbol: "lock.slash", title: Copy.appName, lead: Copy.unsupported) { EmptyView() }
    case .unavailable:
      CenteredScreen(symbol: "lock", title: Copy.appName, lead: Copy.notUnlockedSinceRestart) { EmptyView() }
    case .setUp, .settingUp:
      SetUpView(model: model)
    case .addPasswords:
      AddPasswordsView(model: model)
    case .needsReset(let reason):
      NeedsResetView(model: model, reason: reason)
    case .ready:
      ReadyView(model: model)
    }
  }
}

/// Setup, done, needs-reset and unsupported: one centred column.
private struct CenteredScreen<Content: View>: View {
  let symbol: String
  var tint: Color = .secondary
  let title: String
  let lead: String
  @ViewBuilder let content: () -> Content

  var body: some View {
    VStack(spacing: 0) {
      Spacer(minLength: 24)
      VStack(spacing: 20) {
        Image(systemName: symbol)
          .font(.system(size: 40, weight: .regular))
          .foregroundStyle(tint)
        VStack(spacing: 8) {
          Text(title).font(.title2.weight(.semibold))
          Text(lead)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
        }
        content()
      }
      .frame(maxWidth: 400)
      .padding(.horizontal, 32)
      // Twice the room below as above: the column sits a little above the
      // middle, where the eye expects it, rather than under an empty band.
      Spacer(minLength: 24)
      Spacer(minLength: 0)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

private struct SetUpView: View {
  @ObservedObject var model: PasswordsWindowModel
  /// One for each of `Copy.setUpFacts`, in order.
  private static let factSymbols = ["keyboard", "hand.raised", "laptopcomputer", "checkmark.shield"]

  var body: some View {
    CenteredScreen(symbol: "key.fill", tint: .accentColor, title: Copy.appName, lead: Copy.setUpLead) {
      VStack(alignment: .leading, spacing: 12) {
        ForEach(Array(zip(Copy.setUpFacts, Self.factSymbols)), id: \.0) { fact, symbol in
          Label {
            Text(fact).fixedSize(horizontal: false, vertical: true)
          } icon: {
            Image(systemName: symbol).foregroundStyle(.secondary).frame(width: 22)
          }
        }
      }
      .font(.callout)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(14)
      .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(.quaternary.opacity(0.5)))
      if let message = model.message {
        Text(message).foregroundStyle(.orange)
      }
      if model.screen == .settingUp {
        ProgressView().controlSize(.small).frame(height: 28)
      } else {
        Button(Copy.setUpAction) { Task { await model.setUp() } }
          .buttonStyle(.borderedProminent)
          .controlSize(.large)
          .keyboardShortcut(.defaultAction)
      }
    }
  }
}

/// The vault is ready and empty, so nothing is finished yet: this is the step
/// that makes it useful, and "Not Now" is the honest way out of it.
private struct AddPasswordsView: View {
  @ObservedObject var model: PasswordsWindowModel

  var body: some View {
    CenteredScreen(symbol: "key.fill", tint: .accentColor, title: Copy.addPasswords, lead: Copy.importWhere) {
      // Off is the one setting that can outlive the last saved login, and it needs a way back.
      if !model.agentSignIns { AgentSignInsToggle(model: model) }
      PersonFillToggle(model: model)
      PersonSaveToggle(model: model)
      SourceList { source in model.importPasswords(from: source) }
        .disabled(!model.hasLoadedPasswords)
      if case .failed = model.logins {
        Button(Copy.tryAgain) { Task { await model.loadPasswords() } }
      }
      if let message = model.message {
        Text(message).foregroundStyle(.orange)
      }
      HStack {
        Button(Copy.addPassword) { model.addPassword() }.disabled(!model.hasLoadedPasswords)
        Button(Copy.addCard) { model.addCard() }.disabled(!model.hasLoadedPasswords)
        Spacer()
        Button(Copy.notNow) { model.leave() }
      }
      if model.phones.count == 1, let phone = model.phones.first {
        Button(Copy.savePasscodeOf(phone.name)) { model.sheet = .passcode(phone) }
      } else if !model.phones.isEmpty {
        Menu(Copy.saveAnyPasscode) {
          ForEach(model.phones) { phone in Button(phone.name) { model.sheet = .passcode(phone) } }
        }
        .fixedSize()
      }
    }
  }
}

private struct PersonFillToggle: View {
  @ObservedObject var model: PasswordsWindowModel

  var body: some View {
    Toggle(isOn: Binding(get: { model.personFill }, set: { on in Task { await model.setPersonFill(on) } })) {
      VStack(alignment: .leading, spacing: 2) {
        Text(Copy.personFill)
        Text(Copy.personFillDetail).font(.callout).foregroundStyle(.secondary)
      }
    }
    .toggleStyle(AccentSwitchStyle())
  }
}

private struct PersonSaveToggle: View {
  @ObservedObject var model: PasswordsWindowModel

  var body: some View {
    Toggle(isOn: Binding(get: { model.personSave }, set: { on in Task { await model.setPersonSave(on) } })) {
      VStack(alignment: .leading, spacing: 2) {
        Text(Copy.personSave)
        Text(Copy.personSaveDetail).font(.callout).foregroundStyle(.secondary)
      }
    }
    .toggleStyle(AccentSwitchStyle())
  }
}

private struct AgentSignInsToggle: View {
  @ObservedObject var model: PasswordsWindowModel

  var body: some View {
    Toggle(isOn: Binding(get: { model.agentSignIns }, set: { on in Task { await model.setAgentSignIns(on) } })) {
      VStack(alignment: .leading, spacing: 2) {
        Text(Copy.agentSignIns)
        Text(Copy.agentSignInsDetail).font(.callout).foregroundStyle(.secondary)
      }
    }
    .toggleStyle(AccentSwitchStyle())
  }
}

/// The first passwords are saved, and whatever sent the person here is waiting.
private struct FilledBar: View {
  @ObservedObject var model: PasswordsWindowModel

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
      if case .shown(let all) = model.logins { Text(all.isEmpty ? Copy.savedOther : Copy.saved(all.count)) }
      Spacer()
      Button(Copy.backToOpensteer) { model.leave() }
        .buttonStyle(.borderedProminent)
        .keyboardShortcut(.defaultAction)
    }
    .padding(.horizontal, 20)
    .padding(.vertical, 12)
    .background(.bar)
  }
}

private struct NeedsResetView: View {
  @ObservedObject var model: PasswordsWindowModel
  let reason: NeedsReset
  @State private var confirming = false

  private var lead: String {
    switch reason {
    case .otherMac: return Copy.otherMac
    case .damaged: return Copy.damaged
    case .olderVersion: return Copy.olderVersion
    }
  }

  var body: some View {
    CenteredScreen(symbol: "exclamationmark.lock", title: Copy.appName, lead: lead) {
      if let message = model.message {
        Text(message).foregroundStyle(.orange)
      }
      HStack(spacing: 8) {
        if reason == .damaged {
          Button(Copy.tryAgain) { Task { await model.tryAgain() } }
        }
        Button(Copy.startFresh, role: .destructive) { confirming = true }
          .buttonStyle(.borderedProminent)
          .tint(.red)
      }
      .controlSize(.large)
    }
    .confirmationDialog(Copy.startFresh, isPresented: $confirming) {
      Button(Copy.startFresh, role: .destructive) { Task { await model.startFresh() } }
      Button(Copy.cancel, role: .cancel) {}
    } message: {
      Text(Copy.startFreshConfirm)
    }
  }
}

private struct ReadyView: View {
  @ObservedObject var model: PasswordsWindowModel
  @State private var deleting: LoginSummary?

  var body: some View {
    Form {
      Section {
        AgentSignInsToggle(model: model)
        PersonFillToggle(model: model)
        PersonSaveToggle(model: model)
      }

      Section {
        saved
      } header: {
        HStack(spacing: 12) {
          Text(Copy.savedPasswords)
          Spacer()
          if case .shown = model.logins {
            Button(Copy.importShort) { model.startImport() }.modifier(HeaderAction())
            Button(Copy.add) { model.sheet = .add }.modifier(HeaderAction())
          }
        }
      }

      Section(Copy.recentSignIns) {
        if model.activity.isEmpty {
          Text(Copy.noSignIns).foregroundStyle(.secondary)
        } else {
          ForEach(Array(model.activity.enumerated()), id: \.offset) { _, entry in
            switch entry {
            case .agent(let entry): ActivityRow(entry: entry)
            case .person(let entry): PersonActivityRow(entry: entry)
            case .saved(let entry): PersonSaveRow(entry: entry)
            }
          }
        }
      }
    }
    .formStyle(.grouped)
    .safeAreaInset(edge: .bottom, spacing: 0) {
      if model.filled { FilledBar(model: model) }
    }
    .confirmationDialog(
      deleting.map { Copy.deleteConfirm($0.site, Display.account($0.username)) } ?? "",
      isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } })
    ) {
      Button(Copy.deleteAction, role: .destructive) {
        if let login = deleting { Task { await model.delete(login) } }
        deleting = nil
      }
      Button(Copy.cancel, role: .cancel) { deleting = nil }
    }
  }

  @ViewBuilder private var saved: some View {
    if let message = model.message {
      Text(message).foregroundStyle(.orange)
    }
    switch model.logins {
    case .loading:
      ProgressView().controlSize(.small)
    case .failed:
      Button(Copy.tryAgain) { Task { await model.loadPasswords() } }
    case .shown(let all):
      VStack(alignment: .leading) {
        HStack {
          Text("Cards").font(.headline)
          Spacer()
          Button("Add card") { model.sheet = .addCard }
        }
        ForEach(model.cards, id: \.id) { card in
          HStack {
            VStack(alignment: .leading) {
              Text("\(card.brand) ending \(card.lastFour)")
              if let label = card.label { Text(label).foregroundStyle(.secondary) }
              Text(String(format: "%02lld/%04lld", card.expiryMonth, card.expiryYear)).font(.caption)
            }
            Spacer()
            Button("Edit") { model.sheet = .editCard(card) }
            Button("Delete", role: .destructive) { Task { await model.deleteCard(id: card.id) } }
          }
        }
      }.padding(.vertical, 12)

      if !model.phones.isEmpty {
        VStack(alignment: .leading) {
          Text(Copy.passcodes).font(.headline)
          ForEach(model.phones) { phone in
            HStack {
              VStack(alignment: .leading) {
                Text(phone.name)
                Text(Copy.passcodeState(phone.passcode, agents: model.agentSignIns))
                  .font(.callout)
                  .foregroundStyle(phone.passcode == .refused ? Color.orange : Color.secondary)
                  .fixedSize(horizontal: false, vertical: true)
              }
              Spacer()
              Button(phone.passcode == .missing ? Copy.savePasscode : Copy.changePasscode) {
                model.sheet = .passcode(phone)
              }
              if phone.passcode != .missing {
                Button(Copy.deleteAction, role: .destructive) { Task { await model.deletePasscode(of: phone) } }
                  .disabled(model.working)
              }
            }
          }
        }.padding(.vertical, 12)
      }

      TextField(Copy.search, text: $model.search, prompt: Text(Copy.search))
        .textFieldStyle(.roundedBorder)
        .labelsHidden()
      if all.isEmpty {
        Text(Copy.noSavedPasswords).foregroundStyle(.secondary)
      } else if model.visibleLogins.isEmpty {
        Text(Copy.noMatches).foregroundStyle(.secondary)
      } else {
        ForEach(model.visibleLogins) { login in
          LoginRow(
            login: login, edit: { model.sheet = .edit(login) }, delete: { deleting = login },
            remove: { grant in Task { await model.removeGrant(grant) } })
        }
      }
    }
  }
}

/// An action in a section header: the header draws its text secondary, so
/// the action is tinted back to read as one.
private struct HeaderAction: ViewModifier {
  func body(content: Content) -> some View {
    content.buttonStyle(.borderless).foregroundStyle(Color.accentColor)
  }
}

/// A switch that reads on or off at a glance: drawn here, so it shows the
/// accent colour when on even while the window is not in front.
private struct AccentSwitchStyle: ToggleStyle {
  func makeBody(configuration: Configuration) -> some View {
    HStack {
      configuration.label
      Spacer(minLength: 12)
      Button {
        configuration.isOn.toggle()
      } label: {
        ZStack(alignment: configuration.isOn ? .trailing : .leading) {
          Capsule()
            .fill(configuration.isOn ? Color.accentColor : Color.secondary.opacity(0.22))
            .frame(width: 38, height: 22)
          Circle()
            .fill(.white)
            .shadow(color: .black.opacity(0.25), radius: 1, y: 0.5)
            .frame(width: 18, height: 18)
            .padding(2)
        }
        .animation(.easeOut(duration: 0.12), value: configuration.isOn)
      }
      .buttonStyle(.plain)
      .accessibilityRepresentation {
        Toggle(isOn: configuration.$isOn) { configuration.label }
      }
    }
  }
}

/// A saved login, with one line for each personal Deployment whose agent may use it
/// and Remove beside each.
private struct LoginRow: View {
  let login: LoginSummary
  let edit: () -> Void
  let delete: () -> Void
  let remove: (Grant) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Button(action: edit) {
          HStack(spacing: 10) {
            Monogram(text: login.site)
            VStack(alignment: .leading, spacing: 1) {
              Text(login.site).font(.body.weight(.medium))
              Text([Display.account(login.username), login.label].compactMap { $0 }.joined(separator: " · "))
                .font(.callout)
                .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        Menu {
          Button(Copy.edit, action: edit)
          Button(Copy.delete, role: .destructive, action: delete)
        } label: {
          Image(systemName: "ellipsis.circle")
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .accessibilityLabel(Copy.moreActions)
      }
      ForEach(login.grants, id: \.key) { grant in
        HStack(spacing: 6) {
          Image(systemName: "person.badge.key").foregroundStyle(.secondary).font(.callout)
          Text(Copy.allowedIn(Display.clean(grant.deploymentName, limit: 60), site: Self.otherSite(grant, of: login)))
            .font(.callout)
            .foregroundStyle(.secondary)
          Spacer(minLength: 8)
          Button(Copy.remove) { remove(grant) }
            .modifier(HeaderAction())
            .font(.callout)
        }
        // Lined up under the site's name, past the monogram.
        .padding(.leading, 38)
      }
    }
  }

  /// The grant's site, when it is not the one the row is named for.
  private static func otherSite(_ grant: Grant, of login: LoginSummary) -> String? {
    let host = String(grant.key.site.dropFirst("https://".count))
    return host == login.site ? nil : host
  }
}

/// A site's or an app's first character in a circle: no favicon is fetched.
struct Monogram: View {
  let text: String
  var symbol: String?
  /// Grey rather than a colour of the site's own.
  var neutral = false

  private static let palette: [Color] = [.blue, .indigo, .purple, .pink, .orange, .teal, .green, .brown]

  var body: some View {
    ZStack {
      Circle().fill(neutral ? AnyShapeStyle(.quaternary) : AnyShapeStyle(Self.colour(for: text).gradient))
      if let symbol {
        Image(systemName: symbol).font(.system(size: 13, weight: .semibold))
      } else {
        Text(initial).font(.system(size: 14, weight: .semibold))
      }
    }
    .foregroundStyle(neutral ? AnyShapeStyle(.primary) : AnyShapeStyle(.white))
    .frame(width: 28, height: 28)
    .accessibilityHidden(true)
  }

  private var initial: String {
    text.first(where: { $0.isLetter || $0.isNumber }).map { String($0).uppercased() } ?? "?"
  }

  /// Stable across launches (`hashValue` is not), so a site keeps its colour.
  private static func colour(for text: String) -> Color {
    let sum = text.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) % 1_000_003 }
    return palette[sum % palette.count]
  }
}

private struct PersonActivityRow: View {
  let entry: PersonActivityEntry

  var body: some View {
    HStack(alignment: .firstTextBaseline) {
      VStack(alignment: .leading, spacing: 2) {
        Text(Copy.personFillTitle(entry)).font(.body.weight(.medium))
        Text("\(entry.site) · \(Copy.personFillLocation(entry.presence))")
          .font(.callout).foregroundStyle(.secondary)
      }
      Spacer()
      Text(entry.at.formatted(.relative(presentation: .named))).font(.caption).foregroundStyle(.secondary)
    }
  }
}

private struct PersonSaveRow: View {
  let entry: PersonSaveEntry

  var body: some View {
    HStack(alignment: .firstTextBaseline) {
      Text(Copy.personSaveTitle(entry)).font(.body.weight(.medium))
      Spacer()
      Text(entry.at.formatted(.relative(presentation: .named))).font(.caption).foregroundStyle(.secondary)
    }
  }
}

private struct ActivityRow: View {
  let entry: ActivityEntry

  var body: some View {
    HStack(alignment: .firstTextBaseline) {
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(entry.site).font(.body.weight(.medium))
          if entry.credential == "card", entry.outcome == .used {
            Text("Card details released").font(.caption)
          } else { OutcomeLabel(outcome: entry.outcome) }
          if entry.automatic {
            Text(Copy.automatic).font(.caption).foregroundStyle(.secondary)
          }
        }
        if let brand = entry.brand, let last = entry.lastFour { Text("\(brand) ending \(last)").font(.callout) }
        Text(([entry.account].compactMap { $0 } + [entry.deployment, "“\(entry.thread)”"]).joined(separator: " · "))
          .font(.callout)
          .foregroundStyle(.secondary)
      }
      Spacer()
      Text(entry.at.formatted(.relative(presentation: .named))).font(.caption).foregroundStyle(.secondary)
    }
  }
}

private struct OutcomeLabel: View {
  let outcome: ActivityOutcome

  var body: some View {
    let colour = outcome == .signedIn ? Color.green : Color.secondary
    Text(Self.title(outcome))
      .font(.caption.weight(.medium))
      .foregroundStyle(colour)
      .padding(.horizontal, 6)
      .padding(.vertical, 1)
      .background(Capsule().fill(colour.opacity(0.15)))
  }

  static func title(_ outcome: ActivityOutcome) -> String {
    switch outcome {
    case .used: return "Used"
    case .signedIn: return "Signed in"
    case .declined: return "Not allowed"
    case .cancelled: return "Cancelled"
    case .expired: return "Expired"
    case .failed: return "Failed"
    case .wrongPassword: return "Password refused"
    case .outcomeUnknown: return "Couldn’t confirm"
    }
  }
}

/// Add, or Edit one login. Passwords are typed, never shown.
private struct LoginForm: View {
  @ObservedObject var model: PasswordsWindowModel
  let editing: LoginSummary?
  @State private var websites = ""
  @State private var username = ""
  @State private var password = ""
  @State private var twoFactor = ""
  @State private var removeTwoFactor = false
  @State private var label = ""
  @State private var problem: String?
  @State private var review: LoginEdit?

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Text(editing == nil ? Copy.addTitle : Copy.editTitle).font(.headline).padding([.top, .horizontal], 20)
      Form {
        if editing == nil {
          TextField(Copy.website, text: $websites, prompt: Text("github.com"))
        } else {
          VStack(alignment: .leading) {
            Text(Copy.websites)
            TextEditor(text: $websites).font(.body).frame(minHeight: 54)
            Text(Copy.websitesHelp).font(.caption).foregroundStyle(.secondary)
          }
        }
        TextField(Copy.username, text: $username)
        VStack(alignment: .leading) {
          SecureField(editing == nil ? Copy.password : Copy.newPassword, text: $password)
          if editing != nil {
            Text(Copy.newPasswordHelp).font(.caption).foregroundStyle(.secondary)
          }
        }
        VStack(alignment: .leading) {
          TextField(Copy.twoFactor, text: $twoFactor).disabled(removeTwoFactor)
          Text(Copy.twoFactorHelp).font(.caption).foregroundStyle(.secondary)
          if editing?.hasTOTP == true {
            Toggle(Copy.removeTwoFactor, isOn: $removeTwoFactor)
          }
        }
        TextField(Copy.label, text: $label)
      }
      .formStyle(.grouped)
      if let problem {
        Text(problem).foregroundStyle(.orange).padding(.horizontal, 20)
      }
      HStack {
        if model.working {
          ProgressView().controlSize(.small)
        }
        Spacer()
        Button(Copy.cancel) { model.sheet = nil }.keyboardShortcut(.cancelAction)
        Button(Copy.save) { Task { await save() } }
          .buttonStyle(.borderedProminent)
          .keyboardShortcut(.defaultAction)
          .disabled(model.working)
      }
      .padding(20)
    }
    .frame(width: 460)
    .confirmationDialog(
      Copy.reviewLogin, isPresented: Binding(get: { review != nil }, set: { if !$0 { review = nil } }),
      titleVisibility: .visible, presenting: review
    ) { edit in
      Button(Copy.save) {
        Task {
          if case .stays(let sentence) = await model.saveEdit(edit) { problem = sentence }
        }
      }
      Button(Copy.cancel, role: .cancel) {}
    } message: { edit in
      Text(verbatim: Copy.loginChanges(edit))
    }
    .onDisappear {
      password = ""
      twoFactor = ""
      review = nil
    }
    .onAppear {
      guard let editing else { return }
      websites = editing.origins.map { String($0.dropFirst("https://".count)) }.joined(separator: "\n")
      username = editing.username
      label = editing.label ?? ""
    }
  }

  private func save() async {
    let outcome: PasswordsWindowModel.FormOutcome
    if let editing {
      outcome = await model.edit(
        editing, websites: websites, username: username, newPassword: password, twoFactor: twoFactor,
        removeTwoFactor: removeTwoFactor, label: label)
    } else {
      outcome = await model.add(website: websites, username: username, password: password, twoFactor: twoFactor, label: label)
    }
    switch outcome {
    case .saved: break
    case .review(let edit): review = edit
    case .stays(let sentence): problem = sentence
    }
  }
}

private struct CardForm: View {
  @ObservedObject var model: PasswordsWindowModel
  let editing: Wire.CardChoice?
  @Environment(\.dismiss) private var dismiss
  @State private var number = ""
  @State private var cvc = ""
  @State private var month = ""
  @State private var year = ""
  @State private var name = ""
  @State private var label = ""
  @State private var postal = ""
  @State private var loaded = false

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(editing == nil ? "Add card" : "Edit card").font(.title2)
      SecureField("Card number", text: $number)
      TextField("Expiry month", text: $month)
      TextField("Expiry year", text: $year)
      SecureField("Security code", text: $cvc)
      TextField("Name on card (optional)", text: $name)
      TextField("Label (optional)", text: $label)
      TextField("Billing postal code (optional)", text: $postal)
      if let message = model.message { Text(message).foregroundStyle(.secondary) }
      HStack {
        Button("Cancel") { clear(); dismiss() }
        Spacer()
        Button("Save") {
          Task {
            guard let month = Int64(month), let year = Int64(year) else {
              model.message = "Enter a valid expiry month and year."
              return
            }
            let draft = CardDraft(number: number, expiryMonth: month, expiryYear: year, cvc: cvc,
              name: name.isEmpty ? nil : name, label: label.isEmpty ? nil : label,
              postalCode: postal.isEmpty ? nil : postal)
            if await model.saveCard(draft, editing: editing) { clear(); dismiss() }
          }
        }.disabled(!loaded || model.working)
      }
    }.padding(24).frame(width: 420)
    .task {
      if let editing {
        do {
          let card = try await model.cardForEditing(id: editing.id)
          guard !Task.isCancelled, model.sheet == .editCard(editing) else { return }
          number = card.draft.number
          cvc = card.draft.cvc
          month = String(card.draft.expiryMonth)
          year = String(card.draft.expiryYear)
          name = card.draft.name ?? ""
          label = card.draft.label ?? ""
          postal = card.draft.postalCode ?? ""
        } catch { dismiss(); return }
      }
      loaded = true
    }
    .onDisappear { clear() }
  }
  private func clear() {
    number = ""
    cvc = ""
    month = ""
    year = ""
    name = ""
    label = ""
    postal = ""
  }
}

/// The passcode of one iPhone. It is typed, never shown.
struct PasscodeForm: View {
  @ObservedObject var model: PasswordsWindowModel
  let phone: PhoneRow
  @State private var passcode = ""
  @State private var problem: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(Copy.passcodeTitle(phone.name)).font(.headline)
      Text(Copy.passcodeHelp).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      SecureField(Copy.passcode, text: $passcode)
      if let problem { Text(problem).foregroundStyle(.orange) }
      HStack {
        Spacer()
        Button(Copy.cancel) { model.sheet = nil }.keyboardShortcut(.cancelAction)
        Button(Copy.save) {
          Task {
            if case .stays(let sentence) = await model.savePasscode(passcode, for: phone) { problem = sentence }
          }
        }
        .buttonStyle(.borderedProminent)
        .keyboardShortcut(.defaultAction)
        .disabled(passcode.isEmpty || model.working)
      }
    }
    .padding(20)
    .frame(width: 420)
    .onDisappear { passcode = "" }
  }
}
