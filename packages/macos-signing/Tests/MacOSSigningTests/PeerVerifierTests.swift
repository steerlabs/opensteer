import Darwin
import Security
import XCTest

@testable import MacOSSigning

final class PeerVerifierTests: XCTestCase {
  /// This process is the peer on both ends, so its own requirement is the one it satisfies.
  private func ownRequirement() throws -> PeerRule {
    var code: SecCode?
    XCTAssertEqual(SecCodeCopySelf([], &code), errSecSuccess)
    var file: SecStaticCode?
    XCTAssertEqual(SecCodeCopyStaticCode(try XCTUnwrap(code), [], &file), errSecSuccess)
    var requirement: SecRequirement?
    XCTAssertEqual(
      SecCodeCopyDesignatedRequirement(try XCTUnwrap(file), [], &requirement), errSecSuccess)
    var text: CFString?
    XCTAssertEqual(
      SecRequirementCopyString(try XCTUnwrap(requirement), [], &text), errSecSuccess)
    return .codeRequirement(try XCTUnwrap(text) as String)
  }

  private func verify(_ rule: PeerRule, user: uid_t?) -> Bool {
    var descriptors: [Int32] = [-1, -1]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &descriptors), 0)
    defer { descriptors.forEach { close($0) } }
    return PeerVerifier(rule: rule, user: user).verify(fileDescriptor: descriptors[0])
  }

  func testTheRightCodeIsRefusedWhenAnotherUserRunsIt() throws {
    let satisfied = try ownRequirement()
    XCTAssertTrue(verify(satisfied, user: getuid()))
    XCTAssertFalse(verify(satisfied, user: getuid() + 1))
    XCTAssertFalse(verify(.sameUser, user: getuid() + 1))
  }

  func testThisUsersOtherCodeIsRefused() {
    XCTAssertFalse(verify(.codeRequirement(#"identifier "com.opensteer.opensteer""#), user: getuid()))
    XCTAssertFalse(verify(.codeRequirement("not a requirement"), user: getuid()))
    XCTAssertTrue(verify(.sameUser, user: getuid()))
  }

  /// SecurityAgent, which macOS runs as a user of its own.
  func testAPartOfMacOSIsKnownByItsCodeAlone() throws {
    XCTAssertTrue(verify(try ownRequirement(), user: nil))
    XCTAssertFalse(verify(.codeRequirement(#"identifier "com.opensteer.opensteer""#), user: nil))
    XCTAssertFalse(verify(.sameUser, user: nil), "nobody is nobody's own user")
  }
}
