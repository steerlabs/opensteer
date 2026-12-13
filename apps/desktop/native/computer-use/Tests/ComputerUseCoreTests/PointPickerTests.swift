import XCTest

@testable import ComputerUseCore

final class PointPickerTests: XCTestCase {
  func testReverseDragClipsAndRejectsSlivers() {
    let bounds = CGRect(x: 0, y: 0, width: 200, height: 100)
    XCTAssertEqual(
      PointGeometry.region(from: CGPoint(x: 190, y: 90), to: CGPoint(x: -2, y: 20), in: bounds),
      CGRect(x: 0, y: 20, width: 190, height: 70))
    XCTAssertNil(PointGeometry.region(from: .zero, to: CGPoint(x: 1, y: 50), in: bounds))
  }

  func testOnlyInteriorPixelsOnScaledScreen() {
    let bounds = CGRect(x: -200, y: 100, width: 200, height: 100)
    XCTAssertEqual(
      PointGeometry.pixels(
        CGRect(x: -220, y: 115.2, width: 30.2, height: 40.5),
        in: bounds, size: CGSize(width: 400, height: 150)),
      CGRect(x: 0, y: 23, width: 20, height: 60))
    XCTAssertNil(PointGeometry.pixels(.zero, in: bounds, size: bounds.size))
  }
}
