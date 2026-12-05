import Foundation

// Wire limits shared with packages/protocol/src/display-stream.ts.
enum MacVideoLimits {
  static let maxWindows = 2
  static let maxWarmWindows = 1
  static let warmMs = 30_000
  static let startupSeconds: TimeInterval = 30
  static let stopSeconds: TimeInterval = 3
  static let maxLongSide = 1_920
  static let posterMaxLongSide = 640
  static let posterMaxBytes = 512 * 1024
  /// A start without the negotiated profile keeps the original cadence ceiling.
  static let legacyMaxFps = 30
  static let maxFps = 60
}
