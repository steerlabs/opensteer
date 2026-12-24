import Foundation
import XCTest

import MacPluginKit
import OpensteerAppleData

@testable import AppleMessagesKit

/// Every way reading Messages' Automation could hold the app up or ask the person twice.
///
/// macOS answers synchronously, and while it shows the person a question about Messages it holds
/// every other question about the same pair until the person answers. An app that asks on its main
/// thread stops answering anything at all for as long as the question is open.
final class MessagesAutomationTests: XCTestCase {
  private let allowed = FileManager.default.temporaryDirectory.resolvingLinks()
    .appendingPathComponent("automation-allowed-\(UUID().uuidString)")

  override func tearDown() {
    try? FileManager.default.removeItem(at: allowed)
  }

  /// What the chat channel, or a send, hears instead of going on.
  private func refusal(_ automation: MessagesAutomation, polling: Bool) async -> HelperError? {
    do {
      try await automation.allowSending(polling: polling)
      return nil
    } catch {
      return error as? HelperError
    }
  }

  func testStatusAnswersAtOnceWhileMacOSIsAskingThePerson() async {
    let messages = FakeMessagesApp(running: true)
    let automation = MessagesAutomation(target: messages, allowed: allowed)
    let asking = Task { await automation.request() }
    await messages.waitUntilAsking()

    let started = Date()
    let state = await automation.state()
    XCTAssertEqual(state, .requestable)
    XCTAssertLessThan(Date().timeIntervalSince(started), 0.5)
    XCTAssertEqual(messages.checksWhileAsking, 0, "a status read must not wait on the question")

    messages.personAnswers(.granted)
    await asking.value
    let after = await automation.state()
    XCTAssertEqual(after, .granted)
  }

  func testTwoRequestsAskMacOSOnce() async {
    let messages = FakeMessagesApp(running: true)
    let automation = MessagesAutomation(target: messages, allowed: allowed)
    let first = Task { await automation.request() }
    await messages.waitUntilAsking()
    let second = Task { await automation.request() }
    try? await Task.sleep(nanoseconds: 50_000_000)
    messages.personAnswers(.denied)
    await first.value
    await second.value
    let state = await automation.state()
    XCTAssertEqual(state, .denied)
    XCTAssertEqual(messages.asks, 1)
  }

  func testARequestForAnAnsweredGrantNeverAsks() async {
    for answer in [PermissionState.granted, .denied] {
      let messages = FakeMessagesApp(running: true, answer: answer)
      let automation = MessagesAutomation(target: messages, allowed: allowed)
      await automation.request()
      let state = await automation.state()
      XCTAssertEqual(state, answer)
      XCTAssertEqual(messages.asks, 0)
    }
  }

  func testARequestWhenMessagesCannotStartAsksNothing() async {
    let messages = FakeMessagesApp(running: false, starts: false)
    let automation = MessagesAutomation(
      target: messages, allowed: allowed, settleAttempts: 3, settleInterval: 1_000_000)
    await automation.request()
    let state = await automation.state()
    XCTAssertEqual(state, .unknown)
    XCTAssertEqual(messages.asks, 0)
  }

  func testASendWhileThePersonIsBeingAskedIsRefusedWithoutAsking() async {
    let messages = FakeMessagesApp(running: true)
    let automation = MessagesAutomation(target: messages, allowed: allowed)
    let asking = Task { await automation.request() }
    await messages.waitUntilAsking()
    let sending = await automation.stateForSending()
    XCTAssertEqual(sending, .requestable)
    XCTAssertEqual(messages.asks, 1)
    messages.personAnswers(.granted)
    await asking.value
  }

  /// Another process's question about Messages can hold macOS's answer too.
  /// The read gives up in time, and reads meanwhile share the one waiting.
  func testAStatusMacOSHoldsAnswersUnknownInTimeWithoutPilingUp() async {
    let messages = FakeMessagesApp(running: true, stallChecks: true)
    let automation = MessagesAutomation(target: messages, allowed: allowed, checkTimeout: 0.2)
    let started = Date()
    async let first = automation.state()
    async let second = automation.state()
    let states = await [first, second]
    XCTAssertEqual(states, [.unknown, .unknown])
    XCTAssertLessThan(Date().timeIntervalSince(started), 1)
    // Reads after the timeout share its answer at once, still one call.
    let later = Date()
    for _ in 0..<20 {
      let state = await automation.state()
      XCTAssertEqual(state, .unknown)
    }
    XCTAssertLessThan(Date().timeIntervalSince(later), 0.2)
    XCTAssertEqual(messages.checks, 1)
    messages.releaseChecks()
  }

  /// A read that starts after a check has answered asks macOS again: the
  /// person may have answered or switched it in between. Joining the finished
  /// check read `requestable` after the person allowed it (gate c46, load 100).
  func testAReadAfterACheckHasAnsweredSeesTheNewAnswer() async {
    let messages = FakeMessagesApp(running: true)
    let automation = MessagesAutomation(target: messages, allowed: allowed)
    for round in 0..<1000 {
      let answer: PermissionState = round.isMultiple(of: 2) ? .granted : .denied
      messages.personSwitches(to: answer)
      let state = await automation.state()
      guard state == answer else {
        return XCTFail("Round \(round) read \(state) after macOS answered \(answer)")
      }
    }
  }

  func testStatusWhileMessagesIsClosedIsUnknownAndAsksNothing() async {
    let messages = FakeMessagesApp(running: false)
    let automation = MessagesAutomation(target: messages, allowed: allowed)
    let state = await automation.state()
    XCTAssertEqual(state, .unknown)
    XCTAssertEqual(messages.checks, 0)
  }

  // MARK: - What may start Messages

  /// The channel polls for as long as the chat is connected, so Messages would open again each time
  /// the person quits it, with no question from macOS to say why.
  func testAPollNeverStartsMessagesWhereAutomationWasNeverAllowed() async {
    let messages = FakeMessagesApp(running: false)
    let automation = MessagesAutomation(target: messages, allowed: allowed)
    for _ in 0..<3 {
      let refused = await refusal(automation, polling: true)
      XCTAssertEqual(refused, automation.refusal)
    }
    // The person opens Messages themselves, and quits it again.
    messages.opens()
    let whileOpen = await refusal(automation, polling: true)
    XCTAssertEqual(whileOpen, automation.refusal)
    messages.quits()
    let after = await refusal(automation, polling: true)
    XCTAssertEqual(after, automation.refusal)
    XCTAssertEqual(messages.launches, [])
    XCTAssertEqual(messages.asks, 0)
  }

  func testWhereItIsAllowedAPollStartsMessagesOutOfSight() async {
    let messages = FakeMessagesApp(running: true, answer: .granted)
    let first = await refusal(MessagesAutomation(target: messages, allowed: allowed), polling: true)
    XCTAssertNil(first)
    messages.quits()
    // This app leaves when it is idle, so the one that polls next is another process.
    let next = MessagesAutomation(target: messages, allowed: allowed)
    let second = await refusal(next, polling: true)
    XCTAssertNil(second)
    XCTAssertEqual(messages.launches, [.hidden])
  }

  func testASendAndThePersonsOwnAllowMayStartMessages() async {
    let messages = FakeMessagesApp(running: false)
    let automation = MessagesAutomation(target: messages, allowed: allowed)
    let send = await refusal(automation, polling: false)
    XCTAssertEqual(send, automation.refusal)
    XCTAssertEqual(messages.launches, [.hidden])
    messages.quits()
    let asking = Task { await automation.request() }
    await messages.waitUntilAsking()
    XCTAssertEqual(messages.launches, [.hidden, .inFront])
    messages.personAnswers(.denied)
    await asking.value
    messages.quits()
    let poll = await refusal(automation, polling: true)
    XCTAssertEqual(poll, automation.refusal)
    XCTAssertEqual(messages.launches, [.hidden, .inFront])
  }

  func testTheFirstPollAfterThePersonAllowedItGoesOn() async {
    let messages = FakeMessagesApp(running: false)
    let automation = MessagesAutomation(target: messages, allowed: allowed)
    let before = await refusal(automation, polling: true)
    XCTAssertEqual(before, automation.refusal)
    let asking = Task { await automation.request() }
    await messages.waitUntilAsking()
    let meanwhile = await refusal(automation, polling: true)
    XCTAssertEqual(meanwhile, automation.refusal)
    messages.personAnswers(.granted)
    await asking.value
    // Even where Messages was quit before the poll came.
    messages.quits()
    let after = await refusal(automation, polling: true)
    XCTAssertNil(after)
    XCTAssertEqual(messages.launches, [.inFront, .hidden])
  }

  func testTakenAwayWhileMessagesIsClosedAPollStartsItOnceMoreAndNeverAgain() async {
    // Switched off in System Settings, or forgotten by macOS altogether.
    for taken in [PermissionState.denied, .requestable] {
      let messages = FakeMessagesApp(running: true, answer: .granted)
      let automation = MessagesAutomation(target: messages, allowed: allowed)
      let before = await refusal(automation, polling: true)
      XCTAssertNil(before)
      messages.quits()
      messages.personSwitches(to: taken)
      for _ in 0..<3 {
        let refused = await refusal(automation, polling: true)
        XCTAssertEqual(refused, automation.refusal)
        messages.quits()
      }
      XCTAssertEqual(messages.launches, [.hidden])
    }
  }
}

// MARK: - Fakes

/// Messages as macOS reports it: `determine(ask: true)` blocks, as the real
/// call does, until the test answers for the person.
final class FakeMessagesApp: AutomationTarget, @unchecked Sendable {
  enum Launch { case hidden, inFront }

  private let lock = NSLock()
  private var launched: [Launch] = []
  private var running: Bool
  private let starts: Bool
  private var answer: PermissionState
  private var personAnswer: PermissionState = .granted
  private var asking = false
  private var askCount = 0
  private var checkCount = 0
  private var checksDuringAsk = 0
  private let stallChecks: Bool
  private let askGate = DispatchSemaphore(value: 0)
  private let askEntered = DispatchSemaphore(value: 0)
  private let checkGate = DispatchSemaphore(value: 0)

  init(
    running: Bool, starts: Bool = true, answer: PermissionState = .requestable,
    stallChecks: Bool = false
  ) {
    self.running = running
    self.starts = starts
    self.answer = answer
    self.stallChecks = stallChecks
  }

  var asks: Int { lock.withLock { askCount } }
  var checks: Int { lock.withLock { checkCount } }
  var checksWhileAsking: Int { lock.withLock { checksDuringAsk } }

  func isRunning() -> Bool { lock.withLock { running } }

  /// Each time this app started Messages, or brought it forward.
  var launches: [Launch] { lock.withLock { launched } }

  func launch(activating: Bool) async {
    lock.withLock {
      launched.append(activating ? .inFront : .hidden)
      if starts { running = true }
    }
  }

  /// The person opens and quits Messages themselves.
  func opens() { lock.withLock { running = true } }
  func quits() { lock.withLock { running = false } }

  func determine(ask: Bool) -> PermissionState {
    if ask {
      let current = lock.withLock { () -> PermissionState in
        askCount += 1
        return answer
      }
      guard current == .requestable else { return current }
      lock.withLock { asking = true }
      askEntered.signal()
      askGate.wait()
      return lock.withLock {
        asking = false
        answer = personAnswer
        return answer
      }
    }
    lock.withLock {
      checkCount += 1
      if asking { checksDuringAsk += 1 }
    }
    if stallChecks { checkGate.wait() }
    return lock.withLock { answer }
  }

  func waitUntilAsking() async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      DispatchQueue.global().async {
        self.askEntered.wait()
        continuation.resume()
      }
    }
  }

  func personAnswers(_ state: PermissionState) {
    lock.withLock { personAnswer = state }
    askGate.signal()
  }

  /// The person flips the app's switch for Messages in System Settings.
  func personSwitches(to state: PermissionState) {
    lock.withLock { answer = state }
  }

  func releaseChecks() {
    for _ in 0..<8 { checkGate.signal() }
  }
}
