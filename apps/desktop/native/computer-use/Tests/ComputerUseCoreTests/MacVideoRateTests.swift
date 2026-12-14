import XCTest
@testable import ComputerUseCore

final class MacVideoRateTests: XCTestCase {
  /// A Host without the profile keeps the original fixed budget and cadence.
  func testLegacyStartKeepsTheOriginalBudgetAndIgnoresCaps() {
    var rate = MacVideoRate(maxFps: 30, mode: .legacy)
    rate.setLinkCap(800_000)
    XCTAssertFalse(rate.acknowledged(delay: 2, now: 5, width: 1920, height: 1248))
    XCTAssertEqual(rate.mode, .legacy)
    XCTAssertEqual(rate.plan(width: 1920, height: 1248), .init(bitrate: MacVideoRate.legacyBitrate, fps: 30))
  }

  /// Uncapped, the budget follows the picture size and the full cadence fits;
  /// a viewer cap lowers the budget and the cadence steps down with it.
  func testBudgetFollowsSizeAndViewerCap() {
    var rate = MacVideoRate(maxFps: 60, mode: .negotiated(cap: nil))
    XCTAssertEqual(rate.plan(width: 1920, height: 1248), .init(bitrate: 20_000_000, fps: 60))
    XCTAssertEqual(rate.plan(width: 1180, height: 766), .init(bitrate: 8_134_920, fps: 60))
    XCTAssertEqual(rate.plan(width: 320, height: 208).bitrate, 1_500_000, "A tiny window keeps a floor")
    rate.setLinkCap(2_000_000)
    XCTAssertEqual(rate.plan(width: 1180, height: 766), .init(bitrate: 2_000_000, fps: 30))
    rate.setLinkCap(600_000)
    XCTAssertEqual(rate.plan(width: 1180, height: 766), .init(bitrate: 600_000, fps: 10))
    rate.setLinkCap(nil)
    XCTAssertEqual(rate.plan(width: 1180, height: 766).fps, 60)
  }

  /// The cadence never exceeds what the Host asked for, even at its floor.
  func testCadenceNeverExceedsTheRequestedMaximum() {
    let rate = MacVideoRate(maxFps: 5, mode: .negotiated(cap: 400_000))
    XCTAssertEqual(rate.plan(width: 1920, height: 1248).fps, 5)
    XCTAssertEqual(MacVideoRate(maxFps: 24, mode: .negotiated(cap: nil))
      .plan(width: 640, height: 400).fps, 20)
  }

  /// A start carries the profile exactly when it carries `maxBitrate`, null
  /// included, and only a connection that negotiated it may send one.
  func testStartAndDemandAcceptTheProfileOnlyWhenNegotiated() throws {
    func start(_ extra: String) throws -> MacWindowVideoRegistry.StartParams {
      try JSONDecoder().decode(MacWindowVideoRegistry.StartParams.self, from: Data("""
        {"streamId":"dsp_x","target":{"kind":"mac-window","bindingId":"b"},
         "sources":[{"kind":"owner-view","viewId":"v","generation":1}],"maxLongSide":1280\(extra)}
        """.utf8))
    }
    let legacy = try start(#","maxFps":30"#)
    XCTAssertEqual(legacy.rate, .legacy)
    XCTAssertTrue(MacVideoRegistryLimits.valid(legacy, videoProfile: nil))
    XCTAssertFalse(MacVideoRegistryLimits.valid(try start(#","maxFps":60"#), videoProfile: 1),
      "60 fps needs the Host's confirmation, not just the connection's")
    let uncapped = try start(#","maxFps":60,"maxBitrate":null"#)
    XCTAssertEqual(uncapped.rate, .negotiated(cap: nil))
    XCTAssertTrue(MacVideoRegistryLimits.valid(uncapped, videoProfile: 1))
    XCTAssertFalse(MacVideoRegistryLimits.valid(uncapped, videoProfile: nil))
    XCTAssertTrue(MacVideoRegistryLimits.valid(try start(#","maxFps":60,"maxBitrate":400000"#), videoProfile: 1))
    XCTAssertFalse(MacVideoRegistryLimits.valid(try start(#","maxFps":60,"maxBitrate":20000001"#), videoProfile: 1))
    XCTAssertFalse(MacVideoRegistryLimits.valid(try start(#","maxFps":61,"maxBitrate":null"#), videoProfile: 1))

    func demand(_ extra: String) throws -> MacWindowVideoRegistry.DemandParams {
      try JSONDecoder().decode(MacWindowVideoRegistry.DemandParams.self, from: Data("""
        {"streamId":"dsp_x","revision":2,"sources":[]\(extra)}
        """.utf8))
    }
    XCTAssertNil(try demand("").linkCap(negotiated: false) as Int??, "Absent leaves the cap alone")
    XCTAssertEqual(try demand(#","maxBitrate":null"#).linkCap(negotiated: true), .some(nil))
    XCTAssertEqual(try demand(#","maxBitrate":900000"#).linkCap(negotiated: true), .some(900_000))
    XCTAssertThrowsError(try demand(#","maxBitrate":900000"#).linkCap(negotiated: false))
    XCTAssertThrowsError(try demand(#","maxBitrate":100"#).linkCap(negotiated: true))
  }

  /// A distant Host is not a congested one: only confirmed standing queueing
  /// beyond the path's own round trip cuts the budget, so a fast 300 ms path
  /// and a single late ACK keep the full budget.
  func testUplinkJudgesQueueingAboveThePathsOwnRoundTrip() {
    var rate = MacVideoRate(maxFps: 60, mode: .negotiated(cap: 4_000_000))
    for step in 0..<40 {
      _ = rate.acknowledged(delay: 0.3, now: Double(step) * 0.25, width: 1180, height: 766)
    }
    XCTAssertNil(rate.uplink.estimate)
    // First late ACK starts a queue observation without cutting immediately.
    XCTAssertFalse(rate.acknowledged(delay: 0.6, now: 10.5, width: 1180, height: 766))
    XCTAssertNil(rate.uplink.estimate)
    // A subsequent frame sent after 10.5 still experiencing queueing past 2*baseline (0.6s) confirms the cut.
    XCTAssertTrue(rate.acknowledged(delay: 0.6, now: 11.2, width: 1180, height: 766))
    XCTAssertEqual(rate.plan(width: 1180, height: 766).bitrate, 3_000_000)
  }

  /// A confirmed queueing uplink lowers the budget at most once a second;
  /// sustained clear acknowledgements recover by 25% every two seconds until
  /// the estimate disappears.
  func testUplinkEstimateBacksOffAndRecovers() {
    var rate = MacVideoRate(maxFps: 60, mode: .negotiated(cap: 4_000_000))
    XCTAssertFalse(rate.acknowledged(delay: 0.02, now: 0, width: 1180, height: 766))
    // Single late ACK burst does not cut.
    XCTAssertFalse(rate.acknowledged(delay: 0.3, now: 0.35, width: 1180, height: 766))
    XCTAssertNil(rate.uplink.estimate)
    // Confirmed standing queue (frame sent after 0.35, total span >= 0.4s) cuts to 75%.
    XCTAssertTrue(rate.acknowledged(delay: 0.3, now: 0.7, width: 1180, height: 766))
    XCTAssertEqual(rate.plan(width: 1180, height: 766).bitrate, 3_000_000)
    // Rate-limited within 1s reduce interval.
    XCTAssertFalse(rate.acknowledged(delay: 0.3, now: 1.2, width: 1180, height: 766))
    // Confirmed again after 1s -> cuts to 2_250_000.
    XCTAssertTrue(rate.acknowledged(delay: 0.3, now: 1.8, width: 1180, height: 766))
    XCTAssertEqual(rate.plan(width: 1180, height: 766).bitrate, 2_250_000)
    // Mild delay above clear threshold (40ms) holds recovery.
    XCTAssertFalse(rate.acknowledged(delay: 0.08, now: 2.0, width: 1180, height: 766))
    // Clear flow recovers +25% every 2s.
    XCTAssertFalse(rate.acknowledged(delay: 0.02, now: 2.25, width: 1180, height: 766))
    XCTAssertFalse(rate.acknowledged(delay: 0.02, now: 4.0, width: 1180, height: 766))
    XCTAssertTrue(rate.acknowledged(delay: 0.02, now: 4.25, width: 1180, height: 766))
    XCTAssertEqual(rate.plan(width: 1180, height: 766).bitrate, 2_812_500)
    XCTAssertTrue(rate.acknowledged(delay: 0.02, now: 6.25, width: 1180, height: 766))
    XCTAssertEqual(rate.plan(width: 1180, height: 766).bitrate, 3_515_625)
    XCTAssertTrue(rate.acknowledged(delay: 0.02, now: 8.25, width: 1180, height: 766))
    XCTAssertNil(rate.uplink.estimate, "The estimate gives way to the ceiling")
    XCTAssertEqual(rate.plan(width: 1180, height: 766).bitrate, 4_000_000)
  }

  /// `unprovenCeiling` matches `MEDIA_UNPROVEN_CEILING_BPS` (18 Mbps) so up to 3024x1964 Retina
  /// Mac windows sustain 60 fps before saturation proof, and `isConstrained` tracks throttling.
  func testUnprovenCeilingAllowsRetinaSixtyFpsAndIsConstrainedFlagsThrottle() {
    XCTAssertEqual(MacVideoRate.unprovenCeiling, 18_000_000)
    var rate = MacVideoRate(maxFps: 60, mode: .negotiated(cap: MacVideoRate.unprovenCeiling))
    let retina = rate.plan(width: 1920, height: 1248)
    XCTAssertEqual(retina.fps, 60)
    XCTAssertEqual(retina.bitrate, 18_000_000)
    XCTAssertTrue(rate.isConstrained(width: 1920, height: 1248))
    let mbp14Retina = rate.plan(width: 3024, height: 1964)
    XCTAssertEqual(mbp14Retina.fps, 60)
    XCTAssertEqual(mbp14Retina.bitrate, 18_000_000)

    // Uncapped healthy negotiated stream is unconstrained.
    rate.setLinkCap(nil)
    XCTAssertFalse(rate.isConstrained(width: 1920, height: 1248))

    // Legacy streams are never flagged constrained for post-motion refine.
    let legacy = MacVideoRate(maxFps: 30, mode: .legacy)
    XCTAssertFalse(legacy.isConstrained(width: 1920, height: 1248))

    // Uplink queueing constrains even an uncapped negotiated stream.
    _ = rate.acknowledged(delay: 0.02, now: 0, width: 1180, height: 766)
    _ = rate.acknowledged(delay: 0.35, now: 0.4, width: 1180, height: 766)
    XCTAssertTrue(rate.acknowledged(delay: 0.35, now: 0.85, width: 1180, height: 766))
    XCTAssertTrue(rate.isConstrained(width: 1180, height: 766))
  }
}
