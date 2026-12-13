import CoreGraphics
import CoreMedia
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import PhoneDisplayCore

final class H264AccessUnitTests: XCTestCase {
  func testPreparedReplayDecodesTheKeyAndPresentsOnlyItsTail() throws {
    let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../tests/native/fixtures")
    let key = try Data(contentsOf: fixtures.appendingPathComponent("lime-key-128x128.h264"))
    let delta = try Data(contentsOf: fixtures.appendingPathComponent("blue-delta-128x128.h264"))
    let builder = H264SampleBuilder()
    XCTAssertNil(delta.withUnsafeBytes { builder.build($0, key: false, pts: 0) })
    let first = try XCTUnwrap(key.withUnsafeBytes { builder.build($0, key: true, pts: 1, replayed: true) })
    let tail = try XCTUnwrap(delta.withUnsafeBytes { builder.build($0, key: false, pts: 2) })
    func hidden(_ sample: CMSampleBuffer) -> Bool {
      let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[String: Any]]
      return attachments?.first?[kCMSampleAttachmentKey_DoNotDisplay as String] as? Bool == true
    }
    XCTAssertTrue(hidden(first))
    XCTAssertFalse(hidden(tail))
    XCTAssertEqual(CMSampleBufferGetPresentationTimeStamp(tail).value, 2)
    builder.format = nil
    XCTAssertNil(delta.withUnsafeBytes { builder.build($0, key: false, pts: 3) })
  }

  func testSplitsParameterSetsAndWritesLengthPrefixedUnits() {
    let annexB: [UInt8] = [0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x68, 3, 0, 0, 0, 1, 0x65, 4, 5, 6, 0, 0, 1, 0x06, 7]
    annexB.withUnsafeBytes { bytes in
      let unit = H264AccessUnit(bytes)
      XCTAssertEqual(unit.sps.map { Array(bytes[$0]) }, [0x67, 1, 2])
      XCTAssertEqual(unit.pps.map { Array(bytes[$0]) }, [0x68, 3])
      XCTAssertEqual(unit.sampleLength, 4 + 4 + 4 + 2)
      var sample = [UInt8](repeating: 0xEE, count: unit.sampleLength)
      sample.withUnsafeMutableBytes { unit.writeSample(from: bytes, into: $0) }
      XCTAssertEqual(sample, [0, 0, 0, 4, 0x65, 4, 5, 6, 0, 0, 0, 2, 0x06, 7])
    }
  }

  func testIgnoresEmptyUnitsAndBytesBeforeTheFirstStartCode() {
    let annexB: [UInt8] = [9, 9, 0, 0, 1, 0, 0, 1, 0x41, 8]
    annexB.withUnsafeBytes { bytes in
      let unit = H264AccessUnit(bytes)
      XCTAssertNil(unit.sps)
      XCTAssertEqual(unit.units.map { Array(bytes[$0]) }, [[0x41, 8]])
    }
  }
}

final class PictureLayoutTests: XCTestCase {
  private func layout() -> PictureLayout {
    PictureLayout(width: 8, height: 6, upscale: true, cornerRadius: 0)
  }

  func testLaysOutLikeTheSharedBrowserPresentation() {
    // Mirrors browserFrameContentRect: aspect-fit and centred; a crop never grows past native size.
    XCTAssertEqual(layout().rect(in: CGSize(width: 400, height: 600)), CGRect(x: 0, y: 150, width: 400, height: 300))
    var crop = layout()
    crop.upscale = false
    XCTAssertEqual(crop.rect(in: CGSize(width: 400, height: 600)), CGRect(x: 196, y: 297, width: 8, height: 6))
    crop.regionWidth = 0
    XCTAssertNil(crop.rect(in: CGSize(width: 400, height: 600)))
    XCTAssertNil(layout().rect(in: .zero))
  }

  func testRoundsOnlyAPictureThatFloatsFreeOfTheView() {
    var picture = layout()
    picture.cornerRadius = 15
    // Filling the width, it meets the sides square.
    XCTAssertEqual(picture.radius(in: CGSize(width: 400, height: 600)), 0)
    picture.upscale = false
    XCTAssertEqual(picture.radius(in: CGSize(width: 400, height: 600)), 15)
    XCTAssertEqual(picture.radius(in: CGSize(width: 8, height: 600)), 0)
    XCTAssertEqual(picture.radius(in: .zero), 0)
  }

  func testFitsAnUncroppedElectronViewportEvenWithADownscaledRaster() {
    let config = MediaConfigBody(
      epoch: 1, codec: 1, viewportWidth: 320, viewportHeight: 240, captureWidth: 159,
      captureHeight: 120, deviceScaleFactor: 1, geometryRevision: 3, captureRevision: 9
    )
    let picture = PictureLayout(width: 159, height: 120, config: config, upscale: true, cornerRadius: 0)
    XCTAssertTrue(picture.upscale)
    XCTAssertEqual(picture.rect(in: CGSize(width: 800, height: 600)), CGRect(x: 0, y: 0, width: 800, height: 600))
    XCTAssertEqual(picture.rect(in: CGSize(width: 160, height: 160)), CGRect(x: 0, y: 20, width: 160, height: 120))
  }

  func testKeepsAGenuineCropAtNativeSizeAndUsesRasterForDisplayWindows() {
    let crop = MediaConfigBody(
      epoch: 1, codec: 1, viewportWidth: 640, viewportHeight: 480, captureWidth: 159,
      captureHeight: 120, deviceScaleFactor: 1, geometryRevision: 3, captureRevision: 9,
      crop: MediaCropRect(x: 0, y: 0, width: 320, height: 240)
    )
    let picture = PictureLayout(width: 159, height: 120, config: crop, upscale: true, cornerRadius: 0)
    XCTAssertFalse(picture.upscale)
    XCTAssertEqual(picture.rect(in: CGSize(width: 800, height: 600)), CGRect(x: 240, y: 180, width: 320, height: 240))

    let window = MediaConfigBody(
      epoch: 1, codec: 1, viewportWidth: 640, viewportHeight: 480, captureWidth: 320,
      captureHeight: 160, deviceScaleFactor: 1, geometryRevision: 3, displayWindow: true
    )
    let display = PictureLayout(width: 320, height: 160, config: window, upscale: true, cornerRadius: 0)
    XCTAssertEqual(display.rect(in: CGSize(width: 800, height: 600)), CGRect(x: 0, y: 100, width: 800, height: 400))
  }

  func testReportsMagnifiedPixelsUpToTheMediaLimit() {
    XCTAssertEqual(PictureLayout.viewLongSide(pixels: 750, zoomScale: 1), 750)
    XCTAssertEqual(PictureLayout.viewLongSide(pixels: 750, zoomScale: 3), 2250)
    XCTAssertEqual(PictureLayout.viewLongSide(pixels: 750, zoomScale: 0.5), 750)
    XCTAssertEqual(PictureLayout.viewLongSide(pixels: 750, zoomScale: .nan), 750)
    XCTAssertEqual(PictureLayout.viewLongSide(pixels: 1200, zoomScale: 4), 4096)
  }
}

final class PictureDecoderTests: XCTestCase {
  private func jpeg(width: Int, height: Int) throws -> Data {
    let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
    context.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let image = try XCTUnwrap(context.makeImage())
    let data = NSMutableData()
    let destination = try XCTUnwrap(CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil))
    CGImageDestinationAddImage(destination, image, nil)
    XCTAssertTrue(CGImageDestinationFinalize(destination))
    return data as Data
  }

  func testDecodesOnlyTheDeclaredRaster() throws {
    let data = try jpeg(width: 32, height: 24)
    XCTAssertEqual(PictureDecoder.decode(data, width: 32, height: 24).map { [$0.width, $0.height] }, [32, 24])
    XCTAssertNil(PictureDecoder.decode(data, width: 24, height: 32))
    XCTAssertNil(PictureDecoder.decode(Data([0xFF, 0xD8, 0xFF]), width: 32, height: 24))
    // A header that declares the size but whose scan data is cut off never draws a partial picture.
    XCTAssertNil(PictureDecoder.decode(data.prefix(data.count / 2), width: 32, height: 24))
  }
}
