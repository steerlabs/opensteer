import Darwin
import Foundation
import MacOSSigning
import OpensteerHelperWire
import XCTest

@testable import MacPluginKit

/// Waits until a test opens it.
actor Gate {
  private var opened = false
  private var reached = false
  private var held: [CheckedContinuation<Void, Never>] = []
  private var arrivals: [CheckedContinuation<Void, Never>] = []

  func hold() async {
    reached = true
    for arrival in arrivals { arrival.resume() }
    arrivals = []
    if !opened { await withCheckedContinuation { held.append($0) } }
  }
  func waitUntilHeld() async {
    if !reached { await withCheckedContinuation { arrivals.append($0) } }
  }
  func open() {
    opened = true
    for waiter in held { waiter.resume() }
    held = []
  }
}

/// The desktop's end of the socket.
@MainActor
final class PluginClient {
  enum Failure: Error { case connect, timeout }

  private var descriptor: Int32
  private var decoder = FrameDecoder(maxBytes: PluginServer.maxFrameBytes)

  init(_ url: URL) throws {
    descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(url.path.utf8)) }
    let result = withUnsafePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    guard result == 0 else { throw Failure.connect }
    _ = fcntl(descriptor, F_SETFL, O_NONBLOCK)
    var one: Int32 = 1
    setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
  }

  func close() {
    if descriptor >= 0 { Darwin.close(descriptor) }
    descriptor = -1
  }

  func request(_ id: Any, _ method: String, _ params: [String: Any] = [:]) throws {
    try send(["jsonrpc": "2.0", "id": id, "method": method, "params": params])
  }

  func call(_ id: Any, _ tool: String, _ arguments: [String: Any] = [:], deadline: Date? = nil)
    throws
  {
    var params: [String: Any] = ["name": tool, "arguments": arguments]
    if let deadline {
      params["_meta"] = ["opensteer/deadline": deadline.timeIntervalSince1970 * 1_000]
    }
    try request(id, "tools/call", params)
  }

  func cancel(_ id: Any) throws {
    try send([
      "jsonrpc": "2.0", "method": "notifications/cancelled", "params": ["requestId": id],
    ])
  }

  func send(_ message: Any) throws {
    let framed = try Frame.encode(
      JSONSerialization.data(withJSONObject: message), maxBytes: PluginServer.maxFrameBytes)
    let written = framed.withUnsafeBytes { Darwin.write(descriptor, $0.baseAddress, $0.count) }
    XCTAssertEqual(written, framed.count)
  }

  /// The next reply, or nil once the app closed the connection.
  func next() async throws -> [String: Any]? {
    let deadline = ContinuousClock.now + .seconds(5)
    while ContinuousClock.now < deadline {
      if let frame = try decoder.next() {
        return try XCTUnwrap(JSONSerialization.jsonObject(with: frame) as? [String: Any])
      }
      var bytes = [UInt8](repeating: 0, count: 65_536)
      let count = Darwin.read(descriptor, &bytes, bytes.count)
      if count > 0 { decoder.append(Data(bytes.prefix(count))) }
      if count == 0 { return nil }
      if count < 0 { try await Task.sleep(for: .milliseconds(2)) }
    }
    throw Failure.timeout
  }
}
