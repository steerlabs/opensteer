@preconcurrency import AppKit
import CoreServices
import Foundation
import MacPluginKit

/// How macOS answers about this app's Automation of Messages. `MessagesApp`
/// is the real one; tests drive their own.
protocol AutomationTarget: Sendable {
  func isRunning() -> Bool
  func launch(activating: Bool) async
  /// macOS answers synchronously. Asked with `ask`, the call waits for as long
  /// as the person takes over macOS's question, and while that question is on
  /// screen macOS holds every other answer about the same pair too.
  func determine(ask: Bool) -> PermissionState
}

/// This app's Automation permission for Messages, which macOS keeps per app it
/// sends Apple events to and reports only while that app runs.
///
/// One per process, because the question macOS shows is one per process:
/// while it is on screen the answer is plainly not given yet, so nothing here
/// asks macOS anything until the person has answered, and a second request
/// waits for the same answer rather than asking again. Every call into macOS
/// leaves the caller's thread (`Blocking`), so the main actor never waits on
/// the person.
actor MessagesAutomation: PluginPermission {
  static let name = "automation"
  static let sentence =
    "Sending in Messages needs Automation of Messages in macOS for Opensteer Messages."
  nonisolated var name: String { Self.name }
  nonisolated var sentence: String { Self.sentence }

  private let target: any AutomationTarget
  /// A file that is there while macOS last said this app may: macOS says
  /// nothing once Messages is closed, and the next process of this app has to
  /// know too.
  private let allowed: URL
  private let checkTimeout: TimeInterval
  private let settleAttempts: Int
  private let settleInterval: UInt64
  /// macOS's question, while the person has it on screen.
  private var question: Task<PermissionState, Never>?
  /// A request under way, which another request joins.
  private var requesting: Task<PermissionState, Never>?
  /// The one check under way that does not ask, and its answer bounded by
  /// `checkTimeout`, which every read meanwhile shares: a check macOS holds
  /// never collects a waiter per read.
  private var checking: (id: UInt64, answer: Task<PermissionState, Never>)?
  private var checks: UInt64 = 0

  /// `checkTimeout` bounds a check macOS is holding for a question this
  /// app did not put up: the answer is `unknown`, and the check goes on
  /// for whoever reads next.
  init(
    target: any AutomationTarget,
    allowed: URL,
    checkTimeout: TimeInterval = 2,
    settleAttempts: Int = 50,
    settleInterval: UInt64 = 100_000_000
  ) {
    self.target = target
    self.allowed = allowed
    self.checkTimeout = checkTimeout
    self.settleAttempts = settleAttempts
    self.settleInterval = settleInterval
  }

  /// Never prompts and never starts Messages: `unknown` while it is not
  /// running, since macOS answers only for an app that is, and `requestable`
  /// while the person is being asked.
  func state() async -> PermissionState {
    if question != nil { return .requestable }
    guard target.isRunning() else { return .unknown }
    return await check()
  }

  /// Throws unless Messages may be asked something now, found without asking
  /// the person. `polling`: nobody asked for it, the chat channel only looks.
  func allowSending(polling: Bool = false) async throws {
    switch await stateForSending(polling: polling) {
    case .granted: return
    case .requestable, .denied: throw refusal
    case .unknown: throw HelperError(.failed, "Messages could not be reached.")
    }
  }

  /// The definite answer a send needs, without asking the person: Messages
  /// is started out of sight when it is not running, as sending would start
  /// it anyway, until macOS can answer. A poll starts it only where macOS last
  /// allowed this app: anywhere else Messages would open for nothing, and
  /// again each time the person quits it.
  func stateForSending(polling: Bool = false) async -> PermissionState {
    let current = await state()
    guard current == .unknown else { return current }
    if polling, access(allowed.path, F_OK) != 0 { return .requestable }
    await target.launch(activating: false)
    return await settled()
  }

  /// The person at this Mac asked: Messages comes forward, so macOS's
  /// question names an app they can see, and macOS asks if it has not.
  func request() async {
    if let requesting {
      _ = await requesting.value
      return
    }
    let task = Task { await self.ask() }
    requesting = task
    _ = await task.value
    requesting = nil
  }

  private func ask() async -> PermissionState {
    await target.launch(activating: true)
    let before = await settled()
    // Asked before, or Messages never came up: there is nothing to ask.
    guard before == .requestable else { return before }
    let target = self.target
    let question = Task { await Blocking.run { target.determine(ask: true) } }
    self.question = question
    let answer = await question.value
    self.question = nil
    remember(answer)
    return answer
  }

  /// A just-started Messages takes a moment to answer Apple events.
  private func settled() async -> PermissionState {
    for _ in 0..<settleAttempts {
      let current = await state()
      if current != .unknown { return current }
      try? await Task.sleep(nanoseconds: settleInterval)
    }
    return .unknown
  }

  private func check() async -> PermissionState {
    if let checking { return await checking.answer.value }
    checks += 1
    let id = checks
    let target = self.target
    let timeout = checkTimeout
    // The check ends before its answer is given, so a read that starts after
    // an answer asks macOS again: the person may have answered or switched it
    // since. Ended separately, a read could still join the finished check.
    let call = Task { [weak self] in
      let state = await Blocking.run { target.determine(ask: false) }
      await self?.finishCheck(id, state)
      return state
    }
    let answer = Task { await Blocking.first(call, orAfter: timeout, otherwise: .unknown) }
    checking = (id, answer)
    return await answer.value
  }

  private func finishCheck(_ id: UInt64, _ state: PermissionState) {
    remember(state)
    if checking?.id == id { checking = nil }
  }

  private func remember(_ state: PermissionState) {
    switch state {
    case .granted:
      let file = open(allowed.path, O_WRONLY | O_CREAT | O_NOFOLLOW_ANY | O_CLOEXEC, 0o600)
      if file >= 0 { close(file) }
    case .requestable, .denied: unlink(allowed.path)
    case .unknown: break
    }
  }
}

/// Messages, as macOS reports it.
struct MessagesApp: AutomationTarget {
  static let bundleIdentifier = "com.apple.MobileSMS"

  func isRunning() -> Bool {
    !NSRunningApplication.runningApplications(withBundleIdentifier: Self.bundleIdentifier).isEmpty
  }

  func launch(activating: Bool) async {
    await Self.open(activating: activating)
  }

  @MainActor
  private static func open(activating: Bool) async {
    guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleIdentifier)
    else { return }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = activating
    configuration.hides = !activating
    configuration.addsToRecentItems = false
    _ = try? await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
  }

  func determine(ask: Bool) -> PermissionState {
    let target = NSAppleEventDescriptor(bundleIdentifier: Self.bundleIdentifier)
    guard let descriptor = target.aeDesc else { return .unknown }
    let wildcard = AEEventClass(0x2a2a_2a2a)
    switch AEDeterminePermissionToAutomateTarget(descriptor, wildcard, wildcard, ask) {
    case noErr: return .granted
    case OSStatus(errAEEventWouldRequireUserConsent): return .requestable
    case OSStatus(errAEEventNotPermitted): return .denied
    default: return .unknown
    }
  }
}

/// Calls macOS may hold for as long as a person takes, run where waiting
/// costs nothing else: never on the main actor, never on Swift's cooperative
/// pool, whose few threads every other task in the app shares.
enum Blocking {
  private static let queue = DispatchQueue(
    label: "com.opensteer.plugin.apple-messages.blocking", qos: .userInitiated, attributes: .concurrent)

  static func run<Value: Sendable>(_ work: @escaping @Sendable () -> Value) async -> Value {
    await withCheckedContinuation { continuation in
      queue.async { continuation.resume(returning: work()) }
    }
  }

  /// The task's answer, or `fallback` once `seconds` pass, whichever comes
  /// first. The task itself carries on.
  static func first<Value: Sendable>(
    _ task: Task<Value, Never>, orAfter seconds: TimeInterval, otherwise fallback: Value
  ) async -> Value {
    await withCheckedContinuation { continuation in
      let once = ResumeOnce(continuation)
      Task { once.resume(await task.value) }
      Task {
        try? await Task.sleep(nanoseconds: UInt64(max(0, seconds) * 1_000_000_000))
        once.resume(fallback)
      }
    }
  }
}

private final class ResumeOnce<Value: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Value, Never>?

  init(_ continuation: CheckedContinuation<Value, Never>) {
    self.continuation = continuation
  }

  func resume(_ value: Value) {
    let waiting = lock.withLock { () -> CheckedContinuation<Value, Never>? in
      defer { continuation = nil }
      return continuation
    }
    waiting?.resume(returning: value)
  }
}
