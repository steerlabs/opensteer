import CoreMedia
import Foundation

/// One Annex-B access unit split into the parameter sets a key frame carries and
/// the remaining NAL units, which AVFoundation takes length-prefixed (AVCC).
struct H264AccessUnit {
  let sps: Range<Int>?
  let pps: Range<Int>?
  /// Every unit that is not a parameter set, in stream order.
  let units: [Range<Int>]

  /// The AVCC sample size: each unit behind a four-byte big-endian length.
  var sampleLength: Int { units.reduce(0) { $0 + 4 + $1.count } }

  init(_ bytes: UnsafeRawBufferPointer) {
    let count = bytes.count
    var sps: Range<Int>?
    var pps: Range<Int>?
    var units: [Range<Int>] = []
    var currentUnitStart: Int?

    func emit(end: Int) {
      guard let unitStart = currentUnitStart, unitStart < end else { return }
      switch bytes[unitStart] & 31 {
      case 7: if sps == nil { sps = unitStart..<end }
      case 8: if pps == nil { pps = unitStart..<end }
      default: units.append(unitStart..<end)
      }
    }

    var i = 0
    while i + 2 < count {
      let b2 = bytes[i + 2]
      if b2 > 1 {
        // Neither 00 00 01 nor 00 00 00 01 can begin at i, i + 1, or i + 2 when bytes[i + 2] > 1.
        i += 3
        continue
      }
      if bytes[i] == 0 && bytes[i + 1] == 0 {
        if b2 == 1 {
          emit(end: i)
          i += 3
          currentUnitStart = i
          continue
        }
        if b2 == 0 && i + 3 < count && bytes[i + 3] == 1 {
          emit(end: i)
          i += 4
          currentUnitStart = i
          continue
        }
      }
      i += 1
    }
    emit(end: count)
    self.sps = sps
    self.pps = pps
    self.units = units
  }

  /// Writes the AVCC sample into `output`, which holds exactly `sampleLength` bytes.
  func writeSample(from bytes: UnsafeRawBufferPointer, into output: UnsafeMutableRawBufferPointer) {
    precondition(output.count == sampleLength)
    var offset = 0
    for unit in units {
      var length = UInt32(unit.count).bigEndian
      withUnsafeBytes(of: &length) { output.baseAddress!.advanced(by: offset).copyMemory(from: $0.baseAddress!, byteCount: 4) }
      offset += 4
      output.baseAddress!.advanced(by: offset).copyMemory(from: bytes.baseAddress!.advanced(by: unit.lowerBound), byteCount: unit.count)
      offset += unit.count
    }
  }
}

/// Each builder belongs to one serial queue and one decoder lifetime.
final class H264SampleBuilder {
  var format: CMVideoFormatDescription?

  func build(_ bytes: UnsafeRawBufferPointer, key: Bool, pts: Int64, replayed: Bool = false) -> CMSampleBuffer? {
    let unit = H264AccessUnit(bytes)
    if key {
      guard let sps = unit.sps, let pps = unit.pps, let base = bytes.baseAddress else { return nil }
      let ptr = base.assumingMemoryBound(to: UInt8.self)
      let pointers = [UnsafePointer(ptr + sps.lowerBound), UnsafePointer(ptr + pps.lowerBound)]
      let sizes = [sps.count, pps.count]
      var nextFormat: CMVideoFormatDescription?
      let status = CMVideoFormatDescriptionCreateFromH264ParameterSets(
        allocator: kCFAllocatorDefault,
        parameterSetCount: 2,
        parameterSetPointers: pointers,
        parameterSetSizes: sizes,
        nalUnitHeaderLength: 4,
        formatDescriptionOut: &nextFormat
      )
      guard status == noErr, let nextFormat else { return nil }
      format = nextFormat
    }
    guard let format else { return nil }
    var size = unit.sampleLength
    guard size > 0 else { return nil }
    var block: CMBlockBuffer?
    guard CMBlockBufferCreateWithMemoryBlock(
      allocator: kCFAllocatorDefault,
      memoryBlock: nil,
      blockLength: size,
      blockAllocator: kCFAllocatorDefault,
      customBlockSource: nil,
      offsetToData: 0,
      dataLength: size,
      flags: kCMBlockBufferAssureMemoryNowFlag,
      blockBufferOut: &block
    ) == noErr, let block else { return nil }
    var pointer: UnsafeMutablePointer<CChar>?
    var contiguous = 0
    guard CMBlockBufferGetDataPointer(
      block,
      atOffset: 0,
      lengthAtOffsetOut: &contiguous,
      totalLengthOut: nil,
      dataPointerOut: &pointer
    ) == noErr, let pointer, contiguous == size else { return nil }
    unit.writeSample(from: bytes, into: UnsafeMutableRawBufferPointer(start: pointer, count: size))
    var timing = CMSampleTimingInfo(
      duration: .invalid,
      presentationTimeStamp: CMTime(value: pts, timescale: 1_000_000),
      decodeTimeStamp: .invalid
    )
    var sample: CMSampleBuffer?
    guard CMSampleBufferCreateReady(
      allocator: kCFAllocatorDefault,
      dataBuffer: block,
      formatDescription: format,
      sampleCount: 1,
      sampleTimingEntryCount: 1,
      sampleTimingArray: &timing,
      sampleSizeEntryCount: 1,
      sampleSizeArray: &size,
      sampleBufferOut: &sample
    ) == noErr, let sample else { return nil }
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true) {
      let item = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
      CFDictionarySetValue(
        item,
        Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
        Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
      )
      if replayed {
        CFDictionarySetValue(
          item,
          Unmanaged.passUnretained(kCMSampleAttachmentKey_DoNotDisplay).toOpaque(),
          Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
        )
      }
    }
    return sample
  }
}
