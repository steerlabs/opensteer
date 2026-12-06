import { DeviceIdSchema } from "@opensteer/core";
import {
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  createId,
  PlaceEnteredEventViewSchema,
} from "@opensteer/core";
import { encodeDisplayViewerFrame } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { sharedDisplayStreams, type DisplayFrame } from "../integrations/phone-display-stream.js";
import { tabFixture, tabStoreFixture } from "../test-support/tab-fixtures.js";
import type { Tab, TabId, TabState } from "@opensteer/core";
import type { TabViewer } from "@opensteer/protocol";
import { BrowserWatchStore } from "./browser-watch.js";
import type { HostClient, HostSnapshot } from "./client.js";
import type { WebSocketClient } from "./host-session-client.js";
import { RunPlaceStore } from "./run-place.js";
import {
  attachRunPlaceDisplay,
  clearRunPlacePictures,
  reportRunPlacePicture,
  retainRunPlacePicture,
  runPlacePicture,
  subscribeRunPlacePicture,
} from "./run-place-picture.js";

type PlaceRef = TabId;

const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000001");
const tabId = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000001");
const otherTabId = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000002");
const displaySessionId = "cus_00000000-0000-4000-8000-000000000001";
const threadId = createId("thread");
const runId = createId("run");
const machineId = DeviceIdSchema.parse(createId("runner"));
const browserPlace: PlaceRef = tabId;
const nativeTabId = BrowserSurfaceIdSchema.parse("tab_native");

class Socket implements WebSocketClient {
  binaryType: "arraybuffer" | "blob" = "blob";
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  readonly #listeners = new Map<string, Set<(event: never) => void>>();
  addEventListener(type: string, listener: (event: never) => void): void {
    const listeners = this.#listeners.get(type) ?? new Set();
    this.#listeners.set(type, listeners);
    listeners.add(listener);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code = 1000): void {
    this.readyState = 3;
    this.#emit("close", { code, reason: "" });
  }
  #emit(type: string, event: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event as never);
  }
  open(): void {
    this.readyState = 1;
    this.#emit("open", {});
  }
  receive(message: unknown): void {
    this.#emit("message", {
      data: message instanceof ArrayBuffer ? message : JSON.stringify(message),
    });
  }
  admit(): void {
    this.receive({
      type: "browser.snapshot",
      sessionId,
      state: "ready",
      access: "read-write",
      targetedStreamingVersion: 1,
      dialog: null,
      surfaces: [],
    });
  }
  displayFrame(sequence: number): void {
    this.receive(
      encodeDisplayViewerFrame(
        {
          generation: 1,
          sequence,
          ptsUs: sequence * 33_333,
          width: 720,
          height: 1280,
          key: true,
          codec: "avc1.42C01F",
        },
        new Uint8Array([0, 0, 0, 1, 0x65]),
      ).slice().buffer,
    );
  }
}

const app = { bundleId: "com.apple.TextEdit", displayName: "TextEdit", teamId: null };

function fixture(native: "phone" | "window" = "phone") {
  const sockets: Socket[] = [];
  const displays: Socket[] = [];
  const watch = new BrowserWatchStore(
    () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket;
    },
    "watch",
    undefined,
    () => 100,
  );
  const tabs = tabStoreFixture([
    tabFixture({ tabId }),
    tabFixture({ tabId: otherTabId }),
    tabFixture({
      tabId: nativeTabId,
      kind: native,
      ...(native === "window" ? { bundleId: "com.apple.TextEdit" } : {}),
      computer: { computerId: machineId, name: "Mac" },
    }),
  ]);
  const viewers = new Map<string, TabViewer>(
    [tabId, otherTabId].map((id) => [id, { kind: "page", sessionId, surfaceId: id } as TabViewer]),
  );
  let activity: readonly { readonly runId: string; readonly threadId: string }[] = [
    { runId, threadId },
  ];
  const activityListeners = new Set<() => void>();
  const places = new RunPlaceStore();
  const listeners = new Set<() => void>();
  // The Run's own session at the phone or Mac app, as a Home lists it.
  let snapshot = {
    session: "authenticated",
    user: { id: "user" },
    deploymentId: "deployment",
    machines: [
      {
        id: machineId,
        status: "online",
        computerUse: {
          displayStreamSupported: true,
          sessions: [
            {
              sessionId: displaySessionId,
              runId,
              display: native === "phone",
              apps: native === "phone" ? [] : [app],
            },
          ],
        },
      },
    ],
    tabs,
  } as unknown as HostSnapshot;
  const client = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    tabViewer: (id: string) => viewers.get(id) ?? null,
    placeActivity: () => activity,
    subscribePlaceActivity: (_tabId: string, listener: () => void) => {
      activityListeners.add(listener);
      return () => activityListeners.delete(listener);
    },
    connectComputerDisplay: () => {
      const socket = new Socket();
      displays.push(socket);
      return socket;
    },
    runPlace: places.get,
    subscribeRunPlace: places.subscribe,
    browserWatchState: watch.get,
    subscribeBrowserWatch: watch.subscribe,
    retainBrowserWatch: watch.retain.bind(watch),
  } as unknown as HostClient;
  let sequence = 0;
  function enter(place: PlaceRef, id = runId) {
    const entry = PlaceEnteredEventViewSchema.parse({
      type: "place.entered",
      eventId: createId("event"),
      environmentId: createId("environment"),
      threadId,
      runId: id,
      sequence: String(++sequence),
      createdAt: "2026-11-15T12:00:00Z",
      data: { tabId: place, title: "Place", site: null },
    });
    places.accept(entry);
  }
  return {
    client,
    watch,
    places,
    sockets,
    displays,
    enter,
    setActivity(next: typeof activity) {
      activity = next;
      for (const listener of activityListeners) listener();
    },
    setTabs(rows: readonly Tab[]) {
      tabs.seed({ tabs: [...rows], layout: tabs.layout, complete: true });
    },
    setState(id: string, state: TabState) {
      this.setTabs(
        [...tabs.rows.values()].map((tab) => (tab.tabId === id ? { ...tab, state } : tab)),
      );
    },
    rebind(id: string, sessionId: string) {
      viewers.set(id, { kind: "page", sessionId, surfaceId: id } as TabViewer);
      for (const listener of listeners) listener();
    },
    update(patch: Partial<HostSnapshot>) {
      snapshot = { ...snapshot, ...patch };
      for (const listener of listeners) listener();
    },
    dispose() {
      clearRunPlacePictures(client);
      sharedDisplayStreams(client).dispose();
      places.dispose();
      watch.dispose();
    },
  };
}

it("holds the tab's Watch across forms and takes its picture from what its media view reports", () => {
  const f = fixture();
  f.enter(browserPlace);
  const release = retainRunPlacePicture(f.client, threadId, runId, false);
  const read = () => runPlacePicture(f.client, threadId);
  const drawn = (stale: boolean, place = browserPlace) =>
    reportRunPlacePicture(f.client, threadId, place, {
      kind: "drawn",
      width: 800,
      height: 600,
      stale,
    });
  try {
    const socket = f.sockets[0]!;
    socket.open();
    socket.admit();
    // The Watch socket carries no picture: nothing is usable until the view draws one.
    expect(read()).toEqual({ placeKey: browserPlace, usable: false, fresh: false, aspect: null });
    drawn(true);
    expect(read()).toEqual({ placeKey: browserPlace, usable: true, fresh: false, aspect: 4 / 3 });
    drawn(false);
    expect(read()).toEqual({ placeKey: browserPlace, usable: true, fresh: true, aspect: 4 / 3 });
    for (const form of ["page", "bar", "row", "page"]) {
      const unmount = subscribeRunPlacePicture(f.client, threadId, () => {});
      unmount();
      expect(read().fresh, form).toBe(true);
      expect(socket.readyState).toBe(1);
      expect(f.sockets).toHaveLength(1);
    }
    // A Watch socket that is not admitted makes no picture current.
    f.watch.suspend(true);
    expect(read()).toMatchObject({ usable: true, fresh: false });
    f.watch.suspend(false);
    f.sockets.at(-1)!.open();
    f.sockets.at(-1)!.admit();
    expect(read()).toMatchObject({ usable: true, fresh: true });
    // Asleep, the tab is another stream: the view shows its still, which is never fresh.
    f.setState(tabId, "asleep");
    expect(read()).toMatchObject({ usable: false, fresh: false });
    drawn(false);
    expect(read()).toMatchObject({ usable: true, fresh: false, aspect: 4 / 3 });
    reportRunPlacePicture(f.client, threadId, browserPlace, { kind: "cleared" });
    expect(read()).toMatchObject({ usable: false, fresh: false, aspect: 4 / 3 });
    // Another place: what the old place's view reports no longer counts.
    f.enter(otherTabId);
    drawn(false);
    expect(read()).toMatchObject({ placeKey: otherTabId, usable: false, fresh: false });
    drawn(false, otherTabId);
    expect(read().usable).toBe(true);
    release();
    const nextRun = createId("run");
    f.enter(otherTabId, nextRun);
    const end = retainRunPlacePicture(f.client, threadId, nextRun, false);
    expect(read().aspect).toBeNull();
    end();
  } finally {
    release();
    f.dispose();
  }
});

// A Mac window is on the media plane: even where a phone's display stream could be decoded, it
// never takes the display path.
it.each(["window"] as const)(
  "takes a %s place's picture from what its view of the tab reports, as a page's",
  (kind) => {
    const f = fixture(kind);
    f.enter(nativeTabId);
    const release = retainRunPlacePicture(f.client, threadId, runId, true);
    const read = () => runPlacePicture(f.client, threadId);
    const drawn = (stale: boolean) =>
      reportRunPlacePicture(f.client, threadId, nativeTabId, {
        kind: "drawn",
        width: 720,
        height: 1280,
        stale,
      });
    try {
      // The owner holds no socket of its own: the view's media subscription carries the picture.
      expect(f.sockets).toHaveLength(0);
      expect(f.displays).toHaveLength(0);
      expect(attachRunPlaceDisplay(f.client, threadId, nativeTabId)).toBeNull();
      expect(read()).toEqual({ placeKey: nativeTabId, usable: false, fresh: false, aspect: null });
      drawn(true);
      expect(read()).toEqual({
        placeKey: nativeTabId,
        usable: true,
        fresh: false,
        aspect: 720 / 1280,
      });
      drawn(false);
      expect(read()).toMatchObject({ usable: true, fresh: true });
      // Remounting forms keeps the picture; a report for another place does not count.
      const unmount = subscribeRunPlacePicture(f.client, threadId, () => {});
      unmount();
      reportRunPlacePicture(f.client, threadId, "another-place", { kind: "cleared" });
      expect(read()).toMatchObject({ usable: true, fresh: true });
      // A protected or lost picture is cleared by the view, and the owner stops counting it.
      reportRunPlacePicture(f.client, threadId, nativeTabId, { kind: "cleared" });
      expect(read()).toMatchObject({ usable: false, fresh: false, aspect: 720 / 1280 });
      drawn(false);
      // With no live source the tab sleeps: what the view draws then is its still, never fresh.
      f.setState(nativeTabId, "asleep");
      expect(read()).toMatchObject({ usable: false, fresh: false });
      drawn(false);
      expect(read()).toMatchObject({ usable: true, fresh: false });
      f.setState(nativeTabId, "open");
      expect(read()).toMatchObject({ usable: false, fresh: false });
      drawn(false);
      expect(read()).toMatchObject({ usable: true, fresh: true });
      // An unavailable tab has no picture, and nothing its view reports counts.
      f.setState(nativeTabId, "unavailable");
      expect(read()).toMatchObject({ usable: false, fresh: false });
      drawn(false);
      expect(read()).toMatchObject({ usable: false, fresh: false });
      f.update({ session: "authentication-required", user: null });
      clearRunPlacePictures(f.client);
      expect(read()).toEqual({ placeKey: null, usable: false, fresh: false, aspect: null });
    } finally {
      release();
      f.dispose();
    }
  },
);

it("asks a sleeping tab's view again after a replacement session, and never calls a still fresh", () => {
  const f = fixture();
  f.enter(browserPlace);
  const release = retainRunPlacePicture(f.client, threadId, runId, false);
  try {
    f.sockets[0]!.open();
    f.sockets[0]!.admit();
    f.setTabs(
      [...f.client.getSnapshot().tabs.rows.values()].map((tab) => ({ ...tab, state: "asleep" })),
    );
    reportRunPlacePicture(f.client, threadId, browserPlace, {
      kind: "drawn",
      width: 800,
      height: 600,
      stale: true,
    });
    expect(runPlacePicture(f.client, threadId)).toMatchObject({ usable: true, fresh: false });
    const replacement = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000002");
    f.rebind(tabId, replacement);
    expect(runPlacePicture(f.client, threadId)).toMatchObject({ usable: false, fresh: false });
    // An asleep tab opens no Watch socket.
    expect(f.sockets).toHaveLength(1);
  } finally {
    release();
    f.dispose();
  }
});

// A phone's screen shows on the display socket until phones move to the media plane.
it("holds a phone display without leaking credit and fences cleared or revoked reports", () => {
  const f = fixture("phone");
  const key: PlaceRef = nativeTabId;
  f.enter(key);
  const release = retainRunPlacePicture(f.client, threadId, runId, true);
  const read = () => runPlacePicture(f.client, threadId);
  try {
    const socket = f.displays[0]!;
    socket.open();
    socket.receive({
      type: "display.state",
      state: "live",
      generation: 1,
      width: 720,
      height: 1280,
    });
    socket.displayFrame(1);
    expect(socket.sent).toContainEqual({ type: "display.ack", sequence: 1 });
    const first = attachRunPlaceDisplay(f.client, threadId, key)!;
    const second = attachRunPlaceDisplay(f.client, threadId, key)!;
    expect(f.displays).toHaveLength(1);
    const frames: DisplayFrame[] = [];
    first.onFrame((frame) => frames.push(frame));
    second.onFrame((frame) => frames.push(frame));
    socket.displayFrame(2);
    frames[0]!.done();
    expect(socket.sent).not.toContainEqual({ type: "display.ack", sequence: 2 });
    second.release();
    expect(socket.sent).toContainEqual({ type: "display.ack", sequence: 2 });
    reportRunPlacePicture(f.client, threadId, key, { kind: "drawn", width: 720, height: 1280 });
    expect(read()).toEqual({ placeKey: key, usable: true, fresh: true, aspect: 720 / 1280 });
    first.release();
    expect(socket.readyState).toBe(1);
    socket.displayFrame(3);
    expect(socket.sent).toContainEqual({ type: "display.ack", sequence: 3 });
    sharedDisplayStreams(f.client).suspend(true);
    expect(read()).toMatchObject({ usable: true, fresh: false });
    sharedDisplayStreams(f.client).suspend(false);
    const next = f.displays[1]!;
    next.open();
    expect(read()).toMatchObject({ usable: true, fresh: false });
    next.receive({
      type: "display.state",
      state: "live",
      generation: 1,
      width: 720,
      height: 1280,
    });
    next.displayFrame(1);
    expect(read()).toMatchObject({ usable: true, fresh: false });
    reportRunPlacePicture(f.client, threadId, key, { kind: "drawn", width: 720, height: 1280 });
    expect(read()).toMatchObject({ usable: true, fresh: true });
    reportRunPlacePicture(f.client, threadId, key, { kind: "cleared" });
    expect(read()).toMatchObject({ usable: false, fresh: false, aspect: 720 / 1280 });
    reportRunPlacePicture(f.client, threadId, "another-place", {
      kind: "drawn",
      width: 1,
      height: 1,
    });
    expect(read().usable).toBe(false);
    reportRunPlacePicture(f.client, threadId, key, { kind: "drawn", width: 720, height: 1280 });
    next.close(4003);
    reportRunPlacePicture(f.client, threadId, key, { kind: "drawn", width: 720, height: 1280 });
    expect(read().usable).toBe(false);
    f.update({ session: "authentication-required", user: null });
    clearRunPlacePictures(f.client);
    expect(read()).toEqual({ placeKey: null, usable: false, fresh: false, aspect: null });
  } finally {
    release();
    f.dispose();
  }
});

it("holds no phone display until decoding is available", () => {
  const f = fixture("phone");
  const place: PlaceRef = nativeTabId;
  f.enter(place);
  const incapable = retainRunPlacePicture(f.client, threadId, runId, false);
  let capable = () => {};
  try {
    expect(f.displays).toHaveLength(0);
    expect(attachRunPlaceDisplay(f.client, threadId, place)).toBeNull();
    capable = retainRunPlacePicture(f.client, threadId, runId, true);
    expect(f.displays).toHaveLength(1);
    const socket = f.displays[0]!;
    socket.open();
    capable();
    expect(socket.readyState).toBe(3);
    expect(attachRunPlaceDisplay(f.client, threadId, place)).toBeNull();
  } finally {
    capable();
    incapable();
    f.dispose();
  }
});

it("requests a decodable picture after a delayed decoder attaches, coalescing repeated requests", () => {
  const f = fixture("phone");
  const place: PlaceRef = nativeTabId;
  f.enter(place);
  const release = retainRunPlacePicture(f.client, threadId, runId, true);
  try {
    const socket = f.displays[0]!;
    socket.open();
    const display = attachRunPlaceDisplay(f.client, threadId, place)!;
    socket.displayFrame(1);
    const requests = () =>
      socket.sent.filter((message) => message.type === "display.keyframe").length;
    const before = requests();
    const stop = display.onFrame((frame) => frame.done());
    expect(requests()).toBe(before + 1);
    display.requestKeyframe();
    expect(requests()).toBe(before + 1);
    stop();
    display.release();
  } finally {
    release();
    f.dispose();
  }
});

it("stops watching a phone when its exact tab loses this Run's activity, including after remount", () => {
  const f = fixture("phone");
  f.enter(nativeTabId);
  const first = retainRunPlacePicture(f.client, threadId, runId, true);
  first();
  const release = retainRunPlacePicture(f.client, threadId, runId, true);
  try {
    const socket = f.displays.at(-1)!;
    socket.open();
    socket.receive({
      type: "display.state",
      state: "live",
      generation: 1,
      width: 720,
      height: 1280,
    });
    reportRunPlacePicture(f.client, threadId, nativeTabId, {
      kind: "drawn",
      width: 720,
      height: 1280,
    });
    expect(runPlacePicture(f.client, threadId)).toMatchObject({ usable: true, fresh: true });
    f.setActivity([]);
    expect(socket.readyState).toBe(3);
    expect(attachRunPlaceDisplay(f.client, threadId, nativeTabId)).toBeNull();
    reportRunPlacePicture(f.client, threadId, nativeTabId, { kind: "drawn", width: 1, height: 1 });
    expect(runPlacePicture(f.client, threadId)).toMatchObject({
      usable: true,
      fresh: false,
      aspect: 720 / 1280,
    });
  } finally {
    release();
    f.dispose();
  }
});
