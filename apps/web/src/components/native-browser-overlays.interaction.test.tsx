// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  DesktopBrowserPresentationIdSchema,
  DesktopBrowserPresentationTargetSchema,
  type DesktopBrowserOverlayInput,
} from "@opensteer/protocol/desktop";
import {
  nativeBrowserPresented,
  onNextNativeBrowserPlacement,
  useNativeBrowserLayer,
  useNativeBrowserOverlay,
} from "./native-browser-overlays.js";
import { Popover } from "./popover.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  nativeBrowserPresented(null);
  Reflect.deleteProperty(window, "opensteerDesktop");
  document.body.replaceChildren();
});

it("acquires and releases a single-window overlay token and notifies layer subscribers only on state transitions", async () => {
  const calls: string[] = [];
  const acquired: DesktopBrowserOverlayInput[] = [];
  const released: DesktopBrowserOverlayInput[] = [];
  const presentationId = DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID());

  Reflect.set(window, "opensteerDesktop", {
    browserPresentation: {
      acquireOverlay: vi.fn(async (input: DesktopBrowserOverlayInput) => {
        calls.push("acquire");
        acquired.push(input);
      }),
      releaseOverlay: vi.fn(async (input: DesktopBrowserOverlayInput) => {
        calls.push("release");
        released.push(input);
      }),
    },
  });

  const target = DesktopBrowserPresentationTargetSchema.parse({ presentationId, revision: 1 });
  nativeBrowserPresented(target);

  let renders = 0;
  let observedLayer: ReturnType<typeof useNativeBrowserLayer> | null = null;
  let observedReady = false;

  function LayerOnly() {
    renders += 1;
    observedLayer = useNativeBrowserLayer();
    return null;
  }

  function OverlayProbe({ open }: { readonly open: boolean }) {
    observedReady = useNativeBrowserOverlay(open);
    return null;
  }

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  await act(async () => {
    root!.render(createElement(LayerOnly));
  });
  expect(observedLayer).toEqual({ live: true, raised: false, overlayOpen: false });
  const rendersBeforeResize = renders;

  // Repeated resize placement events must NOT re-render useNativeBrowserLayer() subscribers,
  // while one-shot placement waiters still fire cleanly.
  const placementWaiter = vi.fn();
  const stopWaiting = onNextNativeBrowserPlacement(placementWaiter);
  nativeBrowserPresented(target);
  nativeBrowserPresented(target);
  nativeBrowserPresented(target);
  stopWaiting();
  expect(placementWaiter).toHaveBeenCalledOnce();
  expect(renders).toBe(rendersBeforeResize);

  // Opening an overlay raises appView in main and marks the layer raised/open.
  await act(async () => {
    root!.render(
      createElement(
        "div",
        null,
        createElement(LayerOnly),
        createElement(OverlayProbe, { open: true }),
      ),
    );
  });
  await vi.waitFor(() => {
    expect(calls).toEqual(["acquire"]);
    expect(observedReady).toBe(true);
    expect(observedLayer).toEqual({ live: true, raised: true, overlayOpen: true });
  });

  // Closing releases the same overlay token and restores the native layer.
  await act(async () => {
    root!.render(
      createElement(
        "div",
        null,
        createElement(LayerOnly),
        createElement(OverlayProbe, { open: false }),
      ),
    );
  });
  await vi.waitFor(() => {
    expect(calls).toEqual(["acquire", "release"]);
    expect(observedLayer).toEqual({ live: true, raised: false, overlayOpen: false });
  });
  expect(released[0]?.overlayId).toBe(acquired[0]?.overlayId);
});

it("Popover acquires an overlay token before rendering visibly and releases it on unmount", async () => {
  const calls: string[] = [];
  const presentationId = DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID());

  Reflect.set(window, "opensteerDesktop", {
    browserPresentation: {
      acquireOverlay: vi.fn(async () => {
        calls.push("acquire");
      }),
      releaseOverlay: vi.fn(async () => {
        calls.push("release");
      }),
    },
  });

  nativeBrowserPresented(
    DesktopBrowserPresentationTargetSchema.parse({ presentationId, revision: 1 }),
  );

  const anchor = document.createElement("button");
  anchor.getClientRects = () =>
    [
      { left: 40, top: 660, right: 180, bottom: 692, width: 140, height: 32 },
    ] as unknown as DOMRectList;
  anchor.getBoundingClientRect = () =>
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
  document.body.append(anchor);

  const onClose = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  await act(async () => {
    root!.render(
      <Popover anchor={anchor} label="Model picker" onClose={onClose}>
        <button type="button">Model A</button>
      </Popover>,
    );
  });

  await vi.waitFor(() => {
    const panel = document.body.querySelector<HTMLElement>(".popover");
    expect(panel?.style.visibility).toBe("visible");
    expect(calls).toEqual(["acquire"]);
  });

  await act(async () => {
    root!.unmount();
  });
  root = undefined;
  await vi.waitFor(() => {
    expect(calls).toEqual(["acquire", "release"]);
  });
});

it("names an overlay's UI piece to the desktop after acquiring it, for diagnostics", async () => {
  const calls: string[] = [];
  const acquired: DesktopBrowserOverlayInput[] = [];
  const described: { overlayId: string; source: string }[] = [];
  Reflect.set(window, "opensteerDesktop", {
    browserPresentation: {
      acquireOverlay: vi.fn(async (input: DesktopBrowserOverlayInput) => {
        calls.push("acquire");
        acquired.push(input);
      }),
      releaseOverlay: vi.fn(async () => {
        calls.push("release");
      }),
      describeOverlay: vi.fn(async (input: { overlayId: string; source: string }) => {
        calls.push("describe");
        described.push(input);
      }),
    },
  });
  nativeBrowserPresented(
    DesktopBrowserPresentationTargetSchema.parse({
      presentationId: DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID()),
      revision: 1,
    }),
  );
  function Named() {
    useNativeBrowserOverlay(true, undefined, "omnibox");
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  await act(async () => {
    root!.render(createElement(Named));
  });

  expect(calls).toEqual(["acquire", "describe"]);
  expect(described).toEqual([{ overlayId: acquired[0]!.overlayId, source: "omnibox" }]);
});
