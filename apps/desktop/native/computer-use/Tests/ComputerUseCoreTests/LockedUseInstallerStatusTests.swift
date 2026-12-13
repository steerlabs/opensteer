import XCTest

@testable import LockedUseCore

final class LockedUseInstallerStatusTests: XCTestCase {
  func testHealthyStatusAlwaysCarriesTheDesktopRequiredDetailKey() throws {
    for state in ["disabled", "enabled"] {
      let encoded = try JSONEncoder().encode(
        LockedUseInstallerStatus(state: state, detail: "Locked Use is \(state)."))
      let object = try XCTUnwrap(
        JSONSerialization.jsonObject(with: encoded) as? [String: Any])
      XCTAssertEqual(object["state"] as? String, state)
      XCTAssertNotNil(object["detail"])
      XCTAssertEqual(Set(object.keys), ["detail", "state"])
    }
  }
}
