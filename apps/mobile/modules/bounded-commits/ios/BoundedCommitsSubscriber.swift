import ExpoModulesCore

/// The app delegate made React Native's factory, which set its flags; the scene has yet to start it.
public final class BoundedCommitsSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    OpensteerBoundReactCommits()
    return true
  }
}
