import Foundation

/// The broker's copy uses sentence case, curly ’ and …, with buttons
/// in macOS title case; titles end without a period unless they ask. The
/// sentences the web and phone also say are pinned to
/// `packages/client/src/host/passwords.ts` by `CopyParityTests`.
public enum Copy {
  // Shared with packages/client/src/host/passwords.ts.
  public static let appName = "Opensteer Passwords"
  public static let personFill = "Fill passwords for me in Opensteer"
  public static let personFillDetail = "Offers your saved logins when you click a sign-in field in Opensteer’s browser, on this Mac or another device."
  public static let personSave = "Offer to save passwords in Opensteer"
  public static let personSaveDetail = "After you sign in by hand in Opensteer’s browser, on this Mac or another device, asks to keep that login on this Mac."
  public static func personSaveTitle(_ entry: PersonSaveEntry) -> String { "You saved \(entry.account) for \(entry.site)" }
  public static func personFillTitle(_ entry: PersonActivityEntry) -> String {
    entry.kind == .code ? "You filled a verification code" : "You filled \(entry.account)"
  }
  public static func personFillLocation(_ presence: Wire.FillPresence) -> String {
    presence == .here ? "on this Mac" : "from another device"
  }
  public static let agentSignIns = "Agents can use saved passwords and cards"
  public static let setUpLead = "Let agents sign in for you with passwords saved on this Mac."
  public static let setUpFacts = [
    "Opensteer never sends your password to the agent; it types it into the website or app, which can read it.",
    "You allow an account from any device signed in to this Opensteer.",
    "Passwords are kept only on this Mac and aren’t backed up. If this Mac is lost or erased, ones saved only here are gone.",
    "In the browser, each password goes only to its own website. In apps, the agent checks it’s the real app.",
  ]
  public static let setUpAction = "Set Up Passwords"
  public static let updateRequired =
    "Update Opensteer to use the passwords saved by a newer version."
  public static let unsupported =
    "This Mac can’t keep Opensteer Passwords. It needs Touch ID–class security hardware (Apple silicon, or an Intel Mac with a T2 chip)."
  public static let developmentBanner = "Development build: use test passwords only."

  // Said with the accounts offered again, when the one chosen changed or went.
  public static let accountChanged = "That account changed. Choose it again."
  public static let accountGone = "That account is no longer saved for this site."
  public static let notOffered = "That account isn’t offered for this sign-in. Choose another."
  public static let signInMovedOn = "This sign-in already moved on."
  public static let signInEnded = "This sign-in has ended."
  public static let notReadyForSignIn = "Opensteer Passwords isn’t set up on this Mac."
  public static let couldNotOpenForSignIn =
    "Opensteer Passwords couldn’t open the saved passwords. Ask your agent to try again."
  public static let notUnlockedSinceRestart = "Unlock this Mac to use Opensteer Passwords."
  // A grant's names when the Host's had nothing to show.
  public static let unnamedDeployment = "Unnamed Deployment"

  // The Passwords window.
  public static let agentSignInsDetail =
    "Your agent uses only the accounts you allowed for your Opensteer. Sign-ins can stay saved in the browser profile."
  public static let addPasswords = "Add your passwords"
  public static let addPassword = "Add One by Hand…"
  public static let addCard = "Add a Card…"
  public static let notNow = "Not Now"
  public static let backToOpensteer = "Back to Opensteer"
  public static func saved(_ count: Int) -> String {
    "\(count) password\(count == 1 ? "" : "s") saved"
  }
  /// A card or an iPhone passcode, before any password.
  public static let savedOther = "Saved"
  public static let savedPasswords = "Saved passwords"
  public static let noSavedPasswords = "No saved passwords yet."
  public static let noMatches = "No saved passwords match."
  public static let search = "Search"
  public static let add = "Add…"
  public static let importShort = "Import…"
  public static let edit = "Edit…"
  public static let delete = "Delete…"
  public static let moreActions = "More"
  public static let deleteAction = "Delete"
  public static let cancel = "Cancel"
  public static let save = "Save"
  /// One line per personal Deployment allowed to use a login, each with Remove; the
  /// site is named only when it is not the login's own.
  public static func allowedIn(_ deployment: String, site: String?) -> String {
    site.map { "Allowed for your agent in: \(deployment), on \($0)" }
      ?? "Allowed for your agent in: \(deployment)"
  }
  public static let remove = "Remove"
  public static let recentSignIns = "Recent sign-ins"
  public static let noSignIns = "No sign-ins yet."
  public static let automatic = "Automatic"
  public static let otherMac =
    "These saved passwords came from another Mac and can’t be opened here."
  public static let damaged =
    "Opensteer Passwords can’t open the saved passwords on this Mac. They may have been changed or damaged."
  public static let olderVersion =
    "These saved passwords were set up by an earlier version of Opensteer Passwords. Set up Opensteer Passwords again."
  public static let startFresh = "Start Fresh"
  public static let startFreshConfirm =
    "This permanently deletes the passwords and cards saved on this Mac. You can’t recover them unless you also keep them somewhere else."
  public static let tryAgain = "Try Again"
  public static func deleteConfirm(_ site: String, _ account: String) -> String {
    "Delete the saved password for \(account) on \(site)?"
  }

  // iPhone passcodes.
  public static let passcodes = "iPhone passcodes"
  public static let passcode = "Passcode"
  public static let savePasscode = "Save Passcode…"
  public static func savePasscodeOf(_ phone: String) -> String { "Save the Passcode of \(phone)…" }
  public static let saveAnyPasscode = "Save the Passcode of an iPhone"
  public static let changePasscode = "Change…"
  public static func passcodeTitle(_ phone: String) -> String { "Passcode of \(phone)" }
  public static let passcodeHelp =
    "Agents that may control this iPhone can then unlock it, also when you’re away. This Mac types the passcode; agents never get it."
  public static func passcodeState(_ state: PhoneRow.Passcode, agents: Bool) -> String {
    switch state {
    case .missing: return "Only you can unlock it."
    case .refused: return "The iPhone refused this passcode. Save the right one."
    case .saved where !agents: return "Saved. Agents can’t use it while “\(agentSignIns)” is off."
    case .saved: return "Agents that may control this iPhone can unlock it."
    }
  }
  public static let badPasscode = "Enter the passcode as you type it on the iPhone. This Mac can type digits and the letters and signs of an English keyboard."

  // Forms.
  public static let reviewLogin = "Change where this login can be used?"
  public static func loginChanges(_ edit: LoginEdit) -> String {
    let sites = edit.origins.joined(separator: "\n")
    return "Websites\n\(sites)\n\nLogin page\n\(edit.loginURL)\n\nUsername\n\(Display.account(edit.username))"
  }
  public static let website = "Website"
  public static let websites = "Websites"
  public static let websitesHelp = "One website per line, such as github.com."
  public static let username = "Username"
  public static let password = "Password"
  public static let newPassword = "New password"
  public static let newPasswordHelp = "Leave empty to keep the saved password."
  public static let twoFactor = "Two-factor setup key (optional)"
  public static let twoFactorHelp =
    "The key or otpauth:// link the site showed when you turned on two-factor codes."
  public static let removeTwoFactor = "Remove the two-factor setup key"
  public static let label = "Label (optional)"
  public static let addTitle = "Add a Password"
  public static let editTitle = "Edit Password"

  // Problems the person can fix.
  public static let badWebsite = "Enter a website address such as github.com. It has to use https."
  public static let tooManyWebsites = "A saved password can have at most 8 websites."
  public static let noPassword = "Enter a password."
  public static let tooLong = "One of the fields is too long."
  public static let badTwoFactor = "That two-factor setup key isn’t one Opensteer can use."
  public static let couldNotOpen =
    "Opensteer Passwords couldn’t open the saved passwords. Try again."
  public static let couldNotSave = "Opensteer Passwords couldn’t save that. Try again."
  public static let changedElsewhere =
    "The saved passwords changed while you were looking. Try again."

  // Import.
  public static let importTitle = "Import Passwords"
  public static let importWhere = "Where are your passwords now?"
  public static let chooseFile = "Choose File…"
  public static let chooseExport = "Choose the exported file."
  public static func open(_ app: String) -> String { "Open \(app)" }
  public static let reading = "Reading the file…"
  public static let couldNotRead = "Opensteer couldn’t read that file."
  /// Only the counts that are not zero: "5 new · 1 already saved · 6 skipped".
  public static func importCounts(new: Int, updates: Int, already: Int, skipped: Int) -> String {
    [
      new > 0 ? "\(new) new" : nil,
      updates > 0 ? "\(updates) update\(updates == 1 ? "" : "s")" : nil,
      already > 0 ? "\(already) already saved" : nil, skipped > 0 ? "\(skipped) skipped" : nil,
    ].compactMap { $0 }.joined(separator: " · ")
  }
  public static func importAction(_ count: Int) -> String {
    "Import \(count) Password\(count == 1 ? "" : "s")"
  }
  public static let nothingToImport =
    "Everything in this file is already saved, or can’t be imported."
  public static let leftOut = "What was left out"
  public static func skippedRow(_ row: Int, _ reason: String) -> String { "Row \(row): \(reason)" }
  public static func leftOutAddress(_ row: Int, _ reason: String) -> String {
    "Row \(row), one web address: \(reason)"
  }
  public static let importing = "Importing…"
  public static func imported(_ count: Int) -> String {
    "Done. \(count) password\(count == 1 ? " was" : "s were") imported."
  }
  public static let deleteExport =
    "Delete the export file? It contains your passwords in plain text."
  public static let moveToTrash = "Move to Trash"
  public static let trashNote = "It stays in the Trash until you empty it."
  public static let keep = "Keep"
  public static let back = "Back"
  public static let close = "Close"
}
