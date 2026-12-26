import { codeFrames, errorOrigin } from "@opensteer/protocol";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { desktopBridge } from "../desktop/desktop-bridge.js";
import { StartupFailure } from "./onboarding-card.js";

function reportFailure(error: unknown, componentStack: string | null | undefined) {
  try {
    void desktopBridge()
      ?.reportRendererFailure?.({
        componentFrames: codeFrames(componentStack),
        ...errorOrigin(error),
      })
      .catch(() => undefined);
  } catch {
    /* Logging cannot stand between the person and the way back. */
  }
}

/** A render failure unmounts the whole page, so this leaves a way back instead of nothing. */
export class AppErrorBoundary extends Component<
  { readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    reportFailure(error, info.componentStack);
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <StartupFailure
        description="Reload to pick up where you left off."
        onRetry={() => window.location.reload()}
        retryLabel="Reload"
        title="Something went wrong"
      />
    );
  }
}
