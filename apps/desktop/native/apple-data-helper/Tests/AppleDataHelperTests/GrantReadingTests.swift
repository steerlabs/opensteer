import Foundation
import XCTest

import OpensteerAppleData

@testable import AppleDataHelperKit

/// Every way reading a macOS grant could hold the helper up or ask the person
/// twice, written before the code that reads them.
///
/// macOS answers grant questions synchronously, and while it shows the
/// person a question about Messages it holds every other question about the
/// same pair until the person answers. A helper that asks on its main thread
/// stops answering anything at all for as long as the question is open.
final class GrantReadingTests: XCTestCase {
  // MARK: - Automation of Messages

  func testStatusAnswersAtOnceWhileMacOSIsAskingThePerson() async {
    let messages = FakeMessagesApp(running: true)
    let automation = MessagesAutomation(target: messages)
    let asking = Task { await automation.request() }
    await messages.waitUntilAsking()

    let started = Date()
    let state = await automation.state()
    XCTAssertEqual(state, .requestable)
    XCTAssertLessThan(Date().timeIntervalSince(started), 0.5)
    XCTAssertEqual(messages.checksWhileAsking, 0, "a status read must not wait on the question")

    messages.personAnswers(.granted)
    let answered = await asking.value
    XCTAssertEqual(answered, .granted)
    let after = await automation.state()
    XCTAssertEqual(after, .granted)
  }

  func testTwoRequestsAskMacOSOnce() async {
    let messages = FakeMessagesApp(running: true)
    let automation = MessagesAutomation(target: messages)
    let first = Task { await automation.request() }
    await messages.waitUntilAsking()
    let second = Task { await automation.request() }
    try? await Task.sleep(nanoseconds: 50_000_000)
    messages.personAnswers(.denied)
    let answers = await [first.value, second.value]
    XCTAssertEqual(answers, [.denied, .denied])
    XCTAssertEqual(messages.asks, 1)
  }

  func testARequestForAnAnsweredGrantNeverAsks() async {
    for answer in [DataGrantState.granted, .denied] {
      let messages = FakeMessagesApp(running: true, answer: answer)
      let automation = MessagesAutomation(target: messages)
      let state = await automation.request()
      XCTAssertEqual(state, answer)
      XCTAssertEqual(messages.asks, 0)
    }
  }

  func testARequestWhenMessagesCannotStartAsksNothing() async {
    let messages = FakeMessagesApp(running: false, starts: false)
    let automation = MessagesAutomation(target: messages, settleAttempts: 3, settleInterval: 1_000_000)
    let state = await automation.request()
    XCTAssertEqual(state, .unknown)
    XCTAssertEqual(messages.asks, 0)
  }

  func testASendWhileThePersonIsBeingAskedIsRefusedWithoutAsking() async {
    let messages = FakeMessagesApp(running: true)
    let automation = MessagesAutomation(target: messages)
    let asking = Task { await automation.request() }
    await messages.waitUntilAsking()
    let sending = await automation.stateForSending()
    XCTAssertEqual(sending, .requestable)
    XCTAssertEqual(messages.asks, 1)
    messages.personAnswers(.granted)
    _ = await asking.value
  }

  /// Another process's question about Messages can hold macOS's answer too.
  /// The read gives up in time, and reads meanwhile share the one waiting.
  func testAStatusMacOSHoldsAnswersUnknownInTimeWithoutPilingUp() async {
    let messages = FakeMessagesApp(running: true, stallChecks: true)
    let automation = MessagesAutomation(target: messages, checkTimeout: 0.2)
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
    let automation = MessagesAutomation(target: messages)
    for round in 0..<1000 {
      let answer: DataGrantState = round.isMultiple(of: 2) ? .granted : .denied
      messages.personSwitches(to: answer)
      let state = await automation.state()
      guard state == answer else {
        return XCTFail("Round \(round) read \(state) after macOS answered \(answer)")
      }
    }
  }

  func testStatusWhileMessagesIsClosedIsUnknownAndAsksNothing() async {
    let messages = FakeMessagesApp(running: false)
    let automation = MessagesAutomation(target: messages)
    let state = await automation.state()
    XCTAssertEqual(state, .unknown)
    XCTAssertEqual(messages.checks, 0)
  }

  // MARK: - Grants given after launch

  func testWhatThisProcessHoldsNeverStartsAnother() async {
    for own in [DataGrantState.granted, .requestable, .unknown] {
      let fresh = FakeFreshGrants([.calendars])
      let grants = GrantsAfterLaunch(fresh: fresh.read)
      let reader = DataGrantReader(afterLaunch: grants, thisProcess: { _ in own })
      let state = await reader.state(of: .calendars)
      XCTAssertEqual(state, own)
      XCTAssertEqual(fresh.reads, 0)
      let waiting = await reader.awaitingRestart(.calendars)
      XCTAssertFalse(waiting)
    }
  }

  /// The person switched it on after this process started: macOS applies it
  /// to a process only from its next launch. The helper asks once to be
  /// restarted, and until it has, the grant reads as this process has it, so
  /// nothing reports success before a read can succeed — however many reads
  /// race to find it.
  func testGrantsGivenAfterLaunchAskOnceForARestartAndReadDeniedUntilThen() async {
    let given: Set<DataGrant> = [.calendars, .contacts, .fullDiskAccess, .reminders]
    let fresh = FakeFreshGrants(given)
    let grants = GrantsAfterLaunch(fresh: fresh.read)
    let reader = DataGrantReader(afterLaunch: grants, thisProcess: { _ in .denied })
    let restarts = Counter()
    await grants.whenFound { restarts.increment() }
    await withTaskGroup(of: DataGrantState.self) { group in
      for grant in Array(given) + Array(given) { group.addTask { await reader.state(of: grant) } }
      for await state in group { XCTAssertEqual(state, .denied) }
    }
    for grant in given {
      let waiting = await reader.awaitingRestart(grant)
      XCTAssertTrue(waiting, grant.rawValue)
    }
    XCTAssertEqual(restarts.value, 1)
    XCTAssertEqual(fresh.reads, 1)
  }

  func testOneStillOffIsDeniedAndLookedForAtMostOncePerInterval() async {
    let fresh = FakeFreshGrants([.reminders])
    let clock = TestClock()
    let grants = GrantsAfterLaunch(fresh: fresh.read, interval: 1, now: { clock.now })
    let reader = DataGrantReader(afterLaunch: grants, thisProcess: { _ in .denied })
    for _ in 0..<5 {
      let state = await reader.state(of: .fullDiskAccess)
      XCTAssertEqual(state, .denied)
    }
    let waiting = await reader.awaitingRestart(.fullDiskAccess)
    XCTAssertFalse(waiting)
    XCTAssertEqual(fresh.reads, 1)
    clock.advance(1.1)
    _ = await reader.state(of: .fullDiskAccess)
    XCTAssertEqual(fresh.reads, 2)
  }
}

// MARK: - Fakes

/// Messages as macOS reports it: `determine(ask: true)` blocks, as the real
/// call does, until the test answers for the person.
final class FakeMessagesApp: AutomationTarget, @unchecked Sendable {
  private let lock = NSLock()
  private var running: Bool
  private let starts: Bool
  private var answer: DataGrantState
  private var personAnswer: DataGrantState = .granted
  private var asking = false
  private var askCount = 0
  private var checkCount = 0
  private var checksDuringAsk = 0
  private let stallChecks: Bool
  private let askGate = DispatchSemaphore(value: 0)
  private let askEntered = DispatchSemaphore(value: 0)
  private let checkGate = DispatchSemaphore(value: 0)

  init(
    running: Bool, starts: Bool = true, answer: DataGrantState = .requestable,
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

  func launch(activating: Bool) async {
    lock.withLock { if starts { running = true } }
  }

  func determine(ask: Bool) -> DataGrantState {
    if ask {
      let current = lock.withLock { () -> DataGrantState in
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

  func personAnswers(_ state: DataGrantState) {
    lock.withLock { personAnswer = state }
    askGate.signal()
  }

  /// The person flips the helper's switch for Messages in System Settings.
  func personSwitches(to state: DataGrantState) {
    lock.withLock { answer = state }
  }

  func releaseChecks() {
    for _ in 0..<8 { checkGate.signal() }
  }
}

final class FakeFreshGrants: @unchecked Sendable {
  private let lock = NSLock()
  private let held: Set<DataGrant>
  private var count = 0

  init(_ held: Set<DataGrant>) { self.held = held }

  var reads: Int { lock.withLock { count } }

  @Sendable func read() async -> Set<DataGrant> {
    lock.withLock {
      count += 1
      return held
    }
  }
}

final class Counter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  var value: Int { lock.withLock { count } }
  func increment() { lock.withLock { count += 1 } }
}

final class TestClock: @unchecked Sendable {
  private let lock = NSLock()
  private var current = Date(timeIntervalSince1970: 1_000_000)
  var now: Date { lock.withLock { current } }
  func advance(_ seconds: TimeInterval) { lock.withLock { current += seconds } }
}
