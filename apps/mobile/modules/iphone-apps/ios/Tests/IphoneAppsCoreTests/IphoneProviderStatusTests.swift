import Foundation
import XCTest
import OpensteerAppleData
@testable import IphoneAppsCore

final class IphoneProviderStatusTests: XCTestCase {
  func testLocationAndPhotosAreReadToolsThatRunOnlyWhileIosAllowsThem() {
    for (feature, operation) in [("location", "current_location"), ("photos", "list_assets"), ("photos", "list_albums")] {
      XCTAssertEqual(PhoneFeatures.effect(feature, operation), .read)
      let validate = { (permission: IphonePermission) in
        PhoneFeatures.validate(feature: feature, operation: operation, effect: .read, permission: permission)
      }
      XCTAssertNil(validate(.granted))
      XCTAssertEqual(validate(.limited) == nil, feature == "photos")
      for permission in [IphonePermission.notDetermined, .denied, .restricted, .writeOnly] {
        guard case .permissionRequired(let sentence)? = validate(permission) else {
          return XCTFail("\(feature) ran with \(permission)")
        }
        XCTAssertFalse(sentence.isEmpty)
      }
    }
  }

  func testFactsNameEveryFeatureThisBuildOffersAsTheHomeKeepsThem() {
    XCTAssertEqual(PhoneFeatures.facts(["photos": .limited, "location": .granted, "calendar": .writeOnly,
      "contacts": .restricted], locationAccuracy: "precise"),
      ["photos": "limited", "location": "granted", "calendars": "write-only", "contacts": "denied",
       "reminders": "requestable"])
    XCTAssertEqual(PhoneFeatures.facts(["location": .granted], locationAccuracy: "approximate")["location"], "limited")
  }

  func testFactsTravelOnThePrimaryConnection() throws {
    let fence = try PrimaryFence(["runnerId": "rnr_test", "bootId": "rbt_test",
      "connectionId": "connection", "connectionLeaseId": "lease", "connectionGeneration": 1])
    let frame = IphoneWire.deviceFacts(fence, permissions: ["photos": "limited"])
    XCTAssertEqual(frame["type"] as? String, "runner.device.facts")
    XCTAssertEqual(try PrimaryFence(frame), fence)
    XCTAssertEqual((frame["facts"] as? [String: [String: String]])?["permissions"], ["photos": "limited"])
  }
}
