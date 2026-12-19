import Darwin
import Foundation
import XCTest

@testable import MacOSSigning

final class IPCServerStopTests: XCTestCase {
  @MainActor
  private final class Flood: IPCServerDelegate {
    func connectionOpened(_ connection: IPCConnection) {
      connection.send(Data(repeating: 7, count: Frame.maxBytes))
      opened?()
    }
    func connection(_ connection: IPCConnection, received frame: Data) {}
    func connectionClosed(_ connection: IPCConnection) {}
    var opened: (() -> Void)?
  }

  /// A desktop that stopped reading holds up a helper on its way out only so long.
  @MainActor
  func testStoppingWaitsOnlySoLongForAPeerThatDoesNotRead() async throws {
    let url = URL(fileURLWithPath: "/private/tmp/stop-\(UUID().uuidString.prefix(8)).sock")
    let flood = Flood()
    let sent = expectation(description: "the answer is queued")
    flood.opened = { sent.fulfill() }
    let server = IPCServer(
      socketURL: url, verifier: PeerVerifier(rule: .sameUser), delegate: flood)
    try server.start()

    let client = socket(AF_UNIX, SOCK_STREAM, 0)
    defer { Darwin.close(client) }
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(url.path.utf8)) }
    let connected = withUnsafePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.connect(client, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    XCTAssertEqual(connected, 0)
    await fulfillment(of: [sent], timeout: 5)

    let began = ContinuousClock.now
    server.stop(writing: 0.3)
    let waited = ContinuousClock.now - began
    XCTAssertGreaterThan(waited, .milliseconds(250))
    XCTAssertLessThan(waited, .seconds(3))
  }
}
