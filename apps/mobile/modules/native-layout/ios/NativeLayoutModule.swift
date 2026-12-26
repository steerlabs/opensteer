import ExpoModulesCore

public final class NativeLayoutModule: Module {
  public func definition() -> ModuleDefinition {
    Name("OpensteerNativeLayout")

    View(LayoutMetricsView.self) {
      ViewName("LayoutMetrics")
      Events("onMetricsChange")
    }

    View(PaneBarInsetsView.self) {
      ViewName("PaneBarInsets")
      Events("onBarInsetsChange")
      Prop("geometry") { (view: PaneBarInsetsView, geometry: String?) in
        view.geometry = geometry ?? ""
      }
    }

    View(OnlyWindowView.self) {
      ViewName("OnlyWindow")
    }

    View(ScrollEdgeView.self) {
      ViewName("ScrollEdge")
      Prop("topEffect") { (view: ScrollEdgeView, effect: String?) in
        view.topEffect = effect ?? "automatic"
      }
      Prop("enabled") { (view: ScrollEdgeView, enabled: Bool?) in
        view.edgeEnabled = enabled ?? true
      }
    }
  }
}
