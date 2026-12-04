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
import { registerBrowserPictureSource } from "../browser/browser-picture.js";
import { controlledPictures, scriptedPictures } from "../browser/picture-source.test-support.js";
import { tabFixture, tabStoreFixture } from "@opensteer/client/test-support";
import { LivePlace } from "./viewfinder.js";
import { useRunPlacePicture } from "@opensteer/client/react";
import { RunPlacePictureScope } from "./run-place-picture.js";

function Picture({ client }: { readonly client: HostClient }) {
  const picture = useRunPlacePicture(client, threadId, runId, true, false);
  return (
    <RunPlacePictureScope
      decoding={null}
      enabled
      hostClient={client}
      picture={picture}
      threadId={threadId}
    >
      <LivePlace hostClient={client} threadId={threadId} runId={runId} />
    </RunPlacePictureScope>
  );
}

vi.mock("./workspace-context.js", () => ({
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
  registerBrowserPictureSource(client, scriptedPictures().source);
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
  const client = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    tabViewer: (tabId: string) => ({ kind: "page", sessionId, surfaceId: tabId }),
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
  registerBrowserPictureSource(client, pictures.source);
  return { client, pictures };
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
  registerBrowserPictureSource(client, controlled.source);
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
  expect(retry?.getAttribute("aria-label")).toContain("Retry");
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
  registerBrowserPictureSource(client, controlled.source);
  const node = await render(client);
  for (const reason of ["asleep", "auth-expired", "decoder-unsupported"]) {
    await act(async () => controlled.fail(reason));
    expect(node.querySelector(".viewfinder__retry")).toBeNull();
  }
  // Where it can help, it is offered.
  await act(async () => controlled.fail("no-picture"));
  expect(node.querySelector(".viewfinder__retry")).not.toBeNull();
});
