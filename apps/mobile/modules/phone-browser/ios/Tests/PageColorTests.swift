import XCTest
@testable import PhoneBrowserCore

final class PageColorTests: XCTestCase {
  func testAPagesColorIsHexAndNeverOneSomethingShowsThrough() {
    XCTAssertEqual(PageColor.hex(red: 0.0627, green: 0.07059, blue: 1, alpha: 1), "#1012ff")
    // A wide-gamut background reads just outside sRGB.
    XCTAssertEqual(PageColor.hex(red: 1.09, green: -0.2, blue: 0, alpha: 1), "#ff0000")
    XCTAssertNil(PageColor.hex(red: 1, green: 1, blue: 1, alpha: 0))
    XCTAssertNil(PageColor.hex(red: .nan, green: 1, blue: 1, alpha: 1))
  }
}
