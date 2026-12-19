@preconcurrency import Contacts
@preconcurrency import EventKit
import Foundation
import os
import OpensteerAppleData

/// Every grant, as `data.status` and `data.request` answer.
public struct DataGrants: Codable, Sendable, Equatable {
  public let automation: DataGrantState
  public let calendars: DataGrantState
  public let contacts: DataGrantState
  public let fullDiskAccess: DataGrantState
  public let reminders: DataGrantState

  public subscript(grant: DataGrant) -> DataGrantState {
    switch grant {
    case .automation: return automation
    case .calendars: return calendars
    case .contacts: return contacts
    case .fullDiskAccess: return fullDiskAccess
    case .reminders: return reminders
    }
  }

  private enum CodingKeys: String, CodingKey {
    case automation, calendars, contacts, reminders
    case fullDiskAccess = "full-disk-access"
  }
}

/// What `data.status`, `data.request` and the data plane ask about grants.
public protocol DataGrantReading: Sendable {
  /// Every grant, never prompting.
  func current() async -> DataGrants
  /// One grant, never prompting.
  func state(of grant: DataGrant) async -> DataGrantState
  /// Asks macOS for one grant. Only a person at this Mac starts this: the
  /// desktop refuses `data.request` from a Runner, as it does
  /// `permissions.request`. Full Disk Access is never asked for — only System
  /// Settings grants it — so asking for it means the person may have switched
  /// it on: the helper has a fresh process look (`HelperService`).
  func request(_ grant: DataGrant) async -> DataGrants
  /// The grant is there and this process cannot use it until it restarts.
  func awaitingRestart(_ grant: DataGrant) async -> Bool
}

/// Calendars and reminders as EventKit reports them to this process, and asking for them.
///
/// EventKit can keep reporting a process the status it read before the person answered its
/// question: on a real Mac, Reminders allowed at 23:11 read "not determined" in the same helper
/// until it was a new process, more than an hour later. macOS's own answer to this process's
/// question is the truth for it, so an allowed grant counts at once, unless macOS reports it
/// refused.
final class EventKitGrants: Sendable {
  static let shared = EventKitGrants()

  private let status: @Sendable (EKEntityType) -> EKAuthorizationStatus
  private let requestEvents: @Sendable () async -> Bool
  private let requestReminders: @Sendable () async -> Bool
  /// The grants macOS answered "allowed" to this process's own question.
  private let allowed = OSAllocatedUnfairLock<Set<DataGrant>>(initialState: [])

  init(
    status: @escaping @Sendable (EKEntityType) -> EKAuthorizationStatus = {
      EKEventStore.authorizationStatus(for: $0)
    },
    requestEvents: @escaping @Sendable () async -> Bool = {
      (try? await EKEventStore().requestFullAccessToEvents()) ?? false
    },
    requestReminders: @escaping @Sendable () async -> Bool = {
      (try? await EKEventStore().requestFullAccessToReminders()) ?? false
    }
  ) {
    self.status = status
    self.requestEvents = requestEvents
    self.requestReminders = requestReminders
  }

  func state(_ grant: DataGrant) -> DataGrantState {
    let read = DataGrantReader.state(status(grant == .reminders ? .reminder : .event))
    return read == .requestable && allowed.withLock({ $0.contains(grant) }) ? .granted : read
  }

  func request(_ grant: DataGrant) async {
    if grant == .reminders ? await requestReminders() : await requestEvents() {
      allowed.withLock { _ = $0.insert(grant) }
    }
  }
}

/// The grants as macOS reports them to this process.
///
/// Nothing here runs on the caller's thread for long: Automation and a fresh
/// process's answers are actors of their own, which take what is slow off the
/// main actor, and macOS reports the rest at once.
public struct DataGrantReader: DataGrantReading {
  public static let standard = DataGrantReader()

  private let automation: MessagesAutomation
  private let afterLaunch: GrantsAfterLaunch
  private let thisProcess: @Sendable (DataGrant) -> DataGrantState

  init(
    automation: MessagesAutomation = .shared,
    afterLaunch: GrantsAfterLaunch = .shared,
    thisProcess: @escaping @Sendable (DataGrant) -> DataGrantState = Self.stateInThisProcess
  ) {
    self.automation = automation
    self.afterLaunch = afterLaunch
    self.thisProcess = thisProcess
  }

  public func current() async -> DataGrants {
    async let automation = state(of: .automation)
    async let fullDiskAccess = state(of: .fullDiskAccess)
    return DataGrants(
      automation: await automation,
      calendars: await state(of: .calendars),
      contacts: await state(of: .contacts),
      fullDiskAccess: await fullDiskAccess,
      reminders: await state(of: .reminders)
    )
  }

  public func state(of grant: DataGrant) async -> DataGrantState {
    // Automation is the one macOS answers a running process anew.
    if grant == .automation { return await automation.state() }
    let state = thisProcess(grant)
    if state == .denied { await afterLaunch.look(for: grant) }
    return state
  }

  public func request(_ grant: DataGrant) async -> DataGrants {
    switch grant {
    case .automation:
      _ = await automation.request()
    case .fullDiskAccess:
      // Nothing asks for it: only System Settings grants it.
      break
    case .contacts:
      _ = try? await CNContactStore().requestAccess(for: .contacts)
    case .calendars, .reminders:
      await EventKitGrants.shared.request(grant)
    }
    return await current()
  }

  public func awaitingRestart(_ grant: DataGrant) async -> Bool {
    await afterLaunch.awaitingRestart.contains(grant)
  }

  static func heldByThisProcess() -> Set<DataGrant> {
    Set(DataGrant.allCases.filter { $0 != .automation && stateInThisProcess($0) == .granted })
  }

  /// As macOS settled it for this process, which can be from when it started.
  private static func stateInThisProcess(_ grant: DataGrant) -> DataGrantState {
    switch grant {
    case .automation: return .unknown
    case .fullDiskAccess: return FullDiskAccess.state()
    case .contacts: return state(CNContactStore.authorizationStatus(for: .contacts))
    case .calendars, .reminders: return EventKitGrants.shared.state(grant)
    }
  }

  /// A limited Contacts grant still reads what the person chose to share.
  static func state(_ status: CNAuthorizationStatus) -> DataGrantState {
    switch status {
    case .authorized, .limited: return .granted
    case .notDetermined: return .requestable
    case .denied, .restricted: return .denied
    @unknown default: return .denied
    }
  }

  /// Adding without reading is not enough for an app that also reads, and
  /// asking for full access upgrades it, so it is requestable.
  static func state(_ status: EKAuthorizationStatus) -> DataGrantState {
    switch status {
    case .fullAccess: return .granted
    case .notDetermined, .writeOnly: return .requestable
    case .denied, .restricted: return .denied
    @unknown default: return .denied
    }
  }
}
