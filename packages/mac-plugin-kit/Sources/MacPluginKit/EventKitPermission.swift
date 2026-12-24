@preconcurrency import EventKit
import Foundation
import os

/// Calendars or reminders.
///
/// EventKit can keep telling a process the status it read before the person answered its question:
/// on a real Mac, Reminders allowed at 23:11 read "not determined" in the same process more than
/// an hour later. macOS's answer to this process's own question is the truth for it, so an allowed
/// one counts at once, unless macOS reports it refused.
public final class EventKitPermission: PluginPermission {
  public let name: String
  public let sentence: String
  private let status: @Sendable () -> EKAuthorizationStatus
  private let ask: @Sendable () async -> Bool
  private let allowed = OSAllocatedUnfairLock(initialState: false)

  public convenience init(_ kind: EKEntityType, sentence: String) {
    let reminders = kind == .reminder
    self.init(
      name: reminders ? "reminders" : "calendars", sentence: sentence,
      status: { EKEventStore.authorizationStatus(for: kind) },
      ask: {
        let store = EKEventStore()
        let answer = reminders
          ? try? await store.requestFullAccessToReminders()
          : try? await store.requestFullAccessToEvents()
        return answer ?? false
      })
  }

  init(
    name: String, sentence: String, status: @escaping @Sendable () -> EKAuthorizationStatus,
    ask: @escaping @Sendable () async -> Bool
  ) {
    self.name = name
    self.sentence = sentence
    self.status = status
    self.ask = ask
  }

  public func state() async -> PermissionState {
    let read = Self.state(status())
    return read == .requestable && allowed.withLock({ $0 }) ? .granted : read
  }

  public func request() async {
    if await ask() { allowed.withLock { $0 = true } }
  }

  /// Adding without reading is not enough for a plugin that also reads, and asking for full access
  /// upgrades it, so it is requestable.
  static func state(_ status: EKAuthorizationStatus) -> PermissionState {
    switch status {
    case .fullAccess: return .granted
    case .notDetermined, .writeOnly: return .requestable
    case .denied, .restricted: return .denied
    @unknown default: return .denied
    }
  }
}
