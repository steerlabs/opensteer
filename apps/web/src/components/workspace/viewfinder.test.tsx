// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createId, TabIdSchema, PlaceEnteredEventViewSchema } from "@opensteer/core";
import type { TabViewer } from "@opensteer/protocol";
import {
  type BrowserFrameView,
  type BrowserWatchState,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { RunPlaceStore } from "@opensteer/client/host";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol";
import { registerMediaPictureSource } from "../browser/browser-picture.js";
import {
  controlledPictures,
  scriptedPictures,
  viewerPictures,
} from "../browser/picture-source.test-support.js";
import type { MediaSubscribeTarget } from "@opensteer/client/media";
import { tabFixture, tabStoreFixture } from "@opensteer/client/test-support";
import { LivePlace } from "./viewfinder.js";
import { useRunPlacePicture } from "@opensteer/client/react";
import { RunPlacePictureScope } from "./run-place-picture.js";

function Picture({
  client,
  shown = true,
}: {
  readonly client: HostClient;
  /** The place's view is on screen; folded away, the conversation still holds its picture. */
  readonly shown?: boolean;
}) {
  const picture = useRunPlacePicture(client, threadId, runId, true, false);
  return (
    <RunPlacePictureScope
      decoding={null}
      enabled
      hostClient={client}
      picture={picture}
      threadId={threadId}
    >
      {shown ? <LivePlace hostClient={client} threadId={threadId} runId={runId} /> : null}
    </RunPlacePictureScope>
  );
}

vi.mock("./workspace-context.js", () => ({
  useOptionalWorkspace: () => null,
  useWorkspace: () => ({
    selection: { kind: "talk" },
    work: false,
    phone: false,
    dock: { open: true },
    highlight: { set() {} },
    nav: { showPlace() {} },
  }),
}));
vi.mock("./agent-cursors.js", () => ({ AgentCursors: () => null }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const threadId = createId("thread"),
  runId = createId("run");
const sessionId = "bsn_00000000-0000-4000-8000-000000000001";
const tabs = [
  tabFixture({ tabId: TabIdSchema.parse("page-1") }),
  tabFixture({ tabId: TabIdSchema.parse("page-2") }),
  tabFixture({ tabId: TabIdSchema.parse("window-1"), kind: "window" }),
];
const entry = (sequence: string, tabId: string, site: string | null = "https://example.com") =>
  PlaceEnteredEventViewSchema.parse({
    type: "place.entered",
    eventId: createId("event"),
    environmentId: createId("environment"),
    sequence,
    runId,
    threadId,
    createdAt: "2026-11-02T13:00:00.000Z",
    data: { tabId, title: `Page ${sequence}`, site },
  });
it("keeps the card and its watch lease through Request waits, reconnects and republished tabs, then switches on the next entry", async () => {
  const store = new RunPlaceStore();
  store.accept(entry("1", "page-1"));
  let snapshot = {
    connection: "connected",
    session: "authenticated",
    user: { id: "person" },
    machines: [],
    browserProfiles: [],
    runQueue: [{ id: runId, threadId, status: "running" }],
    tabs: tabStoreFixture(tabs),
  } as unknown as HostSnapshot;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  const viewers = new Map<string, TabViewer>();
  // Watching a Run's page first binds this device's view of it.
  const activateTab = vi.fn(async (tabId: string) => {
    const viewer = { kind: "page", sessionId, surfaceId: tabId } as TabViewer;
    viewers.set(tabId, viewer);
    notify();
    return viewer;
  });
  const release = vi.fn(),
    retain = vi.fn(() => release);
  const watchState = { status: "unavailable", error: null };
  const noActivity: never[] = [];
  const client = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    activateTab,
    tabViewer: (tabId: string) => viewers.get(tabId) ?? null,
    runPlace: store.get,
    subscribeRunPlace: store.subscribe,
    browserWatchFrames: { subscribe: () => () => {} },
    browserFrames: { subscribe: () => () => {} },
    browserWatchState: () => watchState,
    subscribeBrowserWatch: () => () => {},
    retainBrowserWatch: retain,
    readBrowserTabStill: async () => ({ still: null }),
    // The real store answers the same list until it changes.
    placeActivity: () => noActivity,
    subscribePlaceActivity: () => () => {},
  } as unknown as HostClient;
  registerMediaPictureSource(client, scriptedPictures().source);
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () => root!.render(<Picture client={client} />));
  const card = node.querySelector(".viewfinder");
  const canvas = node.querySelector("canvas");
  expect(card).not.toBeNull();
  expect(activateTab).toHaveBeenCalledExactlyOnceWith("page-1");
  expect(retain).toHaveBeenLastCalledWith(sessionId, "page-1");
  const leases = retain.mock.calls.length;
  for (const patch of [
    { runQueue: [{ id: runId, threadId, status: "waiting" }] },
    { connection: "connecting" },
    { connection: "connected", tabs: tabStoreFixture(tabs) },
  ]) {
    await act(async () => {
      snapshot = { ...snapshot, ...patch } as HostSnapshot;
      notify();
    });
    expect(node.querySelector(".viewfinder")).toBe(card);
    expect(node.querySelector("canvas")).toBe(canvas);
  }
  expect(retain).toHaveBeenCalledTimes(leases);

  await act(async () => store.accept(entry("3", "page-2")));
  expect(node.querySelector(".viewfinder")).toBe(card);
  expect(card!.getAttribute("aria-label")).toContain("Page 3");
  expect(node.querySelector("canvas")).not.toBe(canvas);
  expect(retain).toHaveBeenLastCalledWith(sessionId, "page-2");

  await act(async () => store.accept(entry("4", "window-1", null)));
  expect(node.querySelector(".viewfinder--native")).toBe(card);
  expect(card!.getAttribute("aria-label")).toContain("Page 4");
  // No session to show yet: the frame names the kind of place, never an empty box.
  expect(node.querySelector(".place-canvas--hidden")).not.toBeNull();
  expect(node.querySelector(".viewfinder__frame > .viewfinder__glyph")).not.toBeNull();
  await act(async () => store.end(runId));
  expect(node.querySelector(".viewfinder")).toBeNull();
});

function pageClient(state: "open" | "asleep", watch: BrowserWatchState) {
  const store = new RunPlaceStore();
  store.accept(entry("1", "page-1"));
  const snapshot = {
    connection: "connected",
    session: "authenticated",
    user: { id: "person" },
    machines: [],
    tabs: tabStoreFixture([
      tabFixture({ tabId: TabIdSchema.parse("page-1"), state }),
      ...tabs.slice(1),
    ]),
    runQueue: [{ id: runId, threadId, status: "running" }],
  } as unknown as HostSnapshot;
  const noActivity: never[] = [];
  const watchListeners = new Set<() => void>();
  // The real client answers the same viewer until it changes.
  const viewers = new Map<string, TabViewer>();
  const client = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    tabViewer: (tabId: string) => {
      let viewer = viewers.get(tabId);
      if (!viewer) {
        viewer = { kind: "page", sessionId, surfaceId: tabId } as TabViewer;
        viewers.set(tabId, viewer);
      }
      return viewer;
    },
    runPlace: store.get,
    subscribeRunPlace: store.subscribe,
    browserWatchFrames: { subscribe: () => () => {} },
    browserFrames: { subscribe: () => () => {} },
    browserWatchState: () => watch,
    subscribeBrowserWatch: (_sessionId: string, _tabId: string, listener: () => void) => {
      watchListeners.add(listener);
      return () => watchListeners.delete(listener);
    },
    retainBrowserWatch: () => () => {},
    readBrowserTabStill: async () => ({
      still: { image: "data:image/jpeg;base64,AAAA", width: 512, height: 320, revision: "r1" },
    }),
    placeActivity: () => noActivity,
    subscribePlaceActivity: () => () => {},
  } as unknown as HostClient;
  const pictures = scriptedPictures();
  registerMediaPictureSource(client, pictures.source);
  return { client, pictures, store };
}

async function render(client: HostClient) {
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () => root!.render(<Picture client={client} />));
  // The still's read, then its render.
  await act(async () => {
    for (let index = 0; index < 6; index++) await Promise.resolve();
  });
  return node;
}

it("shows a sleeping tab's still, counted as a picture from before", async () => {
  const { client } = pageClient("asleep", { status: "unavailable", error: null });
  const node = await render(client);
  expect(node.querySelector("img")?.getAttribute("src")).toBe("data:image/jpeg;base64,AAAA");
  expect(node.querySelector("canvas")).toBeNull();
  expect(node.querySelector(".viewfinder--still")).not.toBeNull();
});

it("shows each place's poster dimmed until its live frame arrives, from page to window", async () => {
  const { client, store } = pageClient("open", { status: "live", admitted: true, error: null });
  vi.spyOn(client, "readBrowserTabStill").mockResolvedValue({ still: null });
  const pictures = viewerPictures();
  registerMediaPictureSource(client, pictures.source);
  const node = await render(client);
  const showPicture = async (kind: "page" | "window") => {
    const canvas = node.querySelector("canvas")!;
    expect(node.querySelector(".viewfinder__glyph")).not.toBeNull();
    await act(async () => pictures.poster());
    expect.soft(node.querySelector(".viewfinder--still canvas"), kind).toBe(canvas);
    expect.soft(node.querySelector(".viewfinder__glyph"), kind).toBeNull();
    const hidden = ".viewfinder__canvas--empty, .place-canvas--hidden, .place-picture--gone";
    expect.soft(canvas.closest(hidden), kind).toBeNull();
    expect(canvas.hasAttribute("data-point-frame")).toBe(false);

    await act(async () => pictures.draw({ width: 1280, height: 800, geometryRevision: 1 }));
    expect(node.querySelector("canvas")).toBe(canvas);
    expect(node.querySelector(".viewfinder--still")).toBeNull();
    expect(canvas.hasAttribute("data-point-frame")).toBe(true);
    return canvas;
  };

  const page = await showPicture("page");
  await act(async () => store.accept(entry("2", "window-1", null)));
  expect(page.isConnected).toBe(false);
  await showPicture("window");
});

it("draws the live picture at full strength and dims it once it is stale", async () => {
  // Pictures decode and draw here as in a browser.
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ close: vi.fn() })),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const { client, pictures } = pageClient("open", { status: "live", admitted: true, error: null });
  const surfaceId = BrowserSurfaceIdSchema.parse("page-1");
  const frame: BrowserFrameView = {
    header: {
      surfaceId,
      geometryRevision: 1,
      rasterWidth: 1280,
      rasterHeight: 800,
      viewportWidth: 1280,
      viewportHeight: 800,
    },
  };
  await act(async () => pictures.show(frame, sessionId));
  const node = await render(client);
  expect(node.querySelector("canvas")).not.toBeNull();
  expect(node.querySelector("img")).toBeNull();
  expect(node.querySelector(".viewfinder--still")).toBeNull();
  // The subscription lost its picture: the last one stays, dimmed.
  await act(async () => {
    pictures.show(null, sessionId);
    for (let index = 0; index < 6; index++) await Promise.resolve();
  });
  expect(node.querySelector(".viewfinder--still")).not.toBeNull();
  await act(async () => {
    pictures.show(frame, sessionId);
    for (let index = 0; index < 6; index++) await Promise.resolve();
  });
  expect(node.querySelector(".viewfinder--still")).toBeNull();
});

function stubDrawing() {
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ close: vi.fn() })),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
}

it("offers Retry over a failed picture, as the page's view does, and subscribes again", async () => {
  stubDrawing();
  const { client, pictures } = pageClient("open", { status: "live", admitted: true, error: null });
  const controlled = controlledPictures(pictures.source);
  registerMediaPictureSource(client, controlled.source);
  const frame: BrowserFrameView = {
    header: {
      surfaceId: BrowserSurfaceIdSchema.parse("page-1"),
      geometryRevision: 1,
      rasterWidth: 1280,
      rasterHeight: 800,
      viewportWidth: 1280,
      viewportHeight: 800,
    },
  };
  await act(async () => pictures.show(frame, sessionId));
  const node = await render(client);
  expect(node.querySelector(".viewfinder--still")).toBeNull();
  expect(node.querySelector(".viewfinder__retry")).toBeNull();
  const canvas = node.querySelector("canvas");

  // The Host gave up on the picture: it stays dimmed, and Retry is offered beside the button.
  await act(async () => controlled.fail("no-picture"));
  expect(node.querySelector(".viewfinder--still")).not.toBeNull();
  const retry = node.querySelector<HTMLButtonElement>(".viewfinder__retry");
  expect(retry?.getAttribute("aria-label")).toMatch(/^Try the picture of .* again$/u);
  expect(retry?.closest(".viewfinder")).toBeNull();
  const attaches = controlled.attaches();
  await act(async () => {
    retry!.click();
    for (let index = 0; index < 6; index++) await Promise.resolve();
  });
  expect(controlled.attaches()).toBe(attaches + 1);
  expect(node.querySelector("canvas")).not.toBe(canvas);
  expect(node.querySelector(".viewfinder__retry")).toBeNull();
  await act(async () => {
    pictures.show(frame, sessionId);
    for (let index = 0; index < 6; index++) await Promise.resolve();
  });
  expect(node.querySelector(".viewfinder--still")).toBeNull();
});

it("offers no Retry where subscribing again cannot help", async () => {
  stubDrawing();
  const { client, pictures } = pageClient("open", { status: "live", admitted: true, error: null });
  const controlled = controlledPictures(pictures.source);
  registerMediaPictureSource(client, controlled.source);
  const node = await render(client);
  for (const reason of ["asleep", "auth-expired", "decoder-unsupported"]) {
    await act(async () => controlled.fail(reason));
    expect(node.querySelector(".viewfinder__retry")).toBeNull();
  }
  // Where it can help, it is offered.
  await act(async () => controlled.fail("no-picture"));
  expect(node.querySelector(".viewfinder__retry")).not.toBeNull();
});

/**
 * A Run acting in a window tab, whose picture the test's media viewer speaks for; or in a phone
 * tab, whose screen is on the display socket. The Home drops a window's still while its picture
 * is protected (`protect`).
 */
function displayClient(kind: "window" | "phone") {
  const tabId = `${kind}-1`;
  const store = new RunPlaceStore();
  store.accept(entry("1", tabId, null));
  const snapshot = {
    connection: "connected",
    session: "authenticated",
    user: { id: "person" },
    machines: [],
    tabs: tabStoreFixture([tabFixture({ tabId: TabIdSchema.parse(tabId), kind })]),
    runQueue: [{ id: runId, threadId, status: "running" }],
  } as unknown as HostSnapshot;
  const noActivity: never[] = [];
  const watch = vi.fn(() => () => {});
  let withheld = false;
  const readStill = vi.fn(async () =>
    withheld
      ? { still: null }
      : {
          still: { image: "data:image/jpeg;base64,BBBB", width: 400, height: 300, revision: "r1" },
        },
  );
  const client = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    tabViewer: () => null,
    runPlace: store.get,
    subscribeRunPlace: store.subscribe,
    browserWatchState: () => ({ status: "unavailable", error: null }),
    subscribeBrowserWatch: watch,
    retainBrowserWatch: watch,
    readBrowserTabStill: readStill,
    placeActivity: () => noActivity,
    subscribePlaceActivity: () => () => {},
  } as unknown as HostClient;
  const pictures = viewerPictures();
  registerMediaPictureSource(client, pictures.source);
  const target: MediaSubscribeTarget = { kind: "display", source: { kind: "tab", tabId } };
  return {
    client,
    pictures,
    readStill,
    target,
    watch,
    protect() {
      withheld = true;
    },
  };
}

it.each(["window"] as const)(
  "shows a %s place by its tab's media target: its still until drawn, then the live picture",
  async (kind) => {
    const { client, pictures, target, watch } = displayClient(kind);
    const node = await render(client);
    // One path: the place's own tab target, watched, and no page Watch or display socket.
    expect(pictures.attached().map(({ target, mode }) => ({ target, mode }))).toEqual([
      { target, mode: "watch" },
    ]);
    expect(watch).not.toHaveBeenCalled();
    expect(node.querySelector("img")?.getAttribute("src")).toBe("data:image/jpeg;base64,BBBB");
    expect(node.querySelector("canvas")?.classList.contains("place-canvas--hidden")).toBe(true);
    expect(node.querySelector(".viewfinder--still")).not.toBeNull();
    expect(node.querySelector(".viewfinder__glyph")).toBeNull();

    await act(async () => pictures.draw({ width: 1440, height: 900, geometryRevision: 3 }));
    expect(node.querySelector("img")).toBeNull();
    expect(node.querySelector("canvas")?.classList.contains("place-canvas--hidden")).toBe(false);
    expect(node.querySelector(".viewfinder--still")).toBeNull();
    expect(node.querySelector(".place-picture__words")).toBeNull();
  },
);

it("says a sleeping window place is not live, over its still", async () => {
  const { client, pictures } = displayClient("window");
  const node = await render(client);
  await act(async () => pictures.state({ phase: "failed", stale: true, reason: "asleep" }));
  expect(node.querySelector(".place-picture__words")?.textContent).toBe("Not live right now.");
  expect(node.querySelector("img")?.getAttribute("src")).toBe("data:image/jpeg;base64,BBBB");
  expect(node.querySelector(".viewfinder--still")).not.toBeNull();
  expect(node.querySelector(".viewfinder__retry")).toBeNull();
});

it("takes a protected window's picture and still off screen and says why, with no Retry", async () => {
  const { client, pictures } = displayClient("window");
  const node = await render(client);
  await act(async () => pictures.draw({ width: 1440, height: 900, geometryRevision: 3 }));
  await act(async () => pictures.state({ phase: "protected", stale: true, reason: "minimized" }));
  expect(node.querySelector(".place-picture__words")?.textContent).toBe(
    "Notes is minimized on Mac mini.",
  );
  expect(node.querySelector("img")).toBeNull();
  expect(node.querySelector("canvas")?.classList.contains("place-canvas--hidden")).toBe(true);
  expect(node.querySelector(".viewfinder__retry")).toBeNull();
  // Nothing is counted: the frame names the kind of place.
  expect(node.querySelector(".viewfinder__glyph")).not.toBeNull();
});

// Failure mode: a phone Run place asks the media plane for a tab source the Home refuses, so it
// never has a picture; or it shows a still the Home never keeps for a phone.
it("draws a phone place from the conversation's display decoder, never the media plane", async () => {
  const { client, pictures, readStill, watch } = displayClient("phone");
  const node = await render(client);
  expect(pictures.attached()).toEqual([]);
  expect(watch).not.toHaveBeenCalled();
  expect(readStill).not.toHaveBeenCalled();
  expect(node.querySelector("img")).toBeNull();
  // Until the decoder draws, the canvas stays hidden and the frame names the kind of place.
  expect(node.querySelector(".viewfinder__native canvas")?.classList).toContain(
    "place-canvas--hidden",
  );
  expect(node.querySelector(".viewfinder__glyph")).not.toBeNull();
});

// Failure mode: the still the Home dropped when the window was protected stays in this client's
// shared cache, and folding the Run picture away and back draws it again.
it("never shows a protected window's still again after its view unmounts and remounts", async () => {
  const { client, pictures, protect, readStill } = displayClient("window");
  const node = await render(client);
  expect(node.querySelector("img")?.getAttribute("src")).toBe("data:image/jpeg;base64,BBBB");
  // The window is minimized: the Home says so and drops its still.
  protect();
  await act(async () => pictures.state({ phase: "protected", stale: true, reason: "minimized" }));
  expect(node.querySelector("img")).toBeNull();
  const reads = readStill.mock.calls.length;
  await act(async () => root!.render(<Picture client={client} shown={false} />));
  expect(node.querySelector("img")).toBeNull();
  await act(async () => root!.render(<Picture client={client} />));
  await act(async () => {
    for (let index = 0; index < 6; index++) await Promise.resolve();
  });
  // Shown again, the view asks the Home afresh rather than drawing what it held.
  expect(readStill.mock.calls.length).toBeGreaterThan(reads);
  expect(node.querySelector("img")).toBeNull();
});
