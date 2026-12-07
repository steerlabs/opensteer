import type { MediaSubscribeTarget } from "@opensteer/media";
import type { Tab } from "@opensteer/core";
import type { ComputerView, TabViewer } from "@opensteer/protocol";

/**
 * The media target that shows one of the person's tabs, the same on every platform: a page by the
 * browser session this device's view of it is bound to (`HostClient.tabViewer`), null until it is;
 * a window tab by the tab itself, which the Home resolves to the live capture that holds that
 * exact window. A phone's screen shows on the display socket until phones move to the media
 * plane, so a phone tab has no media target here. An app tab has no picture.
 */
export function mediaTargetForTab(
  tab: Pick<Tab, "tabId" | "kind">,
  viewer: TabViewer | null,
): MediaSubscribeTarget | null {
  switch (tab.kind) {
    case "page":
      return viewer?.kind === "page"
        ? { kind: "browser", sessionId: viewer.sessionId, surfaceId: viewer.surfaceId }
        : null;
    case "window":
      return { kind: "display", source: { kind: "tab", tabId: tab.tabId } };
    case "phone":
    case "app":
    case "plugin":
      return null;
  }
}

/** A task's Watch: the session's current window of `appKey`, or its phone's screen without one. */
export function mediaTargetForTaskSession(
  sessionId: string,
  appKey?: string | null,
): MediaSubscribeTarget {
  return {
    kind: "display",
    source: { kind: "task-session", sessionId, ...(appKey ? { appKey } : {}) },
  };
}

/** A person's Take over: the window or screen bound to that owner view's generation. */
export function mediaTargetForOwnerView(
  view: Pick<ComputerView, "viewId" | "generation">,
): MediaSubscribeTarget {
  return {
    kind: "display",
    source: { kind: "owner-view", viewId: view.viewId, generation: view.generation },
  };
}
