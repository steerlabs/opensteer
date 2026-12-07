import Foundation

public enum PhoneLifecyclePhase: String, Equatable, Sendable {
  case active
  case interrupted
  case background
}

public struct PhoneLifecycleState: Equatable, Sendable {
  public let phase: PhoneLifecyclePhase
  public let seq: Int

  public init(phase: PhoneLifecyclePhase, seq: Int) {
    self.phase = phase
    self.seq = seq
  }

  public var dictionary: [String: Any] {
    ["phase": phase.rawValue, "seq": seq]
  }
}

/// Single authoritative native lifecycle state owner with strictly monotonic sequence numbers.
public final class PhoneLifecycle: @unchecked Sendable {
  private let lock = NSRecursiveLock()
  private var state: PhoneLifecycleState
  private var listeners: [(id: UUID, callback: (PhoneLifecycleState) -> Void)] = []

  public init(initialPhase: PhoneLifecyclePhase = .active) {
    self.state = PhoneLifecycleState(phase: initialPhase, seq: 1)
  }

  public var current: PhoneLifecycleState {
    lock.withLock { state }
  }

  @discardableResult
  public func transition(to phase: PhoneLifecyclePhase) -> PhoneLifecycleState? {
    let next: PhoneLifecycleState?
    let callbacks: [(PhoneLifecycleState) -> Void]
    lock.lock()
    if state.phase == phase {
      next = nil
      callbacks = []
    } else {
      let updated = PhoneLifecycleState(phase: phase, seq: state.seq + 1)
      state = updated
      next = updated
      callbacks = listeners.map(\.callback)
    }
    lock.unlock()
    if let next {
      for callback in callbacks { callback(next) }
    }
    return next
  }

  @discardableResult
  public func subscribe(_ listener: @escaping (PhoneLifecycleState) -> Void) -> () -> Void {
    let id = UUID()
    lock.withLock { listeners.append((id: id, callback: listener)) }
    return { [weak self] in
      self?.lock.withLock { self?.listeners.removeAll { $0.id == id } }
    }
  }
}
