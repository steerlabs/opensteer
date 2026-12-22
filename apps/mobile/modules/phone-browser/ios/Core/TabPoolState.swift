public enum TabResidency: String, Codable, Sendable {
  case live, retained, discarded
}

public struct TabFencePlan: Equatable, Sendable {
  public let suspended: [String]
  public let evicted: [String]
  public let exempted: String?

  public init(suspended: [String], evicted: [String], exempted: String?) {
    self.suspended = suspended
    self.evicted = evicted
    self.exempted = exempted
  }
}

public struct TabPoolState: Sendable {
  public private(set) var tabs: [String: TabResidency] = [:]
  public private(set) var retained: [String] = []
  public private(set) var covered: String?
  public private(set) var visible: String?
  public let retainedLimit: Int

  /// iOS takes a page's process back by itself when memory runs short, and the page then returns
  /// where it was. This only bounds the views.
  public init(retainedLimit: Int = 9) {
    self.retainedLimit = max(0, retainedLimit)
  }

  public mutating func create(_ tab: String) throws {
    guard tabs[tab] == nil else { throw BrowserRefusal.invalidArgument }
    tabs[tab] = .discarded
  }

  /// A popup starts retained. Its opening never displaces the visible or the agent view.
  public mutating func createPopup(_ tab: String) throws -> [String] {
    guard retainedLimit > 0 else { throw BrowserRefusal.targetSuspended }
    try create(tab)
    return try suspend(tab)
  }

  public mutating func activate(_ tab: String, covered isCovered: Bool) throws {
    guard tabs[tab] != nil else { throw BrowserRefusal.targetClosed }
    let occupied = isCovered ? covered : visible
    guard occupied == nil || occupied == tab else { throw BrowserRefusal.targetSuspended }
    if visible == tab { visible = nil }
    if covered == tab { covered = nil }
    if isCovered { covered = tab } else { visible = tab }
    retained.removeAll { $0 == tab }
    tabs[tab] = .live
  }

  /// Lets the oldest pages go to make room, but never `next`, which is about to leave this list.
  /// With no page shown, as behind the tab grid, the one just left keeps the place it had.
  public mutating func suspend(_ tab: String, for next: String? = nil) throws -> [String] {
    guard let state = tabs[tab] else { throw BrowserRefusal.targetClosed }
    guard state != .retained else { return [] }
    if visible == tab { visible = nil }
    if covered == tab { covered = nil }
    tabs[tab] = .retained
    retained.append(tab)
    var evicted: [String] = []
    let room = retainedLimit + (visible == nil && next == nil ? 1 : 0)
    while retained.filter({ $0 != next }).count > room, let index = retained.firstIndex(where: { $0 != next }) {
      let oldest = retained.remove(at: index)
      tabs[oldest] = .discarded
      evicted.append(oldest)
    }
    return evicted
  }

  public mutating func discard(_ tab: String) throws {
    guard tabs[tab] != nil else { throw BrowserRefusal.targetClosed }
    if visible == tab { visible = nil }
    if covered == tab { covered = nil }
    retained.removeAll { $0 == tab }
    tabs[tab] = .discarded
  }

  public mutating func destroy(_ tab: String) throws {
    try discard(tab)
    tabs.removeValue(forKey: tab)
  }

  public mutating func memoryPressure() -> [String] {
    var released = retained
    if let covered { released.append(covered) }
    for tab in released { try? discard(tab) }
    return released
  }

  /// Synchronously suspends live tabs on a fence.
  /// When `exemptVisibleTab` is provided and matches the currently visible tab, that tab stays
  /// `.live` while every other `.live` tab is suspended to `.retained` (evicting oldest retained
  /// tabs past `retainedLimit`). On teardown fences pass `nil` to suspend all live tabs.
  public mutating func applyFence(exemptVisibleTab: String? = nil) -> TabFencePlan {
    var suspended: [String] = []
    var evicted: [String] = []
    var exempted: String? = nil
    let liveTabs = tabs.compactMap { id, residency -> String? in
      residency == .live ? id : nil
    }.sorted()
    for id in liveTabs {
      if let exempt = exemptVisibleTab, id == exempt, visible == id {
        exempted = id
        continue
      }
      suspended.append(id)
      if let released = try? suspend(id) {
        evicted.append(contentsOf: released)
      }
    }
    return TabFencePlan(suspended: suspended, evicted: evicted, exempted: exempted)
  }
}
