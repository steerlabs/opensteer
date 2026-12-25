import type { HostClient } from "@opensteer/client/host";
import type { TabTarget } from "@opensteer/core";
import { browserViewportFits } from "@opensteer/protocol";
import type { BrowserViewerSurface } from "@opensteer/protocol/browser-tabs";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { NativeLayoutMetrics } from "../../modules/native-layout/index.js";

/** Where a pane switches to regular-width chrome. */
export const regularWidth = 600;
const desktopWidth = 980;

interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

/**
 * With navigation on the side, UIKit can still add a header inset to its
 * child controller. Only the window and physical obstructions cover the top
 * of a place across the whole window, however far the keyboard shortens it
 * from its foot, or lifts it for a frame as it comes up. A narrower or lower
 * pane still owns its own safe area.
 */
export function placeTopInset(
  pane: ViewportSize & { readonly x: number; readonly y: number },
  paneTop: number,
  clearance: number,
  window: NativeLayoutMetrics | null,
): number {
  return window &&
    window.verticalBarEdge !== "none" &&
    pane.x === 0 &&
    pane.y <= 0 &&
    pane.width === window.width
    ? Math.max(window.safeArea.top, clearance)
    : paneTop;
}

export interface PageViewport extends ViewportSize {
  readonly mobile?: true;
}

export function restedBrowserViewport(rested: ViewportSize): ViewportSize | null {
  const width = Math.round(rested.width);
  const height = Math.round(rested.height);
  return width > 0 && height > 0 && browserViewportFits(width, height) ? { width, height } : null;
}

/** Both local and streamed pages take the same size hint. An explicit target always wins. */
export function withOpeningViewport(target: TabTarget, size?: ViewportSize): TabTarget {
  if (target.kind !== "page" || target.viewport || !size) return target;
  const viewport = restedBrowserViewport(size);
  return viewport ? { ...target, viewport } : target;
}

/**
 * One CSS pixel per point for a phone. An explicit desktop request also needs a desktop
 * layout width for sites with responsive breakpoints. Keep the aspect ratio so input,
 * the captured page and the displayed picture continue to describe the same rectangle.
 */
export function pageViewport(
  rested: ViewportSize,
  supportsMobile: boolean,
  desktop: boolean,
): PageViewport | null {
  const size = restedBrowserViewport(rested);
  if (!size || !supportsMobile || size.width >= regularWidth) return size;
  if (!desktop) return { ...size, mobile: true };
  const height = Math.round((size.height * desktopWidth) / size.width);
  return browserViewportFits(desktopWidth, height) ? { width: desktopWidth, height } : size;
}

// A tab can outlive its page component. Don't persist a browsing choice to a shared computer.
const desktopSites = new WeakMap<HostClient, { tabs: Set<string>; listeners: Set<() => void> }>();

function desktopSitesFor(client: HostClient) {
  let store = desktopSites.get(client);
  if (!store) {
    store = { tabs: new Set(), listeners: new Set() };
    desktopSites.set(client, store);
  }
  return store;
}

export function useDesktopSite(client: HostClient, tabId: string) {
  // A page can also be open further down the navigation stack.
  const { tabs, listeners } = desktopSitesFor(client);
  const subscribe = useCallback(
    (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    [listeners],
  );
  const read = () => tabs.has(tabId);
  const desktop = useSyncExternalStore(subscribe, read, read);
  const choose = (next: boolean) => {
    if (next === read()) return;
    if (next) {
      const listed = client.getSnapshot().tabs;
      for (const id of tabs) if (!listed.get(id)) tabs.delete(id);
      tabs.add(tabId);
    } else tabs.delete(tabId);
    for (const listener of listeners) listener();
  };
  return { desktop, choose };
}

/** Report settled sizes only. Older runtimes keep their existing, explicit phone Fit action. */
export function useBrowserViewportFollow({
  enabled,
  pageWidth,
  size,
  sizeOwner,
  agentInControl,
  supportsMobile,
  follow,
}: {
  readonly enabled: boolean;
  readonly pageWidth: number;
  readonly size: PageViewport | null;
  readonly sizeOwner: BrowserViewerSurface["sizeOwner"];
  readonly agentInControl: boolean;
  readonly supportsMobile?: boolean;
  /** Changes identity when the host, session, or tab changes. */
  readonly follow: (size: PageViewport) => boolean;
}) {
  const lastSent = useRef<PageViewport | null>(null);
  const previousOwner = useRef(sizeOwner);
  const eligible =
    enabled &&
    (pageWidth >= regularWidth || supportsMobile === true) &&
    !agentInControl &&
    sizeOwner !== "other";
  const previousEligible = useRef(eligible);
  const width = size?.width;
  const height = size?.height;
  const mobile = size?.mobile;

  useEffect(() => {
    lastSent.current = null;
  }, [follow]);
  useEffect(() => {
    if (
      (eligible && !previousEligible.current) ||
      (previousOwner.current === "self" && sizeOwner !== "self") ||
      (previousOwner.current === "other" && sizeOwner === "none")
    ) {
      lastSent.current = null;
    }
    previousEligible.current = eligible;
    previousOwner.current = sizeOwner;
    if (!eligible || width === undefined || height === undefined) return;
    const alreadySent = () =>
      lastSent.current?.width === width &&
      lastSent.current.height === height &&
      lastSent.current.mobile === mobile;
    if (alreadySent()) return;
    const timer = setTimeout(() => {
      // Fit can explicitly claim this size during the settling interval.
      if (alreadySent()) return;
      const next: PageViewport = { width, height, ...(mobile ? { mobile } : {}) };
      if (follow(next)) lastSent.current = next;
    }, 150);
    return () => clearTimeout(timer);
  }, [eligible, follow, height, mobile, sizeOwner, width]);
  return (claimed: PageViewport) => {
    lastSent.current = claimed;
  };
}
