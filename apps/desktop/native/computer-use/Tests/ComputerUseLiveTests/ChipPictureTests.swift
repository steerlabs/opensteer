import AppKit
import CoreGraphics
import XCTest

@testable import ComputerUseCore

/// TRIAL ONLY: the real chip on another app's real window, with pictures.
@MainActor
final class ChipPictureTests: XCTestCase {
  private let out = ProcessInfo.processInfo.environment["CHIP_OUT"] ?? "/tmp"

  private func windows(of owner: String) -> [[String: Any]] {
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    return ((all as? [[String: Any]]) ?? []).filter {
      $0[kCGWindowOwnerName as String] as? String == owner
        && ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0
    }
  }

  private func picture(_ name: String) throws {
    let shot = Process()
    shot.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    shot.arguments = ["-x", "\(out)/\(name).png"]
    try shot.run()
    shot.waitUntilExit()
  }

  private func follow(_ chip: WindowChip, _ id: CGWindowID, _ seconds: Double) async throws {
    for _ in 0..<Int(seconds / 0.05) {
      chip.place(in: WindowSnapshot.read([id]), .ifChanged)
      try await Task.sleep(nanoseconds: 50_000_000)
    }
  }

  func testTheChipOnAnotherAppsWindow() async throws {
    _ = NSApplication.shared
    guard let app = ProcessInfo.processInfo.environment["CHIP_APP"] else {
      throw XCTSkip("Only in the trial.")
    }
    let info = try XCTUnwrap(windows(of: app).first, "\(app) has a window")
    let window = try XCTUnwrap(TrackedWindow(info: info))
    print("CHIP window", window.frame, "reduce motion", OverlayMotion.reduced)
    var actions: [ChipAction] = []
    let chip = WindowChip()
    chip.onAction = { actions.append($0) }
    try picture("1-before")
    chip.show(
      OverlayModel.Chip(app: OverlayModel.App(key: "trial", name: app), look: .agent(.working)),
      on: window.id, in: WindowSnapshot.read([window.id]))
    try await follow(chip, window.id, 0.8)
    XCTAssertTrue(chip.isShowing, "It is there while an agent works.")
    let height = try XCTUnwrap(NSScreen.screens.first).frame.height
    let top = height - chip.frame.maxY
    print("CHIP at", chip.frame, "top of it", top, "says", chip.view.accessibilityLabel() ?? "nothing")
    XCTAssertEqual(chip.frame.midX, window.frame.midX, accuracy: 1, "On the middle of its window.")
    XCTAssertLessThan(abs(top - window.frame.minY), 24, "At its window's top edge.")
    try picture("2-working")
    chip.view.onHover?(true)
    try await follow(chip, window.id, 1.2)
    try picture("3-pointed-at")
    chip.view.onMouse?(.down, true)
    chip.view.onMouse?(.up, true)
    XCTAssertEqual(actions, [.stop])
    chip.hide()
    try await Task.sleep(nanoseconds: 400_000_000)
    XCTAssertFalse(chip.isShowing, "It goes when the agent stops.")
    let mine = ((CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? [])
      .filter { ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == getpid() }
    XCTAssertEqual(mine.count, 0, "Nothing of it is left on the screen.")
    try picture("4-stopped")
  }
}
