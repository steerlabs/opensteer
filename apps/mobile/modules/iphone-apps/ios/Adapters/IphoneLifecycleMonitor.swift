import Foundation
import UIKit

/// Single UIKit lifecycle observer for the entire iOS app.
/// All native runtimes (`IphoneExecutorRuntime`, `PhoneBrowserPool`, `PhoneBrowserServices`)
/// subscribe here instead of registering competing `UIApplication` observers.
@available(iOS 17, *)
public final class IphoneLifecycleMonitor: @unchecked Sendable {
  public static let shared = IphoneLifecycleMonitor()
  public let lifecycle: PhoneLifecycle
  private let lock = NSLock()
  private var installed = false
  private var observations: [NSObjectProtocol] = []
  private var terminateListeners: [(id: UUID, callback: () -> Void)] = []

  private init() {
    let initial: PhoneLifecyclePhase
    if Thread.isMainThread {
      initial = Self.phase(for: UIApplication.shared.applicationState)
    } else {
      initial = DispatchQueue.main.sync { Self.phase(for: UIApplication.shared.applicationState) }
    }
    self.lifecycle = PhoneLifecycle(initialPhase: initial)
  }

  public static func phase(for state: UIApplication.State) -> PhoneLifecyclePhase {
    switch state {
    case .active: return .active
    case .inactive: return .interrupted
    case .background: return .background
    @unknown default: return .background
    }
  }

  public var current: PhoneLifecycleState { lifecycle.current }

  @discardableResult
  public func subscribe(_ listener: @escaping (PhoneLifecycleState) -> Void) -> () -> Void {
    install()
    return lifecycle.subscribe(listener)
  }

  @discardableResult
  public func onTerminate(_ listener: @escaping () -> Void) -> () -> Void {
    install()
    let id = UUID()
    lock.lock(); terminateListeners.append((id: id, callback: listener)); lock.unlock()
    return { [weak self] in
      guard let self else { return }
      self.lock.lock(); self.terminateListeners.removeAll { $0.id == id }; self.lock.unlock()
    }
  }

  public func install() {
    lock.lock()
    if installed { lock.unlock(); return }
    installed = true
    lock.unlock()

    let center = NotificationCenter.default
    let mappings: [(Notification.Name, PhoneLifecyclePhase)] = [
      (UIApplication.didBecomeActiveNotification, .active),
      (UIApplication.willResignActiveNotification, .interrupted),
      (UIApplication.didEnterBackgroundNotification, .background),
    ]
    var created: [NSObjectProtocol] = mappings.map { name, phase in
      center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        self?.lifecycle.transition(to: phase)
      }
    }
    created.append(center.addObserver(forName: UIApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self else { return }
      self.lock.lock(); let listeners = self.terminateListeners.map(\.callback); self.lock.unlock()
      for listener in listeners { listener() }
    })
    lock.lock(); observations = created; lock.unlock()
  }
}
