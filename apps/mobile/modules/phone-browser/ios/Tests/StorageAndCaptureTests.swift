import XCTest
@testable import PhoneBrowserCore

final class StorageAndCaptureTests: XCTestCase {
  func testReenrollmentDoesNotAdvertiseTheRemovedRunnersErasureRecords() throws {
    var manifest = ProfileManifest()
    let removed = ProfileBinding(deploymentId: "deployment", profileId: "old", runnerId: "removed",
      storageInstanceId: manifest.storageInstanceId, bindingId: UUID(), engine: "wkwebview")
    var current = removed
    current.profileId = "new"; current.runnerId = "current"; current.bindingId = UUID()
    _ = try manifest.ensure(removed, initialized: false, identifiers: [])
    try manifest.beginErasure(removed, deletionId: UUID())
    _ = try manifest.ensure(current, initialized: false, identifiers: [])
    manifest = try JSONDecoder().decode(ProfileManifest.self, from: JSONEncoder().encode(manifest))
    XCTAssertEqual(manifest.inventory(deploymentId: "deployment", runnerId: "current").map(\.binding), [current])
    XCTAssertTrue(manifest.entries.contains { $0.binding == removed && $0.deletionId != nil })
  }
  func testManifestSurvivesRestartAndNeverRecreatesDeletedOrMissingStorage() throws {
    let binding = ProfileBinding(deploymentId: "deployment", profileId: "profile", runnerId: "runner",
      storageInstanceId: UUID(), bindingId: UUID(), engine: "wkwebview")
    var manifest = ProfileManifest()
    XCTAssertThrowsError(try manifest.ensure(binding, initialized: true, identifiers: []))
    let identifier = try manifest.ensure(binding, initialized: false, identifiers: [])
    XCTAssertTrue(try manifest.markInitialized(binding))
    XCTAssertFalse(try manifest.markInitialized(binding))
    manifest = try JSONDecoder().decode(ProfileManifest.self, from: JSONEncoder().encode(manifest))
    XCTAssertThrowsError(try manifest.ensure(binding, initialized: true, identifiers: []))
    XCTAssertEqual(try manifest.ensure(binding, initialized: true, identifiers: [identifier]), identifier)
    let deletion = UUID()
    try manifest.beginErasure(binding, deletionId: deletion)
    manifest = try JSONDecoder().decode(ProfileManifest.self, from: JSONEncoder().encode(manifest))
    XCTAssertEqual(manifest.entries.first?.deletionId, deletion)
    XCTAssertThrowsError(try manifest.ensure(binding, initialized: false, identifiers: [identifier]))
    try manifest.completeErasure(binding)
    XCTAssertTrue(manifest.entries.first?.erased == true)
    XCTAssertThrowsError(try manifest.ensure(binding, initialized: false, identifiers: []))
    var wrong = binding
    wrong.runnerId = "other-runner"
    XCTAssertThrowsError(try manifest.beginErasure(wrong, deletionId: UUID()))
  }

  func testAnchorClampsToPlayableScrollRangeAfterResize() {
    XCTAssertEqual(ScrollAnchor.clamped(target: 900, content: 1000, viewport: 400, leadingInset: 0), 600)
    // Bottom/trailing floating bar inset extends the reachable scroll end by trailingInset.
    XCTAssertEqual(
      ScrollAnchor.clamped(target: 900, content: 1000, viewport: 400, leadingInset: 0, trailingInset: 80),
      680
    )
    XCTAssertEqual(ScrollAnchor.clamped(target: -40, content: 200, viewport: 400, leadingInset: 12), -12)
    XCTAssertEqual(ScrollAnchor.clamped(target: .nan, content: 1000, viewport: 400, leadingInset: 0), 0)
  }

  func testPreviewFitsTheViewportBeforeWebKitChecksThePixelBudget() throws {
    for (width, height) in [(390.0, 844.0), (430, 932), (393, 852), (1024, 1366)] {
      let bounds = CGRect(x: 7, y: 12, width: width, height: height)
      let layout = try XCTUnwrap(PreviewCapturePolicy.layout(bounds: bounds, screenScale: 3, maxWidth: 512))
      XCTAssertEqual(layout.rect.origin, bounds.origin)
      XCTAssertEqual(layout.rect.size.width, bounds.size.width)
      XCTAssertEqual(layout.rect.size.height, height)
      XCTAssertLessThanOrEqual(layout.width, 512)
      let pixelsHigh = (layout.rect.size.height * layout.width / layout.rect.size.width).rounded(.up)
      XCTAssertLessThanOrEqual(pixelsHigh, 640)
      XCTAssertGreaterThanOrEqual(pixelsHigh, 638)
      XCTAssertLessThanOrEqual(pixelsHigh * layout.width, 512 * 1024)
    }
    let tall = CGRect(x: 7, y: 12, width: 320, height: 2600)
    let cropped = try XCTUnwrap(PreviewCapturePolicy.layout(bounds: tall, screenScale: 3, maxWidth: 512))
    XCTAssertEqual(cropped.rect, CGRect(x: 7, y: 12, width: 320, height: 800))
    XCTAssertEqual(cropped.width, 256)
  }

  func testPreviewKeepsShortViewportsAndBoundsWidthInPixels() throws {
    let landscape = CGRect(x: 0, y: 0, width: 844, height: 390)
    func layout(_ width: Double) throws -> (rect: CGRect, width: Double) {
      try XCTUnwrap(PreviewCapturePolicy.layout(bounds: landscape, screenScale: 3, maxWidth: width))
    }
    XCTAssertEqual(try layout(512).rect, landscape)
    XCTAssertEqual(try layout(180).width, 180)
    XCTAssertEqual(try layout(8).width, 64)
    XCTAssertEqual(try layout(2048).width, 512)
    XCTAssertEqual(try layout(.nan).width, 512)
    let narrow = CGRect(x: 0, y: 0, width: 150, height: 300)
    XCTAssertEqual(PreviewCapturePolicy.layout(bounds: narrow, screenScale: 2, maxWidth: 512)?.width, 300)
    XCTAssertNil(PreviewCapturePolicy.layout(bounds: .zero, screenScale: 3, maxWidth: 512))
    XCTAssertNil(PreviewCapturePolicy.layout(bounds: landscape, screenScale: .nan, maxWidth: 512))
  }

  func testPreviewCapturePolicyValidatesExactExpectedGenerationAndDocumentId() {
    // Exact match passes.
    XCTAssertTrue(PreviewCapturePolicy.matches(
      actualGeneration: 4, actualDocumentId: "doc-a",
      expectedGeneration: 4, expectedDocumentId: "doc-a"
    ))
    // Optional expectations omitted still require a non-empty documentId.
    XCTAssertTrue(PreviewCapturePolicy.matches(
      actualGeneration: 4, actualDocumentId: "doc-a",
      expectedGeneration: nil, expectedDocumentId: nil
    ))
    XCTAssertFalse(PreviewCapturePolicy.matches(
      actualGeneration: 4, actualDocumentId: "",
      expectedGeneration: 4, expectedDocumentId: nil
    ))
    // Mismatched generation or documentId MUST fail (both before snapshot and after encode).
    XCTAssertFalse(PreviewCapturePolicy.matches(
      actualGeneration: 5, actualDocumentId: "doc-a",
      expectedGeneration: 4, expectedDocumentId: "doc-a"
    ))
    XCTAssertFalse(PreviewCapturePolicy.matches(
      actualGeneration: 4, actualDocumentId: "doc-b",
      expectedGeneration: 4, expectedDocumentId: "doc-a"
    ))
    XCTAssertFalse(PreviewCapturePolicy.matches(
      actualGeneration: 4, actualDocumentId: "doc-b",
      expectedGeneration: nil, expectedDocumentId: "doc-a"
    ))
    XCTAssertFalse(PreviewCapturePolicy.matches(
      actualGeneration: 5, actualDocumentId: "doc-a",
      expectedGeneration: 4, expectedDocumentId: nil
    ))
  }
}
