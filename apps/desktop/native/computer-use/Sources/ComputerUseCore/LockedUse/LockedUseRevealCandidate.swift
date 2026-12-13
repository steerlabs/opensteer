import CoreGraphics
import Foundation

/// Pure selection logic for the macOS lock screen's reveal label (for example
/// "Touch ID or Enter Password") positioned beneath `FocusedUser` when the
/// password text field is initially hidden.
public struct LockedUseRevealCandidate: Sendable, Equatable {
  public let identifier: String?
  public let label: String
  public let frame: CGRect

  public init(identifier: String?, label: String, frame: CGRect) {
    self.identifier = identifier
    self.label = label
    self.frame = frame
  }

  public static let maxVerticalGap: CGFloat = 120
  public static let maxHorizontalOffset: CGFloat = 240

  public static func selectClickPoint(
    focusedUserFrame: CGRect,
    candidates: [LockedUseRevealCandidate]
  ) -> CGPoint? {
    guard focusedUserFrame.width > 0, focusedUserFrame.height > 0 else { return nil }
    var best: (point: CGPoint, verticalGap: CGFloat, horizontalOffset: CGFloat)?
    for candidate in candidates {
      guard candidate.identifier?.isEmpty != false,
        !candidate.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        candidate.frame.width > 0, candidate.frame.height > 0
      else { continue }
      let verticalGap = candidate.frame.minY - focusedUserFrame.maxY
      let horizontalOffset = abs(candidate.frame.midX - focusedUserFrame.midX)
      guard verticalGap >= 0, verticalGap <= maxVerticalGap,
        horizontalOffset <= maxHorizontalOffset
      else { continue }
      let point = CGPoint(x: candidate.frame.midX, y: candidate.frame.midY)
      if let current = best {
        if verticalGap < current.verticalGap
          || (verticalGap == current.verticalGap && horizontalOffset < current.horizontalOffset)
        {
          best = (point, verticalGap, horizontalOffset)
        }
      } else {
        best = (point, verticalGap, horizontalOffset)
      }
    }
    return best?.point
  }
}
