import Foundation
import XCTest
@testable import PhoneBrowserCore

final class MediaProducerTests: XCTestCase {
  private func geometry(revision: Int = 1, width: Int = 1170, height: Int = 2532) -> MediaProducerGeometry {
    MediaProducerGeometry(viewportWidth: 390, viewportHeight: 844, captureWidth: width, captureHeight: height,
      deviceScaleFactor: 3, geometryRevision: revision)
  }

  private func picture(_ byte: UInt8, revision: Int = 1, width: Int = 1170, height: Int = 2532) -> MediaProducerPicture {
    MediaProducerPicture(jpeg: Data([0xff, 0xd8, byte, 0xff, 0xd9]), geometry: geometry(revision: revision, width: width, height: height))
  }

  private func frames(_ records: [MediaProducerRecord]) -> [(epoch: UInt32, sequence: UInt32, jpeg: Data)] {
    records.compactMap {
      if case .frame(let epoch, let sequence, _, let picture) = $0 { return (epoch, sequence, picture.jpeg) }
      return nil
    }
  }

  func testTheFirstPictureIsTakenAtOnceAndSentAfterOpenAndConfig() {
    var producer = MediaProducer(stream: 7, generation: 3, maxLongSide: 2560, maxFps: 60)
    XCTAssertEqual(producer.start(nowMs: 100), [.open])
    XCTAssertEqual(producer.captureDueAtMs(), 100)
    XCTAssertTrue(producer.beginCapture(nowMs: 100))
    XCTAssertFalse(producer.beginCapture(nowMs: 100), "One picture at a time")
    let records = producer.captured(picture(1), nowMs: 130)
    let epoch: UInt32 = (3 << 16) | 1
    XCTAssertEqual(records.first, .config(epoch: epoch, geometry: geometry()))
    XCTAssertEqual(frames(records).map(\.sequence), [1])
    XCTAssertEqual(frames(records).first?.epoch, epoch)
    guard case .frame(_, _, let pts, _) = records.last else { return XCTFail("Expected a frame") }
    XCTAssertEqual(pts, 130_000)
    XCTAssertFalse(producer.owed)
  }

  func testHoldsTheNextPictureUntilTheHostAcknowledgesOrOneSecondPasses() {
    var producer = MediaProducer(stream: 7, generation: 1, maxLongSide: 2560, maxFps: 60)
    _ = producer.start(nowMs: 0)
    XCTAssertTrue(producer.beginCapture(nowMs: 0))
    _ = producer.captured(picture(1), nowMs: 0)
    XCTAssertEqual(producer.captureDueAtMs(), 1_000, "One picture in flight, as the CDP driver holds its screencast")
    XCTAssertFalse(producer.beginCapture(nowMs: 500))
    producer.acknowledged(epoch: producer.epoch, sequence: 0)
    XCTAssertEqual(producer.captureDueAtMs(), 1_000, "An older acknowledgement frees nothing")
    producer.acknowledged(epoch: producer.epoch, sequence: 1)
    XCTAssertEqual(producer.captureDueAtMs(), 125, "Eight pictures a second at most")
    XCTAssertTrue(producer.beginCapture(nowMs: 125))
    XCTAssertEqual(frames(producer.captured(picture(2), nowMs: 125)).map(\.sequence), [2])
    XCTAssertFalse(producer.beginCapture(nowMs: 900))
    XCTAssertTrue(producer.beginCapture(nowMs: 1_125), "A lost acknowledgement never stalls the stream")
  }

  func testAnUnchangedPageIsNotSentAgainAndIsLookedAtLessOften() {
    var producer = MediaProducer(stream: 7, generation: 1, maxLongSide: 2560, maxFps: 60)
    _ = producer.start(nowMs: 0)
    _ = producer.beginCapture(nowMs: 0)
    _ = producer.captured(picture(1), nowMs: 0)
    producer.acknowledged(epoch: producer.epoch, sequence: 1)
    var now = 125.0
    var delays: [Double] = []
    for _ in 0..<4 {
      XCTAssertTrue(producer.beginCapture(nowMs: now))
      XCTAssertEqual(producer.captured(picture(1), nowMs: now), [])
      let due = producer.captureDueAtMs()!
      delays.append(due - now)
      now = due
    }
    XCTAssertEqual(delays, [250, 500, 1_000, 1_000])
    XCTAssertTrue(producer.beginCapture(nowMs: now))
    XCTAssertEqual(frames(producer.captured(picture(2), nowMs: now)).map(\.sequence), [2])
    XCTAssertEqual(producer.captureDueAtMs(), now + 1_000, "A changed page is followed again, once acknowledged")
  }

  func testAKeyframeRequestResendsTheLastPictureAsTheNextSequence() {
    var producer = MediaProducer(stream: 7, generation: 1, maxLongSide: 2560, maxFps: 60)
    _ = producer.start(nowMs: 0)
    _ = producer.beginCapture(nowMs: 0)
    _ = producer.captured(picture(1), nowMs: 0)
    let records = producer.keyRequested(epoch: producer.epoch, nowMs: 10)
    XCTAssertEqual(records.count, 1, "No CONFIG: this epoch has one")
    XCTAssertEqual(frames(records).map(\.sequence), [2])
    XCTAssertEqual(frames(records).map(\.jpeg), [picture(1).jpeg])
    XCTAssertFalse(producer.owed)
  }

  func testTheLinkReopeningSendsOpenAndConfigBeforeTheKeyframe() {
    var producer = MediaProducer(stream: 7, generation: 1, maxLongSide: 2560, maxFps: 60)
    _ = producer.start(nowMs: 0)
    _ = producer.beginCapture(nowMs: 0)
    _ = producer.captured(picture(1), nowMs: 0)
    let records = producer.keyRequested(epoch: 0, nowMs: 10)
    XCTAssertEqual(records.prefix(2), [.open, .config(epoch: producer.epoch, geometry: geometry())])
    XCTAssertEqual(frames(records).map(\.sequence), [2])
    XCTAssertEqual(producer.captureDueAtMs(), 1_010, "Credit restarts with the re-sent picture")
  }

  func testAKeyframeRequestWithNothingCurrentTakesAPictureAtOnce() {
    var producer = MediaProducer(stream: 7, generation: 1, maxLongSide: 2560, maxFps: 60)
    _ = producer.start(nowMs: 0)
    XCTAssertEqual(producer.keyRequested(epoch: 0, nowMs: 5), [.open], "Nothing to re-send yet")
    XCTAssertEqual(producer.captureDueAtMs(), 5)
    _ = producer.beginCapture(nowMs: 5)
    _ = producer.captured(picture(1), nowMs: 5)
    producer.geometryChanged(nowMs: 20)
    XCTAssertTrue(producer.owed)
    XCTAssertEqual(producer.keyRequested(epoch: producer.epoch, nowMs: 30), [], "A stale picture is never re-sent")
    XCTAssertEqual(producer.captureDueAtMs(), 30, "Taken at once, whatever is in flight")
  }

  func testANewGeometryStartsANewEpochWithItsOwnConfig() {
    var producer = MediaProducer(stream: 7, generation: 2, maxLongSide: 2560, maxFps: 60)
    _ = producer.start(nowMs: 0)
    _ = producer.beginCapture(nowMs: 0)
    _ = producer.captured(picture(1), nowMs: 0)
    let first = producer.epoch
    producer.geometryChanged(nowMs: 50)
    XCTAssertTrue(producer.beginCapture(nowMs: 50))
    let records = producer.captured(picture(1, revision: 2, width: 2532, height: 1170), nowMs: 60)
    XCTAssertEqual(producer.epoch, first + 1)
    XCTAssertEqual(records.first, .config(epoch: first + 1, geometry: geometry(revision: 2, width: 2532, height: 1170)))
    XCTAssertEqual(frames(records).map(\.sequence), [1], "A new epoch starts its sequence again")
  }

  func testRateChangesTheFrameRateAndTakesAPictureAtTheNewSize() {
    var producer = MediaProducer(stream: 7, generation: 1, maxLongSide: 2560, maxFps: 60)
    _ = producer.start(nowMs: 0)
    _ = producer.beginCapture(nowMs: 0)
    _ = producer.captured(picture(1), nowMs: 0)
    producer.acknowledged(epoch: producer.epoch, sequence: 1)
    producer.rated(maxLongSide: 0, maxFps: 2, nowMs: 10)
    XCTAssertEqual(producer.captureDueAtMs(), 125, "The interval of the picture already taken stands")
    _ = producer.beginCapture(nowMs: 125)
    XCTAssertEqual(producer.captured(picture(1), nowMs: 125), [])
    producer.rated(maxLongSide: 1280, maxFps: 0, nowMs: 200)
    XCTAssertEqual(producer.captureLongSide, 1280)
    XCTAssertEqual(producer.captureDueAtMs(), 200)
    _ = producer.beginCapture(nowMs: 200)
    let records = producer.captured(picture(1, width: 585, height: 1266), nowMs: 210)
    XCTAssertEqual(frames(records).count, 1, "The smaller picture is sent")
    XCTAssertEqual(producer.captureDueAtMs(), 1_210, "Held for its acknowledgement")
    XCTAssertEqual(producer.keyRequested(epoch: producer.epoch, nowMs: 220).count, 1, "and is the one re-sent")
  }

  func testAFailedPictureThatIsOwedIsTakenAgainSoon() {
    var producer = MediaProducer(stream: 7, generation: 1, maxLongSide: 2560, maxFps: 60)
    _ = producer.start(nowMs: 0)
    _ = producer.beginCapture(nowMs: 0)
    XCTAssertEqual(producer.captured(nil, nowMs: 40), [])
    XCTAssertEqual(producer.captureDueAtMs(), 290)
    XCTAssertTrue(producer.owed)
  }

  func testEndingTellsTheHostOnlyWithAReasonAndDropsLatePictures() {
    var producer = MediaProducer(stream: 7, generation: 1, maxLongSide: 2560, maxFps: 60)
    _ = producer.start(nowMs: 0)
    _ = producer.beginCapture(nowMs: 0)
    XCTAssertEqual(producer.end(reason: "tab-closed"), [.close(reason: "tab-closed")])
    XCTAssertEqual(producer.end(reason: "tab-closed"), [])
    XCTAssertEqual(producer.captured(picture(1), nowMs: 10), [])
    XCTAssertNil(producer.captureDueAtMs())
    var stopped = MediaProducer(stream: 8, generation: 1, maxLongSide: 2560, maxFps: 60)
    XCTAssertEqual(stopped.end(reason: nil), [], "The Host's own stop is not answered")
  }

  func testGenerationsStayWithinTheirSixteenBits() {
    XCTAssertEqual(MediaProducer(stream: 1, generation: 0, maxLongSide: 2560, maxFps: 60).epoch, (1 << 16) | 1)
    XCTAssertEqual(MediaProducer(stream: 1, generation: 0x1_0000, maxLongSide: 2560, maxFps: 60).epoch, 0xffff_0001)
    XCTAssertEqual(MediaProducerGeometry(viewportWidth: 1, viewportHeight: 1, captureWidth: 1, captureHeight: 1,
      deviceScaleFactor: 2.6213592, geometryRevision: 0).deviceScaleFactor, 2.621)
    XCTAssertEqual(MediaProducerGeometry(viewportWidth: 1, viewportHeight: 1, captureWidth: 1, captureHeight: 1,
      deviceScaleFactor: 40, geometryRevision: 0).deviceScaleFactor, 16, "The Host admits a scale up to 16")
  }
}
