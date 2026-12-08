import { browserViewportFits } from "@opensteer/protocol";
import type { BrowserViewerSurface } from "@opensteer/protocol/browser-tabs";
import { useEffect, useRef } from "react";

/** Where the page switches to regular-width chrome and may follow the stage. */
export const regularWidth = 600;

interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

export function restedBrowserViewport(rested: ViewportSize): ViewportSize | null {
  const width = Math.round(rested.width);
  const height = Math.round(rested.height);
  return width > 0 && height > 0 && browserViewportFits(width, height) ? { width, height } : null;
}

/** Announce only the settled size of a regular-width page this viewer can size. */
export function useBrowserViewportFollow({
  enabled,
  pageWidth,
  size,
  sizeOwner,
  sizedByAgent,
  follow,
}: {
  readonly enabled: boolean;
  readonly pageWidth: number;
  readonly size: ViewportSize | null;
  readonly sizeOwner: BrowserViewerSurface["sizeOwner"];
  readonly sizedByAgent: boolean;
  /** Changes identity when the host, session, or tab changes. */
  readonly follow: (size: ViewportSize) => boolean;
}) {
  const lastSent = useRef<ViewportSize | null>(null);
  const previousOwner = useRef(sizeOwner);
  const eligible = enabled && pageWidth >= regularWidth && !sizedByAgent && sizeOwner !== "other";
  const previousEligible = useRef(eligible);
  const width = size?.width;
  const height = size?.height;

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
    if (lastSent.current?.width === width && lastSent.current.height === height) return;
    const timer = setTimeout(() => {
      const next = { width, height };
      if (follow(next)) lastSent.current = next;
    }, 150);
    return () => clearTimeout(timer);
  }, [eligible, follow, height, sizeOwner, width]);
}
