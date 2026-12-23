import ExpoModulesCore
import UIKit

public final class ReaderFocusModule: Module {
  public func definition() -> ModuleDefinition {
    Name("OpensteerReaderFocus")
    View(ReaderFocusView.self) {}
  }
}

/// While it is in a window, VoiceOver reaches only the view it stands in. Everything beside that
/// view and beside each view around it is hidden, up to the window, and shown again when it goes.
/// What was hidden already is left to whoever hid it.
final class ReaderFocusView: ExpoView {
  private let outside = NSHashTable<UIView>.weakObjects()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    letGo()
    guard window != nil else { return }
    hold()
    // And what the same change of the screen is still putting beside it.
    DispatchQueue.main.async { [weak self] in
      if self?.window != nil { self?.hold() }
    }
  }

  private func hold() {
    var inside = superview
    while let view = inside, let around = view.superview {
      for beside in around.subviews where beside !== view && !beside.accessibilityElementsHidden {
        beside.accessibilityElementsHidden = true
        outside.add(beside)
      }
      inside = around
    }
  }

  private func letGo() {
    for view in outside.allObjects { view.accessibilityElementsHidden = false }
    outside.removeAllObjects()
  }
}
