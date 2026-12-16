import Foundation

/// Policy for an active file chooser: person-owned choosers survive remote epoch fences for their
/// original tab generation and document, while agent-owned choosers are cancelled immediately.
public struct PageChooserPolicy: Equatable, Sendable {
  public let epoch: Int
  public let generation: Int
  public let documentId: String
  public let person: Bool

  public init(epoch: Int, generation: Int, documentId: String, person: Bool) {
    self.epoch = epoch
    self.generation = generation
    self.documentId = documentId
    self.person = person
  }

  public func isCurrent(epoch: Int, generation: Int, documentId: String?) -> Bool {
    self.generation == generation && self.documentId == documentId && (person || self.epoch == epoch)
  }

  public var survivesFence: Bool { person }
}

/// Policy for an active JS page dialog: dialogs on a person-visible interactively mounted tab
/// survive remote epoch fences for their original tab generation and document, while remote/agent
/// dialogs are cancelled immediately.
public struct PageDialogPolicy: Equatable, Sendable {
  public let epoch: Int
  public let generation: Int
  public let documentId: String
  public let person: Bool

  public init(epoch: Int, generation: Int, documentId: String, person: Bool) {
    self.epoch = epoch
    self.generation = generation
    self.documentId = documentId
    self.person = person
  }

  public func isCurrent(epoch: Int, generation: Int, documentId: String?) -> Bool {
    self.generation == generation && self.documentId == documentId && (person || self.epoch == epoch)
  }

  public var survivesFence: Bool { person }
}

/// Teardown suspends every tab. Background and remote fences preserve the mounted person view.
public enum BrowserFenceDisposition {
  private static let fullSuspendReasons: Set<String> = [
    "module-destroyed",
    "terminated",
    "leaving",
    "enrollment-removed",
    "storage-unavailable",
  ]

  public static func requiresFullSuspend(reason: String) -> Bool {
    fullSuspendReasons.contains(reason)
  }
}

public struct PendingFence: Equatable, Sendable {
  public let sequence: Int
  public let epoch: Int
  public let fullSuspend: Bool
  public let reason: String

  public init(sequence: Int, epoch: Int, fullSuspend: Bool, reason: String) {
    self.sequence = sequence
    self.epoch = epoch
    self.fullSuspend = fullSuspend
    self.reason = reason
  }
}

/// Coalesces rapid back-to-back fences across threads without ever skipping a pending fence or
/// losing a sticky full-suspend requirement.
public final class PendingFenceTracker: @unchecked Sendable {
  private let lock = NSLock()
  private var nextSequence = 0
  private var appliedSequence = 0
  private var latestEpoch = 0
  private var pendingFullSuspend = false
  private var latestReason = ""

  public init() {}

  @discardableResult
  public func record(epoch: Int, reason: String, fullSuspend: Bool) -> PendingFence {
    lock.lock(); defer { lock.unlock() }
    nextSequence += 1
    latestEpoch = max(latestEpoch, epoch)
    if fullSuspend { pendingFullSuspend = true }
    latestReason = reason
    return PendingFence(sequence: nextSequence, epoch: latestEpoch, fullSuspend: pendingFullSuspend, reason: latestReason)
  }

  public func takePending() -> PendingFence? {
    lock.lock(); defer { lock.unlock() }
    guard appliedSequence < nextSequence else { return nil }
    appliedSequence = nextSequence
    let pending = PendingFence(sequence: appliedSequence, epoch: latestEpoch, fullSuspend: pendingFullSuspend, reason: latestReason)
    pendingFullSuspend = false
    return pending
  }
}

/// Tracks whether interactions on a tab came from a remote viewer/agent versus confirmed local
/// person interaction, so remote-triggered dialogs/choosers never receive the local-person fence
/// exemption even when the tab is interactively mounted. Once a remote interaction occurs,
/// ownership stays remote until an explicit local person interaction occurs (never by timer).
public struct TabInteractionOrigin: Equatable, Sendable {
  public private(set) var activeRemoteActions = 0
  public private(set) var lastRemoteInteractionAt: TimeInterval?
  public private(set) var lastPersonTouchAt: TimeInterval?

  public init() {}

  public mutating func beginRemoteAction(at now: TimeInterval) {
    activeRemoteActions += 1
    lastRemoteInteractionAt = now
  }

  public mutating func endRemoteAction(at now: TimeInterval) {
    activeRemoteActions = max(0, activeRemoteActions - 1)
    lastRemoteInteractionAt = now
  }

  public mutating func recordRemoteInteraction(at now: TimeInterval) {
    lastRemoteInteractionAt = now
  }

  public mutating func recordPersonTouch(at now: TimeInterval) {
    lastPersonTouchAt = now
    if activeRemoteActions == 0 {
      lastRemoteInteractionAt = nil
    }
  }

  public mutating func reset() {
    activeRemoteActions = 0
    lastRemoteInteractionAt = nil
    lastPersonTouchAt = nil
  }

  public func isPersonOwned(
    mountedInteractive: Bool,
    hasActiveRemoteAttachment: Bool = false,
    now: TimeInterval = 0
  ) -> Bool {
    guard mountedInteractive else { return false }
    if activeRemoteActions > 0 || hasActiveRemoteAttachment { return false }
    if let remoteAt = lastRemoteInteractionAt {
      if let personAt = lastPersonTouchAt, personAt > remoteAt {
        return true
      }
      return false
    }
    return true
  }
}

/// Save enough of the viewport for the tab transition. The grid clips the picture itself.
/// Match the Host's pixel limits before WebKit allocates the snapshot.
public enum PreviewCapturePolicy {
  static func layout(bounds: CGRect, screenScale: Double, maxWidth: Double) -> (rect: CGRect, width: Double)? {
    let size = bounds.size
    guard size.width.isFinite, size.height.isFinite, size.width >= 1, size.height >= 1,
      screenScale.isFinite, screenScale >= 1 else { return nil }
    let requested = maxWidth.isFinite ? max(64, min(512, maxWidth.rounded())) : 512
    var rect = bounds
    rect.size.height = min(size.height, size.width * 2.5)
    let width = min(requested, size.width * screenScale, 640 * size.width / rect.size.height).rounded(.down)
    return (rect, width)
  }

  public static func matches(
    actualGeneration: Int,
    actualDocumentId: String,
    expectedGeneration: Int?,
    expectedDocumentId: String?
  ) -> Bool {
    guard !actualDocumentId.isEmpty else { return false }
    if let expectedGeneration, actualGeneration != expectedGeneration { return false }
    if let expectedDocumentId, actualDocumentId != expectedDocumentId { return false }
    return true
  }
}

/// Decides whether `mountTab` must re-attach the WebView into the target host.
/// Even when cached `tabId` and `hostId` match, actual parent-view attachment MUST be checked
/// and restored (for example after native parked the WebView on window detach).
public enum MountAttachmentPolicy {
  public static func needsReattach(
    cachedTabId: String?,
    requestedTabId: String,
    cachedHostId: String?,
    requestedHostId: String,
    actualParentMatchesHost: Bool
  ) -> Bool {
    !actualParentMatchesHost || cachedTabId != requestedTabId || cachedHostId != requestedHostId
  }
}

/// Validates restoring or live-adopting an existing native tab onto a replacement session.
public enum TabAdoptionPolicy {
  public static func validate(
    epoch: Int,
    allocationEpoch: Int,
    residency: TabResidency,
    adoptLive: Bool,
    currentSessionId: String,
    currentGeneration: Int,
    restoreSessionId: String,
    restoreGeneration: Int,
    tabStoreHandle: String,
    requestedStoreHandle: String?,
    isGuestTab: Bool,
    localGuestViewer: Bool = false
  ) throws {
    let allowLive = adoptLive && (isGuestTab ? localGuestViewer : requestedStoreHandle != nil)
    let validEpoch = allowLive ? epoch >= allocationEpoch : epoch > allocationEpoch
    guard validEpoch else { throw BrowserRefusal.forbidden }
    guard residency != .live || allowLive else { throw BrowserRefusal.forbidden }
    guard currentSessionId == restoreSessionId, currentGeneration == restoreGeneration else {
      throw BrowserRefusal.forbidden
    }
    if let requestedStoreHandle {
      guard !isGuestTab, tabStoreHandle == requestedStoreHandle else { throw BrowserRefusal.forbidden }
    } else {
      guard isGuestTab else { throw BrowserRefusal.forbidden }
    }
  }
}

/// Decides whether a host view's layout change should resize its presented WebView.
/// Ordinary layout height reductions (Split View, Slide Over, paired Thread pane) resize the
/// WebView; a same-width height reduction is only skipped during active keyboard overlap.
public enum HostLayoutResizePolicy {
  public static func shouldResizeWebView(
    previousWidth: Double,
    previousHeight: Double,
    nextWidth: Double,
    nextHeight: Double,
    keyboardOverlapping: Bool
  ) -> Bool {
    guard previousWidth > 0, previousHeight > 0, nextWidth > 0, nextHeight > 0 else { return false }
    guard previousWidth != nextWidth || previousHeight != nextHeight else { return false }
    let isSameWidthHeightReduction = nextWidth == previousWidth && nextHeight < previousHeight
    if isSameWidthHeightReduction && keyboardOverlapping {
      return false
    }
    return true
  }
}

/// Keeps a page resting at its top pinned just under a changing top bar inset without
/// moving a page that the person has scrolled away from the top, overscrolled, or is refreshing.
public enum ObscuredInsetPin {
  public static func offset(
    previousTop: Double,
    nextTop: Double,
    offset: Double,
    tracking: Bool,
    refreshing: Bool = false
  ) -> Double? {
    guard !tracking, !refreshing, previousTop.isFinite, nextTop.isFinite, offset.isFinite else { return nil }
    guard abs(nextTop - previousTop) > 0.001 else { return nil }
    guard abs(offset - (-previousTop)) <= 0.5 else { return nil }
    let pinned = -nextTop
    return abs(pinned - offset) > 0.001 ? pinned : nil
  }
}

/// Tracks durable mutation progress during multi-profile deployment erasure.
/// Once any tombstone/store mutation has been committed, any subsequent failure MUST settle as
/// `BrowserRefusal.outcomeUnknown` rather than falling into a generic `not-actionable` error.
public struct DeploymentErasureTracker: Sendable {
  public private(set) var mutated = false

  public init() {}

  public mutating func markMutated() {
    mutated = true
  }

  public mutating func run<T>(_ operation: () throws -> T) throws -> T {
    do {
      let value = try operation()
      mutated = true
      return value
    } catch {
      if mutated { throw BrowserRefusal.outcomeUnknown }
      throw error
    }
  }

  public mutating func runAfterMutation<T>(_ operation: () throws -> T) throws -> T {
    do {
      return try operation()
    } catch {
      if mutated { throw BrowserRefusal.outcomeUnknown }
      throw error
    }
  }

  public mutating func runAsync<T>(_ operation: () async throws -> T) async throws -> T {
    do {
      let value = try await operation()
      mutated = true
      return value
    } catch {
      if mutated { throw BrowserRefusal.outcomeUnknown }
      throw error
    }
  }
}

/// Decides whether a WebContent process termination on a mounted active tab should reload in place
/// or fall back to discarding (protecting against rapid crash loops).
public struct ProcessRecoveryPolicy: Equatable, Sendable {
  public static let maxConsecutiveReloads = 2
  public static let windowSeconds: TimeInterval = 5.0
  public static let stableIntervalSeconds: TimeInterval = 10.0

  public private(set) var consecutiveTerminations = 0
  public private(set) var lastTerminationAt: TimeInterval?
  public private(set) var lastLoadFinishedAt: TimeInterval?

  public init() {}

  public mutating func shouldReloadInPlace(mountedActive: Bool, now: TimeInterval) -> Bool {
    guard mountedActive else {
      reset()
      return false
    }
    if let finishedAt = lastLoadFinishedAt,
       let lastTermination = lastTerminationAt,
       finishedAt >= lastTermination,
       now - finishedAt >= Self.stableIntervalSeconds {
      reset()
    }
    consecutiveTerminations += 1
    lastTerminationAt = now
    lastLoadFinishedAt = nil
    return consecutiveTerminations <= Self.maxConsecutiveReloads
  }

  /// Records that a load finished without immediately resetting the crash counter.
  /// The counter only resets once `stableIntervalSeconds` elapses after `didFinish` without
  /// another termination.
  public mutating func noteLoadFinished(at now: TimeInterval) {
    if consecutiveTerminations > 0 {
      lastLoadFinishedAt = now
    }
  }

  public mutating func reset() {
    consecutiveTerminations = 0
    lastTerminationAt = nil
    lastLoadFinishedAt = nil
  }
}

/// Maps unexpected Swift errors for the module bridge fail-closed to `outcome-unknown`.
/// Definite refusals must throw a typed `BrowserRefusal` or `PhoneBrowserFailure`.
public enum BrowserBridgeErrorCode {
  public static func map(_ error: Error) -> String {
    if let refusal = error as? BrowserRefusal {
      return refusal.rawValue
    }
    return BrowserRefusal.outcomeUnknown.rawValue
  }
}
