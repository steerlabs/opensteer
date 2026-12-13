import Foundation
import XCTest

@testable import LockedUseCore

final class LockedUseFileReplacementTests: XCTestCase {
  func testFirstInstallationMovesTheStagedItemIntoPlace() throws {
    let directory = try temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let staged = directory.appendingPathComponent("staged")
    let installed = directory.appendingPathComponent("installed")
    try Data("new".utf8).write(to: staged)

    try LockedUseFileReplacement.install(staged: staged, at: installed)

    XCTAssertEqual(try String(contentsOf: installed, encoding: .utf8), "new")
    XCTAssertFalse(FileManager.default.fileExists(atPath: staged.path))
  }

  func testReplacementAtomicallySwapsThenRemovesThePreviousItem() throws {
    let directory = try temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let staged = directory.appendingPathComponent("staged")
    let installed = directory.appendingPathComponent("installed")
    try Data("new".utf8).write(to: staged)
    try Data("old".utf8).write(to: installed)

    try LockedUseFileReplacement.install(staged: staged, at: installed)

    XCTAssertEqual(try String(contentsOf: installed, encoding: .utf8), "new")
    XCTAssertFalse(FileManager.default.fileExists(atPath: staged.path))
  }

  func testFailedSwapPreservesBothTheWorkingAndStagedItems() throws {
    let directory = try temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let staged = directory.appendingPathComponent("staged")
    let installed = directory.appendingPathComponent("installed")
    try Data("new".utf8).write(to: staged)
    try Data("old".utf8).write(to: installed)

    XCTAssertThrowsError(
      try LockedUseFileReplacement.install(
        staged: staged,
        at: installed,
        fileManager: .default
      ) { _, _ in
        throw CocoaError(.fileWriteUnknown)
      })

    XCTAssertEqual(try String(contentsOf: installed, encoding: .utf8), "old")
    XCTAssertEqual(try String(contentsOf: staged, encoding: .utf8), "new")
  }

  private func temporaryDirectory() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      "opensteer-locked-use-file-replacement-\(UUID().uuidString)",
      isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
    return url
  }
}
