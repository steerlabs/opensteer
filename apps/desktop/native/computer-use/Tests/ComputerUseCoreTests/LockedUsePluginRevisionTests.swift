import XCTest

@testable import LockedUseCore

final class LockedUsePluginRevisionTests: XCTestCase {
  private let revision = String(repeating: "0123456789abcdef", count: 4)

  func testReadsTheRevisionTheBuildRecordsInTheBundle() throws {
    let bundle = try makeBundle(info: [
      "CFBundleVersion": "0.1.950", LockedUsePluginRevision.infoKey: revision,
    ])
    XCTAssertEqual(LockedUsePluginRevision.read(bundleAt: bundle), revision)
  }

  /// A plug-in from before revisions existed must read as outdated, never as current.
  func testABundleWithoutARevisionHasNone() throws {
    let bundle = try makeBundle(info: ["CFBundleVersion": "0.1.950"])
    XCTAssertNil(LockedUsePluginRevision.read(bundleAt: bundle))
    XCTAssertNil(
      LockedUsePluginRevision.read(bundleAt: bundle.appendingPathComponent("missing.bundle")))
  }

  func testOnlyALowercaseSHA256DigestIsARevision() {
    XCTAssertEqual(LockedUsePluginRevision.validated(revision), revision)
    for value: Any? in [
      nil, 1, "", "0.1.950", revision.uppercased(), String(revision.dropLast()), revision + "0",
      String(revision.dropLast()) + "g",
    ] {
      XCTAssertNil(LockedUsePluginRevision.validated(value), "\(String(describing: value))")
    }
  }

  private func makeBundle(info: [String: Any]) throws -> URL {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("locked-use-plugin-revision-\(UUID().uuidString)")
    addTeardownBlock { try? FileManager.default.removeItem(at: root) }
    let bundle = root.appendingPathComponent("Plugin.bundle")
    let contents = bundle.appendingPathComponent("Contents")
    try FileManager.default.createDirectory(at: contents, withIntermediateDirectories: true)
    let data = try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
    try data.write(to: contents.appendingPathComponent("Info.plist"))
    return bundle
  }
}
