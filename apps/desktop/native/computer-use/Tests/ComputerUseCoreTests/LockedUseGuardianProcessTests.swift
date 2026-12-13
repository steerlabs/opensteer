import Darwin
import Foundation
import XCTest

@testable import ComputerUseCore
@testable import LockedUseCore

final class LockedUseGuardianProcessTests: XCTestCase {
  func testControlLossBeforeStartExitsWithoutEnteringRelockRecovery() {
    XCTAssertEqual(LockedUseGuardianControlPolicy.interruption(started: false), .exit)
    XCTAssertEqual(LockedUseGuardianControlPolicy.interruption(started: true), .relock)
  }

  func testChannelCancellationOwnsDescriptorAndClosesItExactlyOnce() throws {
    for _ in 0..<64 {
      var pair: [Int32] = [-1, -1]
      XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair), 0)
      let closed = DispatchSemaphore(value: 0)
      let callbacks = CallbackCounter()

      LockedUseGuardianProcess.closeChannelForTesting(descriptor: pair[0]) { descriptor in
        callbacks.record(descriptor)
        closed.signal()
      }

      XCTAssertEqual(closed.wait(timeout: .now() + 1), .success)
      XCTAssertEqual(callbacks.values, [pair[0]])
      errno = 0
      XCTAssertEqual(fcntl(pair[0], F_GETFD), -1)
      XCTAssertEqual(errno, EBADF)

      var byte: UInt8 = 0
      XCTAssertEqual(Darwin.read(pair[1], &byte, 1), 0)
      Darwin.close(pair[1])
    }
  }

  func testAClosedChannelCannotLaterCloseAReusedDescriptor() throws {
    var original: [Int32] = [-1, -1]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &original), 0)
    let descriptor = original[0]
    let closed = DispatchSemaphore(value: 0)

    LockedUseGuardianProcess.closeChannelForTesting(descriptor: descriptor) { _ in
      closed.signal()
    }
    XCTAssertEqual(closed.wait(timeout: .now() + 1), .success)
    Darwin.close(original[1])

    var replacement: [Int32] = [-1, -1]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &replacement), 0)
    let replacementPeer: Int32
    if replacement[0] == descriptor {
      replacementPeer = replacement[1]
    } else if replacement[1] == descriptor {
      replacementPeer = replacement[0]
    } else {
      XCTAssertEqual(dup2(replacement[0], descriptor), descriptor)
      Darwin.close(replacement[0])
      replacementPeer = replacement[1]
    }

    var sent: UInt8 = 0xA5
    XCTAssertEqual(Darwin.write(replacementPeer, &sent, 1), 1)
    var received: UInt8 = 0
    XCTAssertEqual(Darwin.read(descriptor, &received, 1), 1)
    XCTAssertEqual(received, sent)

    Darwin.close(descriptor)
    Darwin.close(replacementPeer)
  }

  func testPeerVerificationAndChannelCloseShareOneDescriptorLifetime() throws {
    var pair: [Int32] = [-1, -1]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair), 0)
    let verificationStarted = DispatchSemaphore(value: 0)
    let closeReturned = DispatchSemaphore(value: 0)
    let descriptorClosed = DispatchSemaphore(value: 0)

    let verified = try LockedUseGuardianProcess.verifyChannelForTesting(
      descriptor: pair[0],
      arrangeClose: { close in
        DispatchQueue.global(qos: .userInitiated).async {
          verificationStarted.wait()
          close()
          closeReturned.signal()
        }
      },
      verifier: { descriptor in
        verificationStarted.signal()
        XCTAssertEqual(closeReturned.wait(timeout: .now() + 0.05), .timedOut)
        return fcntl(descriptor, F_GETFD) >= 0
      },
      onDescriptorClosed: { _ in descriptorClosed.signal() })

    XCTAssertTrue(verified)
    XCTAssertEqual(closeReturned.wait(timeout: .now() + 1), .success)
    XCTAssertEqual(descriptorClosed.wait(timeout: .now() + 1), .success)
    errno = 0
    XCTAssertEqual(fcntl(pair[0], F_GETFD), -1)
    XCTAssertEqual(errno, EBADF)
    Darwin.close(pair[1])
  }

  func testPeerVerificationRefusesAChannelThatAlreadyClosed() throws {
    var pair: [Int32] = [-1, -1]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair), 0)
    let descriptorClosed = DispatchSemaphore(value: 0)
    let verifierCalled = CallbackCounter()

    XCTAssertThrowsError(
      try LockedUseGuardianProcess.verifyChannelForTesting(
        descriptor: pair[0],
        arrangeClose: { close in close() },
        verifier: { descriptor in
          verifierCalled.record(descriptor)
          return true
        },
        onDescriptorClosed: { _ in descriptorClosed.signal() }))

    XCTAssertTrue(verifierCalled.values.isEmpty)
    XCTAssertEqual(descriptorClosed.wait(timeout: .now() + 1), .success)
    Darwin.close(pair[1])
  }

  func testLaunchFailureUsesEmergencyRelockAndDoesNotWedgeCoordinator() async throws {
    let session = LockedUseConsoleSession(userID: 501, loginID: 71)
    let requests = LockRequestCounter()
    let guardian = LockedUseGuardianProcess(
      executable: URL(fileURLWithPath: "/nonexistent/opensteer-locked-use-guardian"),
      requirement: "anchor apple",
      console: FixedLockedConsole(session: session),
      requestLock: { requests.record() })
    let coordinator = LockedUseCoordinator(guardian: guardian)

    await coordinator.setPolicy(.enabled)
    await coordinator.setServiceAvailable(true)
    await coordinator.consoleUnlockedByPerson(in: session)
    await coordinator.consoleLocked(session)

    do {
      _ = try await coordinator.beginTurn(
        LockedUseTurn(runID: "run", turnID: "turn"), in: session)
      XCTFail("A missing guardian executable must fail startup.")
    } catch let error as LockedUseError {
      XCTAssertEqual(error, .guardianStartFailed)
    }

    let status = await coordinator.status
    XCTAssertEqual(status.phase, .idle)
    XCTAssertEqual(status.suppression, .guardianLost)
    XCTAssertEqual(requests.count, 1)
  }
}

private final class CallbackCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var recorded: [Int32] = []

  var values: [Int32] { lock.withLock { recorded } }
  func record(_ descriptor: Int32) { lock.withLock { recorded.append(descriptor) } }
}

private struct FixedLockedConsole: LockedUseConsoleObserving {
  let session: LockedUseConsoleSession
  func snapshot() -> LockedUseConsoleState { .locked(session) }
}

private final class LockRequestCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var value = 0

  var count: Int { lock.withLock { value } }
  func record() { lock.withLock { value += 1 } }
}
