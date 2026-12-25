import ExpoModulesCore
import UIKit

/// Draws its children in a window of their own and hides the app's others for as long as it is
/// there. A sheet, a picker or an alert belongs to one of those: it needs no closing, can't come up
/// over this one, and is as it was once this is gone.
final class OnlyWindowView: ExpoView {
  /// Where React Native opens its alerts. The one that opened last at a level is in front.
  private static let level = UIWindow.Level.alert + 1

  private let content = UIViewController()
  private var own: UIWindow?
  private var others: [UIWindow] = []
  private weak var key: UIWindow?
  private var touches: UIGestureRecognizer?

  override func mountChildComponentView(_ childComponentView: UIView, index: Int) {
    content.view.insertSubview(childComponentView, at: index)
  }

  override func unmountChildComponentView(_ childComponentView: UIView, index: Int) {
    childComponentView.removeFromSuperview()
  }

  override func didMoveToSuperview() {
    super.didMoveToSuperview()
    if superview == nil { giveBack() } else { takeOver() }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    // The app's first window can come after its views.
    if superview != nil { takeOver() }
  }

  private func takeOver() {
    guard own == nil, let scene = window?.windowScene ?? Self.scene() else { return }
    key = scene.keyWindow
    // The keyboard's window has a level of its own, and goes when nobody types.
    others = scene.windows.filter {
      !$0.isHidden && ($0.windowLevel == .normal || $0.windowLevel == Self.level)
    }
    let own = UIWindow(windowScene: scene)
    own.windowLevel = Self.level
    own.overrideUserInterfaceStyle = key?.overrideUserInterfaceStyle ?? .unspecified
    own.rootViewController = content
    self.own = own
    touches = SurfaceTouches.attach(to: content.view)
    for window in others { window.endEditing(true) }
    own.makeKeyAndVisible()
    for window in others { window.isHidden = true }
    UIAccessibility.post(notification: .screenChanged, argument: content.view)
  }

  private func giveBack() {
    guard let own else { return }
    for window in others { window.isHidden = false }
    key?.makeKey()
    others = []
    own.isHidden = true
    own.windowScene = nil
    self.own = nil
    if let touches { SurfaceTouches.detach(touches, from: content.view) }
    touches = nil
    UIAccessibility.post(notification: .screenChanged, argument: nil)
  }

  private static func scene() -> UIWindowScene? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    return scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
  }
}
