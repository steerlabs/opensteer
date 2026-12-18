import Foundation
import XCTest
import OpensteerAppleData
@testable import IphoneAppsCore

final class IphoneProviderStatusTests: XCTestCase {
  func testIphoneProvidersAreReadToolsWithExplicitPermissionStates() throws {
    for (app, operation) in [("iphone-location", "current_location"), ("iphone-photos", "list_assets"), ("iphone-photos", "list_albums")] {
      XCTAssertTrue(PluginRules.apps.contains(app))
      XCTAssertEqual(PluginRules.effect(app, operation), .read)
      XCTAssertNil(PluginRules.validate(definitionId: app, operation: operation,
        effect: .read, permission: .granted))
      for permission in [IphonePermission.notDetermined, .denied, .restricted, .writeOnly] {
        let status = PluginRules.permissionStatus(permission, app: app)
        XCTAssertFalse(status.ready)
        XCTAssertNotNil(status.detail)
        XCTAssertNil(status.remedy)
        XCTAssertFalse(status.detail?.contains("Contacts") ?? true)
        if permission == .notDetermined {
          XCTAssertEqual(status.detail, "iPhone hasn't asked yet. Turn on \(app == "iphone-location" ? "Location" : "Photos") from Opensteer on this iPhone.")
        }
      }
    }
    XCTAssertTrue(PluginRules.permissionStatus(.limited, app: "iphone-photos").ready)
    XCTAssertFalse(PluginRules.permissionStatus(.limited, app: "iphone-location").ready)
    XCTAssertFalse(PluginRules.permissionStatus(.granted, app: "unknown").ready)
  }
  func testNativeStatusReportsDeniedProvidersWithoutAddingRemedies() throws {
    let fence = try AuxiliaryFence(["runnerId": "rnr_test", "bootId": "rbt_test",
      "connectionId": "connection", "connectionLeaseId": "lease", "connectionGeneration": 1,
      "auxiliaryStreamId": "stream", "module": "integrations"])
    let frame = IphoneWire.status(fence, permissions: ["iphone-location": .denied, "iphone-photos": .limited])
    let apps = try XCTUnwrap(frame["apps"] as? [[String: Any]])
    let location = try XCTUnwrap(apps.first { $0["definitionId"] as? String == "iphone-location" })
    let operations = try XCTUnwrap(location["operations"] as? [[String: Any]])
    XCTAssertEqual(operations.count, 1)
    XCTAssertEqual(operations[0]["state"] as? String, "permission-required")
    XCTAssertNotNil(operations[0]["detail"] as? String)
    XCTAssertTrue(operations[0]["remedy"] is NSNull)
    let photos = try XCTUnwrap(apps.first { $0["definitionId"] as? String == "iphone-photos" })
    XCTAssertEqual((photos["operations"] as? [[String: Any]])?.count, 2)
    XCTAssertEqual((photos["operations"] as? [[String: Any]])?.first?["access"] as? String, "limited")
    XCTAssertNil(operations[0]["access"])
  }
  func testNativeStatusSaysWhenIosSharesLessThanAllOfAnApp() {
    XCTAssertEqual(PluginRules.partialAccess(.limited, app: "iphone-photos"), "limited")
    XCTAssertEqual(PluginRules.partialAccess(.limited, app: "apple-contacts"), "limited")
    XCTAssertEqual(PluginRules.partialAccess(.writeOnly, app: "apple-calendar"), "write-only")
    XCTAssertNil(PluginRules.partialAccess(.granted, app: "iphone-photos"))
    XCTAssertNil(PluginRules.partialAccess(.limited, app: "iphone-location"))
  }
}
