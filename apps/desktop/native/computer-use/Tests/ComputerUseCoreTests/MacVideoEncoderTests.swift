import CoreMedia
import CoreVideo
import VideoToolbox
import XCTest
@testable import ComputerUseCore

final class MacVideoEncoderTests: XCTestCase {
  private typealias EncodedFrame = (status: OSStatus, flags: VTEncodeInfoFlags, sample: CMSampleBuffer?)

  func testRequiredHardwarePropertyResults() {
    XCTAssertTrue(MacVideoEncoder.acceptsRequiredHardware(status: noErr, reportedHardware: true))
    XCTAssertFalse(MacVideoEncoder.acceptsRequiredHardware(status: noErr, reportedHardware: false))
    XCTAssertFalse(MacVideoEncoder.acceptsRequiredHardware(status: noErr, reportedHardware: nil))
    XCTAssertTrue(MacVideoEncoder.acceptsRequiredHardware(
      status: kVTPropertyNotSupportedErr, reportedHardware: nil))
    XCTAssertFalse(MacVideoEncoder.acceptsRequiredHardware(
      status: kVTInvalidSessionErr, reportedHardware: true))
  }

  func testPreferredLowLatencyHardwareEncoderProducesKeyAndDeltaFramesAndRetargets() throws {
    try XCTSkipUnless(supportsLowLatencyConstrainedHigh(),
      "Requires hardware H.264 with low-latency Constrained High support.")

    let configuration = try XCTUnwrap(MacVideoEncoder.configurations(.negotiated(cap: nil)).first)
    XCTAssertTrue(configuration.lowLatency)
    XCTAssertEqual(configuration.profile, kVTProfileLevel_H264_ConstrainedHigh_AutoLevel)

    let frames = Locked<[EncodedFrame]>([])
    let session = try XCTUnwrap(MacVideoEncoder.make(
      width: 320, height: 240, plan: .init(bitrate: 2_000_000, fps: 30), configuration: configuration,
      output: { context, _, status, flags, sample in
        guard let context else { return }
        let frames = Unmanaged<Locked<[EncodedFrame]>>.fromOpaque(context).takeUnretainedValue()
        frames.withLock { $0.append((status, flags, sample)) }
      }, refcon: Unmanaged.passUnretained(frames).toOpaque()))
    defer {
      VTCompressionSessionInvalidate(session)
      withExtendedLifetime(frames) {}
    }

    for index in 0..<2 {
      let pixels = try makeBuffer(luma: 96 + index * 32)
      let pts = CMTime(value: Int64(index), timescale: 30)
      XCTAssertEqual(VTCompressionSessionEncodeFrame(
        session, imageBuffer: pixels, presentationTimeStamp: pts, duration: .invalid,
        frameProperties: index == 0 ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil,
        sourceFrameRefcon: nil, infoFlagsOut: nil), noErr)
      XCTAssertEqual(VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: pts), noErr)
    }
    let output = frames.current
    XCTAssertEqual(output.count, 2)
    for (index, frame) in output.enumerated() {
      XCTAssertEqual(frame.status, noErr)
      XCTAssertFalse(frame.flags.contains(.frameDropped))
      let sample = try XCTUnwrap(frame.sample)
      let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
        as? [[String: Any]]
      let isDelta = (attachments?.first?[kCMSampleAttachmentKey_NotSync as String] as? Bool) == true
      XCTAssertEqual(isDelta, index == 1)
    }
    XCTAssertTrue(MacVideoEncoder.retarget(session, .init(bitrate: 1_000_000, fps: 20)))
  }

  func testConvertAvccToAnnexBInPlaceRewritesMultipleNalsAndRejectsMalformedInput() {
    // Prefix (SPS/PPS already in Annex-B) followed by two AVCC NALs of length 3 and 2.
    let prefix: [UInt8] = [0, 0, 0, 1, 0x67, 0x64, 0, 0, 0, 1, 0x68, 0xee]
    var data = Data(prefix + [0, 0, 0, 3, 0x65, 0x88, 0x84, 0, 0, 0, 2, 0x41, 0x9a])
    XCTAssertTrue(MacWindowVideoProducer.convertAvccToAnnexBInPlace(&data, from: prefix.count))
    XCTAssertEqual(
      data,
      Data(prefix + [0, 0, 0, 1, 0x65, 0x88, 0x84, 0, 0, 0, 1, 0x41, 0x9a]),
    )

    // Zero-length NAL is rejected.
    var zeroLen = Data([0, 0, 0, 0])
    XCTAssertFalse(MacWindowVideoProducer.convertAvccToAnnexBInPlace(&zeroLen))

    // Truncated NAL length exceeding remaining bytes is rejected.
    var truncated = Data([0, 0, 0, 5, 0x41, 0x42])
    XCTAssertFalse(MacWindowVideoProducer.convertAvccToAnnexBInPlace(&truncated))

    // Trailing unconsumed bytes (< 4) are rejected.
    var trailing = Data([0, 0, 0, 1, 0x41, 0xff])
    XCTAssertFalse(MacWindowVideoProducer.convertAvccToAnnexBInPlace(&trailing))

    // Empty AVCC tail is rejected.
    var emptyTail = Data(prefix)
    XCTAssertFalse(MacWindowVideoProducer.convertAvccToAnnexBInPlace(&emptyTail, from: prefix.count))
  }

  func testDataRateLimitsAndFallbackRetarget() throws {
    let limits = try XCTUnwrap(MacVideoEncoder.dataRateLimits(for: 8_000_000) as? [NSNumber])
    XCTAssertEqual(limits.count, 2)
    XCTAssertEqual(limits[0].intValue, 1_250_000)
    XCTAssertEqual(limits[1].doubleValue, 1.0, accuracy: 0.001)

    let fallbackConfig = MacVideoEncoder.Configuration(
      lowLatency: false, profile: kVTProfileLevel_H264_Baseline_AutoLevel)
    guard let session = MacVideoEncoder.make(
      width: 320, height: 240, plan: .init(bitrate: 2_000_000, fps: 30),
      configuration: fallbackConfig,
      output: { _, _, _, _, _ in },
      refcon: nil)
    else {
      throw XCTSkip("Requires hardware H.264 encoder for fallback session creation.")
    }
    defer { VTCompressionSessionInvalidate(session) }
    XCTAssertTrue(
      MacVideoEncoder.retarget(session, .init(bitrate: 1_200_000, fps: 20), lowLatency: false))
  }

  private func supportsLowLatencyConstrainedHigh() -> Bool {
    // Probe the required encoder and profile independently of the production hardware check.
    var created: VTCompressionSession?
    guard VTCompressionSessionCreate(
      allocator: kCFAllocatorDefault, width: 320, height: 240, codecType: kCMVideoCodecType_H264,
      encoderSpecification: [
        kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true,
        kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true,
      ] as CFDictionary,
      imageBufferAttributes: nil, compressedDataAllocator: nil,
      outputCallback: nil, refcon: nil, compressionSessionOut: &created) == noErr,
      let session = created
    else { return false }
    defer { VTCompressionSessionInvalidate(session) }

    let properties: [(CFString, CFTypeRef)] = [
      (kVTCompressionPropertyKey_RealTime, kCFBooleanTrue as CFTypeRef),
      (kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse as CFTypeRef),
      (kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_ConstrainedHigh_AutoLevel),
      (kVTCompressionPropertyKey_ExpectedFrameRate, NSNumber(value: 30)),
      (kVTCompressionPropertyKey_AverageBitRate, NSNumber(value: 2_000_000)),
    ]
    return properties.allSatisfy { VTSessionSetProperty(session, key: $0.0, value: $0.1) == noErr }
      && VTCompressionSessionPrepareToEncodeFrames(session) == noErr
  }

  private func makeBuffer(luma: Int) throws -> CVPixelBuffer {
    var buffer: CVPixelBuffer?
    XCTAssertEqual(CVPixelBufferCreate(nil, 320, 240, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
      [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &buffer), kCVReturnSuccess)
    let pixels = try XCTUnwrap(buffer)
    XCTAssertEqual(CVPixelBufferLockBaseAddress(pixels, []), kCVReturnSuccess)
    defer { CVPixelBufferUnlockBaseAddress(pixels, []) }
    for plane in 0..<CVPixelBufferGetPlaneCount(pixels) {
      let base = try XCTUnwrap(CVPixelBufferGetBaseAddressOfPlane(pixels, plane))
      memset(base, Int32(plane == 0 ? luma : 128),
        CVPixelBufferGetBytesPerRowOfPlane(pixels, plane) * CVPixelBufferGetHeightOfPlane(pixels, plane))
    }
    return pixels
  }
}
