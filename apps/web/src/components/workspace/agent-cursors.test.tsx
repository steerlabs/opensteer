// @vitest-environment happy-dom
import type { BrowserFrameView, PlaceActivity } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { BrowserSurfaceIdSchema, createId } from "@opensteer/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AgentCursors } from "./agent-cursors.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it.each([
  ["middle", 400, "600.38px, 494.78px"],
  ["middle", 800, "500.25px, 269.50px"],
  ["viewfinder", 800, "600.38px, 450.28px"],
] as const)(
  "aims %s cursors through the drawn capture of a %d px viewport",
  async (variant, viewportWidth, at) => {
    const hostClient = new MockHostClient({ latencyMs: 0 });
    const surfaceId = BrowserSurfaceIdSchema.parse("page-1");
    const picture: BrowserFrameView = {
      header: {
        surfaceId,
        geometryRevision: 1,
        viewportWidth,
        viewportHeight: viewportWidth === 400 ? 300 : 600,
        rasterWidth: 800,
        rasterHeight: 600,
        capture: { width: 400, height: 300, revision: 7 },
      },
    };
    const activity: PlaceActivity = {
      placeKey: surfaceId,
      tabId: surfaceId,
      threadId: createId("thread"),
      runId: createId("run"),
      geometryRevision: 1,
      generation: 1,
      order: 1,
      seq: 1,
      at: 1,
      expiresAt: 1001,
      pointer: viewportWidth === 400 ? { x: 0.75, y: 0.75 } : { x: 0.375, y: 0.375 },
    };
    vi.spyOn(hostClient, "placeActivity").mockReturnValue([activity]);
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 800.5, 601));
    const node = document.createElement("div");
    const viewport = document.createElement("div");
    viewport.getBoundingClientRect = () => new DOMRect(0, 44.5, 800.5, 601);
    document.body.append(node);
    const root = createRoot(node);
    try {
      await hostClient.load();
      await act(async () =>
        root.render(
          <AgentCursors
            hostClient={hostClient}
            picture={picture}
            placeKey={surfaceId}
            sessionId="browser-a"
            tabId={surfaceId}
            variant={variant}
            {...(variant === "middle" ? { viewportRef: { current: viewport } } : {})}
          />,
        ),
      );
      const cursor = node.querySelector<HTMLElement>(".acur--on");
      expect(cursor?.style.transform).toBe(`translate3d(${at}, 0)`);
    } finally {
      act(() => root.unmount());
      hostClient.dispose();
      node.remove();
      rect.mockRestore();
    }
  },
);
