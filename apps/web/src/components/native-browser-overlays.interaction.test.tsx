// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { BrowserSurfaceIdSchema } from "@opensteer/core";
import {
  DesktopBrowserPresentationIdSchema,
  DesktopBrowserPresentationTargetSchema,
  type DesktopBrowserOverlayBacking,
  type DesktopBrowserOverlayInput,
  type DesktopBrowserOverlayMode,
} from "@opensteer/protocol/desktop";
import {
  nativeBrowserPresented,
  notifyNativeBrowserOutsidePointer,
  useNativeBrowserBacking,
  useNativeBrowserLayer,
  useNativeBrowserOverlay,
} from "./native-browser-overlays.js";
import { Popover } from "./popover.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
const originalCreateImageBitmap = globalThis.createImageBitmap;
const originalRaf = globalThis.requestAnimationFrame;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  nativeBrowserPresented(null);
  Reflect.deleteProperty(window, "opensteerDesktop");
  if (originalCreateImageBitmap) globalThis.createImageBitmap = originalCreateImageBitmap;
  else Reflect.deleteProperty(globalThis, "createImageBitmap");
  if (originalRaf) globalThis.requestAnimationFrame = originalRaf;
  document.body.replaceChildren();
});

it("keeps ambient overlays instant without capturing backing, and captures/paints backing before covering overlays", async () => {
  const calls: string[] = [];
  const acquired: DesktopBrowserOverlayInput[] = [];
  const released: DesktopBrowserOverlayInput[] = [];
  const closedBitmaps: number[] = [];
  const presentationId = DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID());
  const surfaceId = BrowserSurfaceIdSchema.parse("bsf_00000000-0000-4000-8000-000000000001");

  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    queueMicrotask(() => cb(performance.now()));
    return 1;
  }) as typeof requestAnimationFrame;

  let bitmapId = 0;
  globalThis.createImageBitmap = vi.fn(async () => {
    const id = ++bitmapId;
    return {
      width: 1600,
      height: 1400,
      close: () => {
        closedBitmaps.push(id);
      },
    } as unknown as ImageBitmap;
  });

  Reflect.set(window, "opensteerDesktop", {
    browserPresentation: {
      captureOverlayBacking: vi.fn(async (): Promise<DesktopBrowserOverlayBacking> => {
        calls.push("capture");
        return {
          bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
          height: 1400,
          mimeType: "image/jpeg",
          presentationId,
          revision: 1,
          surfaceId,
          width: 1600,
        };
      }),
      acquireOverlay: vi.fn(async (input: DesktopBrowserOverlayInput) => {
        calls.push(`acquire:${input.mode ?? "cover"}`);
        acquired.push(input);
      }),
      releaseOverlay: vi.fn(async (input: DesktopBrowserOverlayInput) => {
        calls.push("release");
        released.push(input);
      }),
    },
  });

  nativeBrowserPresented(
    DesktopBrowserPresentationTargetSchema.parse({ presentationId, revision: 1 }),
    { bounds: { x: 400, y: 60, width: 800, height: 700 }, surfaceId },
  );

  const onOutsidePointer = vi.fn();
  let observedLayer: ReturnType<typeof useNativeBrowserLayer> | null = null;
  let observedBacking: ReturnType<typeof useNativeBrowserBacking> = null;
  let observedReady = false;

  function Probe({ mode }: { readonly mode: DesktopBrowserOverlayMode }) {
    observedLayer = useNativeBrowserLayer();
    observedBacking = useNativeBrowserBacking();
    observedReady = useNativeBrowserOverlay(true, { mode, onOutsidePointer });
    return null;
  }

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  // 1. Ambient overlay: ready synchronously, NO backing capture, raised stays false, outside clicks notify!
  await act(async () => {
    root!.render(createElement(Probe, { mode: "ambient" }));
  });
  expect(observedReady).toBe(true);
  expect(observedBacking).toBeNull();
  expect(observedLayer).toMatchObject({ live: true, raised: false, overlayOpen: true });
  expect(calls).toEqual(["acquire:ambient"]);

  notifyNativeBrowserOutsidePointer();
  expect(onOutsidePointer).toHaveBeenCalledOnce();

  // 2. Upgrading same overlay to "cover" captures backing BEFORE calling acquireOverlay("cover").
  await act(async () => {
    root!.render(createElement(Probe, { mode: "cover" }));
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(calls).toEqual(["acquire:ambient", "capture", "acquire:cover"]);
  expect(observedBacking).not.toBeNull();
  expect(observedLayer).toMatchObject({ live: true, raised: true, overlayOpen: true });
  expect(acquired[0]?.overlayId).toBe(acquired[1]?.overlayId);

  // 3. Unmounting releases overlay in main BEFORE clearing & closing the backing bitmap.
  await act(async () => {
    root!.unmount();
    await new Promise((r) => setTimeout(r, 10));
  });
  root = undefined;
  expect(calls).toEqual(["acquire:ambient", "capture", "acquire:cover", "release"]);
  expect(released).toHaveLength(1);
  expect(released[0]?.overlayId).toBe(acquired[0]?.overlayId);
  expect(closedBitmaps).toEqual([1]);
});

it("Popover uses ambient mode when outside the browser pane and cover mode with backing when overlapping", async () => {
  const calls: string[] = [];
  const presentationId = DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID());
  const surfaceId = BrowserSurfaceIdSchema.parse("bsf_00000000-0000-4000-8000-000000000001");

  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    queueMicrotask(() => cb(performance.now()));
    return 1;
  }) as typeof requestAnimationFrame;
  globalThis.createImageBitmap = vi.fn(async () => ({
    width: 1600,
    height: 1400,
    close: vi.fn(),
  })) as unknown as typeof createImageBitmap;

  Reflect.set(window, "opensteerDesktop", {
    browserPresentation: {
      captureOverlayBacking: vi.fn(async (): Promise<DesktopBrowserOverlayBacking> => {
        calls.push("capture");
        return {
          bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
          height: 1400,
          mimeType: "image/jpeg",
          presentationId,
          revision: 1,
          surfaceId,
          width: 1600,
        };
      }),
      acquireOverlay: vi.fn(async (input: DesktopBrowserOverlayInput) => {
        calls.push(`acquire:${input.mode ?? "cover"}`);
      }),
      releaseOverlay: vi.fn(async () => {
        calls.push("release");
      }),
    },
  });

  nativeBrowserPresented(
    DesktopBrowserPresentationTargetSchema.parse({ presentationId, revision: 1 }),
    { bounds: { x: 420, y: 60, width: 800, height: 700 }, surfaceId },
  );

  // 1. Anchor in chat pane (x: 40..180, y: 660..692) -> popover opens above at x: 40..280, y: 452..652 (outside x >= 420!)
  const chatAnchor = document.createElement("button");
  chatAnchor.getClientRects = () =>
    [
      { left: 40, top: 660, right: 180, bottom: 692, width: 140, height: 32 },
    ] as unknown as DOMRectList;
  chatAnchor.getBoundingClientRect = () =>
    ({
      left: 40,
      top: 660,
      right: 180,
      bottom: 692,
      width: 140,
      height: 32,
      x: 40,
      y: 660,
      toJSON: () => ({}),
    }) as DOMRect;
  document.body.append(chatAnchor);

  const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains("popover")) {
      return {
        left: 0,
        top: 0,
        right: 240,
        bottom: 200,
        width: 240,
        height: 200,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return origGetBoundingClientRect.call(this);
  };

  try {
    const onClose = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <Popover anchor={chatAnchor} label="Model picker" onClose={onClose}>
          <button type="button">Model A</button>
        </Popover>,
      );
      await new Promise((r) => setTimeout(r, 10));
    });

    const panel = document.body.querySelector<HTMLElement>(".popover");
    expect(panel?.style.visibility).toBe("visible");
    expect(calls).toEqual(["acquire:ambient"]);

    // Clicking on the live PageStage dismisses the ambient popover cleanly!
    notifyNativeBrowserOutsidePointer();
    expect(onClose).toHaveBeenCalledOnce();

    await act(async () => {
      root!.unmount();
      await new Promise((r) => setTimeout(r, 10));
    });
    root = undefined;
    expect(calls).toEqual(["acquire:ambient", "release"]);

    // 2. Anchor in browser toolbar (x: 1000..1032, y: 20..52, below=true) -> drops down over x >= 420, y >= 60!
    calls.length = 0;
    const browserAnchor = document.createElement("button");
    browserAnchor.getClientRects = () =>
      [
        { left: 1000, top: 20, right: 1032, bottom: 52, width: 32, height: 32 },
      ] as unknown as DOMRectList;
    browserAnchor.getBoundingClientRect = () =>
      ({
        left: 1000,
        top: 20,
        right: 1032,
        bottom: 52,
        width: 32,
        height: 32,
        x: 1000,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.append(browserAnchor);

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <Popover anchor={browserAnchor} below label="Browser options" onClose={vi.fn()}>
          <button type="button">Downloads</button>
        </Popover>,
      );
      await new Promise((r) => setTimeout(r, 10));
    });

    const browserPanel = document.body.querySelector<HTMLElement>(".popover");
    expect(browserPanel?.style.visibility).toBe("visible");
    expect(calls).toEqual(["capture", "acquire:cover"]);
  } finally {
    HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
  }
});
