import XCTest

@testable import LockedUseCore

final class LockedUseAuthorizationRuleTests: XCTestCase {
  private let delegate = LockedUseAuthorizationRule.delegate

  func testRollbackDoesNotOrphanOrReplaceAnotherLoginProvider() throws {
    let original = ["existing-provider", "use-login-window-ui"]
    let proposed = try LockedUseAuthorizationRule.installing(
      before: "use-login-window-ui", in: original)
    func recovery(_ observed: [String]?) -> LockedUseAuthorizationRule.Rollback {
      LockedUseAuthorizationRule.rollback(
        original: original, proposed: proposed, observed: observed)
    }
    XCTAssertEqual(recovery(original), .removeDelegate)
    XCTAssertEqual(recovery(proposed), .restoreOriginal)
    XCTAssertEqual(try LockedUseAuthorizationRule.removing(from: proposed), original)
    XCTAssertEqual(recovery(nil), .keep)
    XCTAssertEqual(recovery(["other-provider"] + proposed), .keep)
    XCTAssertEqual(
      LockedUseAuthorizationRule.rollback(
        original: proposed, proposed: proposed, observed: proposed), .keep)
  }

  func testInstallAndRemovePreserveOtherMechanismsAndOrder() throws {
    let original = ["other:prepare", "owner:anchor", "other:check", "other:check", "other:finish"]
    let installed = try LockedUseAuthorizationRule.installing(before: "owner:anchor", in: original)
    XCTAssertEqual(
      installed,
      ["other:prepare", delegate, "owner:anchor", "other:check", "other:check", "other:finish"])
    XCTAssertEqual(
      try LockedUseAuthorizationRule.installing(before: "owner:anchor", in: installed), installed)
    XCTAssertEqual(try LockedUseAuthorizationRule.removing(from: installed), original)
    XCTAssertEqual(try LockedUseAuthorizationRule.removing(from: original), original)
  }

  func testDuplicateAndMisplacedOwnedMechanismsFailClosedWithExactMatching() throws {
    let similar = ["\(delegate)-legacy", "\(delegate),privileged", delegate.uppercased()]
    let duplicate = [delegate, "start", delegate, "anchor"] + similar + [delegate]
    XCTAssertThrowsError(
      try LockedUseAuthorizationRule.installing(before: "anchor", in: duplicate)
    ) {
      XCTAssertEqual(
        $0 as? LockedUseAuthorizationRule.CompositionError, .duplicateOwnedMechanism)
    }
    XCTAssertThrowsError(try LockedUseAuthorizationRule.removing(from: duplicate)) {
      XCTAssertEqual(
        $0 as? LockedUseAuthorizationRule.CompositionError, .duplicateOwnedMechanism)
    }
    XCTAssertThrowsError(
      try LockedUseAuthorizationRule.installing(
        before: "anchor", in: ["anchor", delegate] + similar)
    ) {
      XCTAssertEqual(
        $0 as? LockedUseAuthorizationRule.CompositionError, .misplacedOwnedMechanism)
    }
    XCTAssertEqual(
      try LockedUseAuthorizationRule.removing(from: similar), similar)
  }

  func testInstallationRequiresExactlyOneIndependentAnchor() throws {
    for anchor in ["missing", "", delegate] {
      XCTAssertThrowsError(
        try LockedUseAuthorizationRule.installing(before: anchor, in: ["", delegate])
      ) {
        XCTAssertEqual($0 as? LockedUseAuthorizationRule.CompositionError, .missingAnchor)
      }
    }
    XCTAssertThrowsError(
      try LockedUseAuthorizationRule.installing(
        before: "anchor", in: ["anchor", delegate, "anchor"])
    ) {
      XCTAssertEqual($0 as? LockedUseAuthorizationRule.CompositionError, .ambiguousAnchor)
    }
    XCTAssertEqual(
      try LockedUseAuthorizationRule.installing(before: "final", in: ["first", "final"]),
      ["first", delegate, "final"])
    XCTAssertEqual(
      LockedUseAuthorizationRule.mechanism, "OpensteerLockedUseAuthorizationPlugin:gate")
    XCTAssertEqual(
      try LockedUseAuthorizationRule.installing(
        before: "anchor", in: [delegate, "codex-branch", "anchor"]),
      [delegate, "codex-branch", "anchor"])
    XCTAssertEqual(
      try LockedUseAuthorizationRule.removing(from: [delegate, "codex-branch", "anchor"]),
      ["codex-branch", "anchor"])
    XCTAssertEqual(try LockedUseAuthorizationRule.removing(from: []), [])
  }

  func testCompleteRightPreservesUnknownKeysAndRefusesUnsupportedPolicyShapes() throws {
    let original: [String: Any] = [
      "class": "rule", "k-of-n": 1,
      "rule": ["third-party:check", "use-login-window-ui"],
      "timeout": 2_147_483_647, "shared": false,
      "custom": ["owner": "mdm", "version": 7],
    ]
    let data = try PropertyListSerialization.data(
      fromPropertyList: original, format: .xml, options: 0)
    let installed = try LockedUseAuthorizationRule.installing(
      before: "use-login-window-ui", inPropertyList: data)
    let decoded = try XCTUnwrap(
      PropertyListSerialization.propertyList(from: installed, options: [], format: nil)
        as? [String: Any])
    XCTAssertEqual(
      decoded["rule"] as? [String],
      ["third-party:check", delegate, "use-login-window-ui"])
    XCTAssertEqual(decoded["timeout"] as? Int, 2_147_483_647)
    XCTAssertEqual((decoded["custom"] as? [String: Any])?["owner"] as? String, "mdm")

    let removed = try LockedUseAuthorizationRule.removing(fromPropertyList: installed)
    let restored = try XCTUnwrap(
      PropertyListSerialization.propertyList(from: removed, options: [], format: nil)
        as? [String: Any])
    XCTAssertEqual(restored["rule"] as? [String], original["rule"] as? [String])

    for unsupported: [String: Any] in [
      ["class": "user", "k-of-n": 1, "rule": ["use-login-window-ui"]],
      ["class": "rule", "k-of-n": 2, "rule": ["a", "use-login-window-ui"]],
      ["class": "rule", "k-of-n": 1, "rule": []],
    ] {
      let value = try PropertyListSerialization.data(
        fromPropertyList: unsupported, format: .binary, options: 0)
      XCTAssertThrowsError(
        try LockedUseAuthorizationRule.installing(
          before: "use-login-window-ui", inPropertyList: value)
      ) {
        XCTAssertEqual($0 as? LockedUseAuthorizationRule.CompositionError, .unsupportedRight)
      }
    }
  }

  func testAuthorizationNumbersDoNotCoerceMalformedValuesToOne() throws {
    let accepted: [Any] = [1, NSNumber(value: Int8(1)), 1.0]
    for value in accepted {
      XCTAssertTrue(
        LockedUseAuthorizationValue.isIntegerOne(value),
        "expected numeric one to be accepted: \(value)")
    }

    let rejected: [Any] = [
      "1", true, false, 1.5, -1, 0, 2,
      NSNumber(value: Double.nan), NSNumber(value: Double.infinity),
      NSNumber(value: -Double.infinity),
    ]
    for value in rejected {
      XCTAssertFalse(
        LockedUseAuthorizationValue.isIntegerOne(value),
        "expected malformed numeric one to be rejected: \(value)")
    }

    XCTAssertTrue(LockedUseAuthorizationValue.isBooleanTrue(true))
    for value: Any in [false, 1, 1.0, "true"] {
      XCTAssertFalse(
        LockedUseAuthorizationValue.isBooleanTrue(value),
        "expected non-boolean true to be rejected: \(value)")
    }
  }

  func testCompleteRightRejectsEveryMalformedPresentThreshold() throws {
    let malformed: [Any] = [
      "1", true, false, 1.5, -1, 0, 2,
      NSNumber(value: Double.nan), NSNumber(value: Double.infinity),
      NSNumber(value: -Double.infinity),
    ]

    for threshold in malformed {
      let right: [String: Any] = [
        "class": "rule",
        "k-of-n": threshold,
        "rule": ["third-party:check", "use-login-window-ui"],
      ]
      let data = try PropertyListSerialization.data(
        fromPropertyList: right, format: .binary, options: 0)
      XCTAssertThrowsError(
        try LockedUseAuthorizationRule.installing(
          before: "use-login-window-ui", inPropertyList: data),
        "expected malformed threshold to be rejected: \(threshold)"
      ) {
        XCTAssertEqual($0 as? LockedUseAuthorizationRule.CompositionError, .unsupportedRight)
      }
    }
  }

  func testPublishedStockScreenSaverShapeRoundTripsThroughADelegateBranch() throws {
    let original: [String: Any] = [
      "class": "rule",
      "comment": "The owner or any administrator can unlock the screensaver.",
      "rule": "use-login-window-ui",
      "version": 1,
    ]
    let data = try PropertyListSerialization.data(
      fromPropertyList: original, format: .xml, options: 0)

    let installed = try LockedUseAuthorizationRule.installing(
      before: "use-login-window-ui", inPropertyList: data)
    let installedRight = try XCTUnwrap(
      PropertyListSerialization.propertyList(from: installed, options: [], format: nil)
        as? [String: Any])
    XCTAssertEqual(
      installedRight["rule"] as? [String], [delegate, "use-login-window-ui"])
    XCTAssertEqual(installedRight["k-of-n"] as? Int, 1)

    let removed = try LockedUseAuthorizationRule.removing(fromPropertyList: installed)
    let restored = try XCTUnwrap(
      PropertyListSerialization.propertyList(from: removed, options: [], format: nil)
        as? [String: Any])
    XCTAssertEqual(restored["rule"] as? [String], ["use-login-window-ui"])
    XCTAssertNil(restored["k-of-n"])
    XCTAssertEqual(restored["comment"] as? String, original["comment"] as? String)

    let unchanged = try LockedUseAuthorizationRule.removing(fromPropertyList: data)
    XCTAssertEqual(unchanged, data)
  }
}
