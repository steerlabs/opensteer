import { presentClientIssue } from "../feedback/client-issue.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserEditingStore } from "./browser-editing.js";
import { getBrowserLastPicture, rememberBrowserLastPicture } from "./browser-last-picture.js";
import { BrowserWatchStore, browserInputRefusalShownMs } from "./browser-watch.js";
import type { WebSocketClient } from "./host-session-client.js";
import { healthySocketMs } from "./realtime-frames.js";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol";

const sessionId = "bsn_00000000-0000-4000-8000-000000000001";
const surfaceId = "srf_00000000-0000-4000-8000-000000000001";

it("keeps basic input refusals local to input, preserving the viewer and its picture", () => {
  const socket = new TargetSocket();
  const store = new BrowserWatchStore(
    () => socket,
    "control",
    undefined,
    () => 0,
  );
  const release = store.retain(sessionId, surfaceId);
  try {
    socket.open();
    socket.receive({
      type: "browser.snapshot",
      sessionId,
      access: "read-write",
      state: "ready",
      targetedStreamingVersion: 1,
      basicInput: 1,
      dialog: null,
      surfaces: [{ id: surfaceId, title: "Page", url: "about:blank", active: true }],
    });
    socket.subscribed();
    socket.picture();
    const frame = store.get(sessionId, surfaceId).frame;
    expect(store.status(sessionId, surfaceId).input).toBe("basic");
    const before = socket.sent.length;
    const pointer = {
      type: "input.pointer" as const,
      surfaceId: BrowserSurfaceIdSchema.parse(surfaceId),
      action: "down" as const,
      geometryRevision: 1,
      x: 0.5,
      y: 0.5,
      viewportWidth: 800,
      viewportHeight: 600,
      modifiers: [],
    };
    store.send(sessionId, surfaceId, { ...pointer, button: "right" });
    store.send(sessionId, surfaceId, { ...pointer, button: "left", modifiers: ["shift"] });
    expect(socket.sent).toHaveLength(before);
    store.send(sessionId, surfaceId, { ...pointer, button: "left" });
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({
      ...pointer,
      button: "left",
      inputSequence: 1,
    });
    for (const reason of ["unsupported-operation", "target-suspended"]) {
      socket.receive({
        type: "browser.error",
        error: { code: "conflict", reason, message: "Raw implementation detail", retryable: false },
      });
      expect(store.get(sessionId, surfaceId)).toMatchObject({ frame, error: null });
      expect(store.get(sessionId, surfaceId).inputError).toBeFalsy();
      expect(socket.closes).toEqual([]);
    }
    // A refused input is said in the presenter's words, never the runtime's own text.
    socket.receive({
      type: "browser.error",
      error: { code: "internal", message: "TypeError: router exploded", retryable: false },
    });
    const refused = store.get(sessionId, surfaceId).inputError;
    expect(refused).toMatchObject({ code: "rejected" });
    expect(presentClientIssue(refused!).title).toBe("Couldn't send that to the page.");
  } finally {
    release();
    store.dispose();
  }
});

it("keeps the page's refusal of the person's input readable through their next keys, then ends it", () => {
  vi.useFakeTimers();
  const socket = new TargetSocket();
  const store = new BrowserWatchStore(
    () => socket,
    "control",
    undefined,
    () => 0,
  );
  const release = store.retain(sessionId, surfaceId);
  try {
    socket.open();
    socket.receive({
      type: "browser.snapshot",
      sessionId,
      access: "read-write",
      state: "ready",
      targetedStreamingVersion: 1,
      dialog: null,
      surfaces: [{ id: surfaceId, title: "Page", url: "about:blank", active: true }],
    });
    socket.subscribed();
    socket.picture();
    const key = (text: string) =>
      store.send(sessionId, surfaceId, {
        type: "input.key",
        surfaceId: BrowserSurfaceIdSchema.parse(surfaceId),
        action: "down",
        key: text,
        code: `Key${text.toUpperCase()}`,
        modifiers: [],
        text,
      });
    const refuse = () =>
      socket.receive({
        type: "browser.error",
        error: {
          code: "conflict",
          reason: "browser-input-owner-conflict",
          message: "Another producer holds input on this page.",
          retryable: false,
        },
      });
    const words = () => {
      const issue = store.get(sessionId, surfaceId).inputError;
      return issue ? presentClientIssue(issue).title : null;
    };
    key("s");
    refuse();
    expect(words()).toContain("Someone else is using this page.");
    // The person keeps typing at their pace: the words are not wiped by their next keys.
    for (const text of "olnine") {
      key(text);
      vi.advanceTimersByTime(200);
    }
    expect(words()).toContain("Someone else is using this page.");
    // Another refusal holds them again; they end a few seconds after the last one.
    refuse();
    vi.advanceTimersByTime(browserInputRefusalShownMs - 1);
    expect(words()).toContain("Someone else is using this page.");
    vi.advanceTimersByTime(1);
    expect(words()).toBeNull();
  } finally {
    release();
    store.dispose();
    vi.useRealTimers();
  }
});

class TargetSocket implements WebSocketClient {
  binaryType: "arraybuffer" | "blob" = "blob";
  readyState = 0;
  readonly sent: string[] = [];
  readonly closes: { code: number; reason: string }[] = [];
  readonly #listeners = new Map<string, Set<(event: never) => void>>();

  addEventListener(type: string, listener: (event: never) => void): void {
    const listeners = this.#listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(type, listeners);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closes.push({ code, reason });
    this.#emit("close", { code, reason });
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

  drop(code: number): void {
    this.close(code);
  }

  admit() {
    this.receive({
      type: "browser.snapshot",
      sessionId,
      state: "ready",
      access: "read-write",
      targetedStreamingVersion: 1,
      dialog: null,
      surfaces: [{ id: surfaceId, active: true, title: "Page", url: "about:blank" }],
    });
  }
  garbled() {
    this.#emit("message", { data: "{ not a frame" });
  }
  /** What the Host answers every targeted subscription with. */
  subscribed() {
    this.receive({ type: "browser.dialog.changed", surfaceId, dialog: null });
  }
  /** A binary frame carrying exactly this header, whatever it says. */
  pictureWithHeader(text: string) {
    const header = new TextEncoder().encode(text);
    const bytes = new Uint8Array(4 + header.length + 4);
    new DataView(bytes.buffer).setUint32(0, header.length);
    bytes.set(header, 4);
    this.receive(bytes.buffer);
  }
  picture(sequence = 1, target = surfaceId) {
    const header = new TextEncoder().encode(
      JSON.stringify({
        encoding: "jpeg",
        frameId: sequence,
        geometryRevision: 1,
        watchToken: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
        surfaceId: target,
        viewportWidth: 800,
        viewportHeight: 600,
        rasterWidth: 800,
        rasterHeight: 600,
      }),
    );
    const bytes = new Uint8Array(4 + header.length + 4);
    new DataView(bytes.buffer).setUint32(0, header.length);
    bytes.set(header, 4);
    bytes.set([0xff, 0xd8, 0xff, 0xd9], 4 + header.length);
    this.receive(bytes.buffer);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  #emit(type: string, event: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event as never);
  }
}

describe("BrowserWatchStore", () => {
  it("keeps a target and its last picture under a socketless hold, and opens a socket only for the others", () => {
    const sockets: TargetSocket[] = [];
    const store = new BrowserWatchStore(
      () => {
        const socket = new TargetSocket();
        sockets.push(socket);
        return socket;
      },
      "control",
      undefined,
      () => 0,
    );
    // Alone, a socketless hold asks for no socket: it is no viewer to the Home.
    const quiet = store.retain(sessionId, surfaceId, { connect: false });
    expect(sockets).toHaveLength(0);
    const live = store.retain(sessionId, surfaceId, { picture: false });
    expect(sockets).toHaveLength(1);
    sockets[0]!.open();
    sockets[0]!.admit();
    sockets[0]!.picture();
    const picture = store.get(sessionId, surfaceId).frame;
    expect(picture).not.toBeNull();
    // The view no one sees swaps its live hold for the socketless one: the socket goes, the picture stays.
    live();
    expect(sockets[0]!.readyState).toBe(3);
    expect(store.get(sessionId, surfaceId).frame).toBe(picture);
    // Seen again: a socket opens, and the last picture stands until a new one.
    const again = store.retain(sessionId, surfaceId);
    expect(sockets).toHaveLength(2);
    expect(store.get(sessionId, surfaceId).frame).toBe(picture);
    again();
    quiet();
    store.dispose();
  });

  it("opens nothing while keeping, not a new hold nor a reconnect, and keeps what is open", () => {
    const sockets: TargetSocket[] = [];
    const store = new BrowserWatchStore(
      () => {
        const socket = new TargetSocket();
        sockets.push(socket);
        return socket;
      },
      "control",
      undefined,
      () => 0,
    );
    const first = store.retain(sessionId, surfaceId);
    store.presence("keep");
    expect(sockets[0]!.readyState).not.toBe(3);
    const second = store.retain(sessionId, "srf_00000000-0000-4000-8000-000000000002");
    expect(sockets).toHaveLength(1);
    store.reconnect();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.readyState).toBe(3);
    store.presence("open");
    expect(sockets).toHaveLength(3);
    first();
    second();
    store.dispose();
  });

  it("resolves viewer icon references from its own connection and clears them on reconnect", () => {
    const sockets: TargetSocket[] = [];
    const store = new BrowserWatchStore(
      () => {
        const socket = new TargetSocket();
        sockets.push(socket);
        return socket;
      },
      "watch",
      undefined,
      () => 0,
    );
    const release = store.retain(sessionId, surfaceId);
    const key = "a".repeat(43);
    const favicon = "data:image/png;base64,aWNvbg==";
    const surface = {
      id: surfaceId,
      title: "Page",
      url: "about:blank",
      favicon: null,
      state: "live",
      documentId: "document",
      geometryRevision: 1,
      loading: false,
      navigationFailed: false,
      canGoBack: false,
      canGoForward: false,
      sizedByAgent: false,
    };
    try {
      sockets[0]!.open();
      sockets[0]!.admit();
      sockets[0]!.receive({ type: "browser.tab.icon", key, favicon });
      sockets[0]!.receive({ type: "browser.surface", surfaceId, surface, icon: key });
      expect(store.surface(sessionId, surfaceId)?.favicon).toBe(favicon);
      sockets[0]!.receive({
        type: "browser.surface",
        surfaceId,
        surface: { ...surface, title: "Changed", loading: true, geometryRevision: 2 },
        icon: key,
      });
      expect(store.surface(sessionId, surfaceId)).toMatchObject({
        title: "Changed",
        favicon,
        loading: true,
        geometryRevision: 2,
      });
      store.reconnect();
      sockets[1]!.open();
      sockets[1]!.admit();
      sockets[1]!.receive({ type: "browser.surface", surfaceId, surface, icon: key });
      expect(store.surface(sessionId, surfaceId)).toBeUndefined();
      expect(sockets[1]!.closes).not.toEqual([]);
    } finally {
      release();
      store.dispose();
    }
  });

  it("reuses an admitted control socket across same-session surface switches with cached icons and strict fencing", async () => {
    const sockets: TargetSocket[] = [];
    const seen: { type: string; surfaceId: string }[] = [];
    const terminal: { sessionId: string; surfaceId: string; code: number }[] = [];
    const store = new BrowserWatchStore(
      () => {
        const socket = new TargetSocket();
        sockets.push(socket);
        return socket;
      },
      "control",
      (_sessionId, message, targetSurfaceId) => {
        seen.push({ type: message.type, surfaceId: targetSurfaceId });
      },
      () => 0,
      () => false,
      undefined,
      () => false,
      () => false,
      (sid, srf, code) => terminal.push({ sessionId: sid, surfaceId: srf, code }),
      () => true,
    );
    const secondSurfaceId = "srf_00000000-0000-4000-8000-000000000002";
    const thirdSurfaceId = "srf_00000000-0000-4000-8000-000000000003";
    const key = "b".repeat(43);
    const favicon = "data:image/png;base64,aWNvbg==";
    const makeSurface = (id: string, title: string) => ({
      id,
      title,
      url: "https://outlet.arcteryx.com/",
      favicon: null,
      state: "live" as const,
      documentId: `doc-${id}`,
      geometryRevision: 1,
      loading: false,
      navigationFailed: false,
      canGoBack: false,
      canGoForward: false,
      sizedByAgent: false,
    });
    const releaseFirst = store.retain(sessionId, surfaceId, { picture: false, selected: true });
    try {
      expect(sockets).toHaveLength(1);
      const socket = sockets[0]!;
      socket.open();
      socket.admit();
      socket.receive({ type: "browser.tab.icon", key, favicon });
      socket.receive({
        type: "browser.surface",
        surfaceId,
        subscriptionRevision: 1,
        surface: makeSurface(surfaceId, "First"),
        icon: key,
      });
      const firstAdmission = store.status(sessionId, surfaceId).admissionId;
      expect(firstAdmission).toBeTruthy();

      // Send one input on A to advance the outlet-wide input sequence.
      store.send(sessionId, surfaceId, {
        type: "input.key",
        surfaceId: BrowserSurfaceIdSchema.parse(surfaceId),
        action: "down",
        key: "a",
        code: "KeyA",
        modifiers: [],
      });

      // Release first surface and synchronously retain second surface in the same session.
      releaseFirst();
      const releaseSecond = store.retain(sessionId, secondSurfaceId, {
        picture: false,
        selected: true,
      });
      expect(sockets).toHaveLength(1);
      expect(socket.closes).toEqual([]);
      // Before Host confirms B's subscriptionRevision, B is connecting (not admitted) and blocks input.
      const pendingStatus = store.status(sessionId, secondSurfaceId);
      expect(pendingStatus.admitted).toBeUndefined();
      expect(pendingStatus.status).toBe("connecting");
      const sentBeforeConfirm = socket.sent.length;
      expect(() =>
        store.send(sessionId, secondSurfaceId, {
          type: "input.key",
          surfaceId: BrowserSurfaceIdSchema.parse(secondSurfaceId),
          action: "down",
          key: "b",
          code: "KeyB",
          modifiers: [],
        }),
      ).toThrow("not synchronized");
      expect(socket.sent.length).toBe(sentBeforeConfirm);
      expect(
        socket.sent
          .map((raw) => JSON.parse(raw) as Record<string, unknown>)
          .filter((msg) => msg.type === "stream.subscribe"),
      ).toMatchObject([
        {
          type: "stream.subscribe",
          surfaceId,
          frames: false,
          subscriptionRevision: 1,
          selected: true,
        },
        {
          type: "stream.subscribe",
          surfaceId: secondSurfaceId,
          frames: false,
          subscriptionRevision: 2,
          selected: true,
        },
      ]);
      // Replayed snapshot negotiates editing for the newly targeted surface.
      expect(seen).toContainEqual({ type: "browser.snapshot", surfaceId: secondSurfaceId });

      // B's dialog arriving before A's drained metadata must NOT confirm B or let A's late
      // metadata/clipboard/frames close the socket with 4002.
      socket.receive({
        type: "browser.dialog.changed",
        surfaceId: secondSurfaceId,
        subscriptionRevision: 2,
        dialog: null,
      });
      expect(store.status(sessionId, secondSurfaceId).admitted).toBeUndefined();
      socket.picture(1, surfaceId);
      socket.receive({
        type: "browser.surface",
        surfaceId,
        subscriptionRevision: 1,
        surface: makeSurface(surfaceId, "Stale first"),
        icon: key,
      });
      socket.receive({
        type: "clipboard.result",
        surfaceId,
        subscriptionRevision: 1,
        operationId: "00000000-0000-4000-8000-000000000099",
        outcome: "copied",
      });
      expect(store.status(sessionId, secondSurfaceId).error).toBeNull();
      expect(socket.closes).toEqual([]);

      // New surface confirms at revision 2 and resolves icon keys already cached on the connection.
      socket.receive({
        type: "browser.surface",
        surfaceId: secondSurfaceId,
        subscriptionRevision: 2,
        surface: makeSurface(secondSurfaceId, "Second"),
        icon: key,
      });
      const secondStatus = store.status(sessionId, secondSurfaceId);
      expect(secondStatus.admitted).toBe(true);
      expect(secondStatus.status).toBe("live");
      expect(secondStatus.admissionId).not.toBe(firstAdmission);
      expect(store.surface(sessionId, secondSurfaceId)).toMatchObject({
        id: secondSurfaceId,
        title: "Second",
        favicon,
      });

      // Outlet-wide input sequence continues monotonically across handoffs so typing overload correlates.
      store.send(sessionId, secondSurfaceId, {
        type: "input.key",
        surfaceId: BrowserSurfaceIdSchema.parse(secondSurfaceId),
        action: "down",
        key: "b",
        code: "KeyB",
        modifiers: [],
      });
      const lastInput = JSON.parse(socket.sent.at(-1)!) as { inputSequence?: number };
      expect(lastInput.inputSequence).toBeGreaterThan(1);
      socket.receive({
        type: "browser.error",
        subscriptionRevision: 2,
        inputSequence: lastInput.inputSequence,
        error: {
          code: "conflict",
          message: "Input queue full",
          retryable: true,
          reason: "browser-input-overload",
        },
      });
      expect(store.status(sessionId, secondSurfaceId).inputError?.reason).toBe(
        "browser-typing-overload",
      );

      // A->B->C rapid switch: late revision-1 message from A after switching to C does not kill C.
      releaseSecond();
      const releaseC = store.retain(sessionId, thirdSurfaceId, { picture: false });
      socket.receive({
        type: "browser.surface",
        surfaceId,
        subscriptionRevision: 1,
        surface: makeSurface(surfaceId, "Very stale A"),
      });
      socket.receive({
        type: "browser.surface",
        surfaceId: secondSurfaceId,
        subscriptionRevision: 2,
        surface: makeSurface(secondSurfaceId, "Stale B"),
      });
      expect(socket.closes).toEqual([]);
      // Rejected retarget (surface: null at revision 3) notifies onMessage without killing the socket.
      socket.receive({
        type: "browser.surface",
        surfaceId: thirdSurfaceId,
        subscriptionRevision: 3,
        surface: null,
      });
      expect(socket.closes).toEqual([]);
      expect(store.status(sessionId, thirdSurfaceId).admitted).toBeUndefined();
      // Confirm C at revision 3, then verify an unrelated fourth surface is still terminal.
      socket.receive({
        type: "browser.surface",
        surfaceId: thirdSurfaceId,
        subscriptionRevision: 3,
        surface: makeSurface(thirdSurfaceId, "Third"),
      });
      expect(store.status(sessionId, thirdSurfaceId).admitted).toBe(true);
      socket.picture(2, "srf_00000000-0000-4000-8000-000000000004");
      expect(store.status(sessionId, thirdSurfaceId).error).not.toBeNull();
      expect(socket.closes).toMatchObject([{ code: 4002 }]);
      releaseC();

      // Unclaimed released socket closes on the next microtask, and peer 4002 triggers onTerminal.
      const releaseFourth = store.retain(sessionId, "srf_00000000-0000-4000-8000-000000000004", {
        picture: false,
      });
      sockets[1]!.open();
      sockets[1]!.admit();
      sockets[1]!.close(4002, "Stale target");
      expect(terminal).toEqual([
        { sessionId, surfaceId: "srf_00000000-0000-4000-8000-000000000004", code: 4002 },
      ]);
      releaseFourth();

      const releaseFifth = store.retain(sessionId, "srf_00000000-0000-4000-8000-000000000005", {
        picture: false,
      });
      sockets[2]!.open();
      sockets[2]!.admit();
      releaseFifth();
      expect(sockets[2]!.closes).toEqual([]);
      await Promise.resolve();
      expect(sockets[2]!.closes).toMatchObject([{ code: 1000 }]);
    } finally {
      store.dispose();
    }
  });

  it("holds admission until browser.surface even if a cached frame arrives first, and suppresses queued raster demand on rejected retargets", async () => {
    const sockets: TargetSocket[] = [];
    const store = new BrowserWatchStore(
      () => {
        const socket = new TargetSocket();
        sockets.push(socket);
        return socket;
      },
      "control",
      undefined,
      () => 0,
      () => false,
      undefined,
      () => false,
      () => true,
      undefined,
      () => true,
    );
    const secondSurfaceId = "srf_00000000-0000-4000-8000-000000000002";
    const rejectedSurfaceId = "srf_00000000-0000-4000-8000-000000000003";
    const makeSurface = (id: string, title: string) => ({
      id,
      title,
      url: "https://outlet.arcteryx.com/",
      favicon: null,
      state: "live" as const,
      documentId: `doc-${id}`,
      geometryRevision: 1,
      loading: false,
      navigationFailed: false,
      canGoBack: false,
      canGoForward: false,
      sizedByAgent: false,
    });
    const demands = (socket: TargetSocket) =>
      socket.sent
        .map((raw) => JSON.parse(raw) as { type: string; surfaceId?: string })
        .filter((msg) => msg.type === "stream.demand");
    try {
      const releaseA = store.retain(sessionId, surfaceId, { picture: true, rasterDemand: true });
      const socket = sockets[0]!;
      socket.open();
      socket.admit();
      // Before rev 1 browser.surface confirms A, A is not admitted and queued demand does not flush.
      await Promise.resolve();
      expect(store.status(sessionId, surfaceId).admitted).toBeUndefined();
      expect(demands(socket)).toEqual([]);

      socket.receive({
        type: "browser.surface",
        surfaceId,
        subscriptionRevision: 1,
        surface: makeSurface(surfaceId, "A"),
      });
      await Promise.resolve();
      expect(store.status(sessionId, surfaceId).admitted).toBe(true);
      expect(demands(socket)).toHaveLength(1);

      // Retarget A -> rejectedSurfaceId: Host rejects with surface: null; queued demand must NOT send.
      releaseA();
      const releaseRejected = store.retain(sessionId, rejectedSurfaceId, {
        picture: true,
        rasterDemand: true,
      });
      socket.receive({
        type: "browser.surface",
        surfaceId: rejectedSurfaceId,
        subscriptionRevision: 2,
        surface: null,
      });
      await Promise.resolve();
      expect(store.status(sessionId, rejectedSurfaceId).admitted).toBeUndefined();
      expect(demands(socket)).toHaveLength(1);
      expect(socket.closes).toEqual([]);

      // Retarget to B where a cached binary frame arrives BEFORE browser.surface (rev 3).
      releaseRejected();
      const releaseB = store.retain(sessionId, secondSurfaceId, {
        picture: true,
        rasterDemand: true,
      });
      socket.picture(1, secondSurfaceId);
      // Frame is buffered, but B stays unadmitted and connecting until browser.surface arrives.
      expect(store.get(sessionId, secondSurfaceId).frame?.header.frameId).toBe(1);
      expect(store.status(sessionId, secondSurfaceId).admitted).toBeUndefined();
      expect(store.status(sessionId, secondSurfaceId).status).toBe("connecting");
      await Promise.resolve();
      expect(demands(socket)).toHaveLength(1);

      // Host confirms browser.surface (rev 3): B immediately becomes live + admitted and flushes demand.
      socket.receive({
        type: "browser.surface",
        surfaceId: secondSurfaceId,
        subscriptionRevision: 3,
        surface: makeSurface(secondSurfaceId, "B"),
      });
      expect(store.status(sessionId, secondSurfaceId).admitted).toBe(true);
      expect(store.status(sessionId, secondSurfaceId).status).toBe("live");
      await Promise.resolve();
      expect(demands(socket)).toHaveLength(2);
      expect(demands(socket)[1]).toMatchObject({ surfaceId: secondSurfaceId });

      // Same-tab resubscription (upgrading to selected) bumps revision to 4:
      // unversioned browser.surface does NOT confirm, send() is blocked until rev 4 arrives,
      // and a capacity refusal arriving ahead of browser.surface (rev 4) is preserved on confirm.
      const releaseExtra = store.retain(sessionId, secondSurfaceId, {
        picture: true,
        rasterDemand: true,
        selected: true,
      });
      expect(store.status(sessionId, secondSurfaceId).admitted).toBeUndefined();
      expect(() =>
        store.send(sessionId, secondSurfaceId, {
          type: "input.key",
          surfaceId: BrowserSurfaceIdSchema.parse(secondSurfaceId),
          action: "down",
          key: "x",
          code: "KeyX",
          modifiers: [],
        }),
      ).toThrow("not synchronized");
      // Unversioned browser.surface must not confirm revision 4 or mutate the surface cache.
      socket.receive({
        type: "browser.surface",
        surfaceId: secondSurfaceId,
        surface: makeSurface(secondSurfaceId, "Unversioned"),
      });
      expect(store.status(sessionId, secondSurfaceId).admitted).toBeUndefined();
      expect(store.surface(sessionId, secondSurfaceId)?.title).toBe("B");
      // Capacity refusal for rev 4 arrives before browser.surface (rev 4): preserved on confirm,
      // then cleared if capture recovers to admitted before or after confirmation.
      socket.receive({
        type: "browser.stream.state",
        surfaceId: secondSurfaceId,
        subscriptionRevision: 4,
        state: "capacity",
      });
      socket.receive({
        type: "browser.surface",
        surfaceId: secondSurfaceId,
        subscriptionRevision: 4,
        surface: makeSurface(secondSurfaceId, "B"),
      });
      expect(store.status(sessionId, secondSurfaceId)).toMatchObject({
        admitted: true,
        status: "unavailable",
        error: { code: "rejected", reason: "browser-capture-limit" },
      });
      socket.receive({
        type: "browser.stream.state",
        surfaceId: secondSurfaceId,
        subscriptionRevision: 4,
        state: "admitted",
      });
      expect(store.status(sessionId, secondSurfaceId)).toMatchObject({
        admitted: true,
        status: "connecting",
        error: null,
      });
      releaseExtra();
      releaseB();
    } finally {
      store.dispose();
    }
  });
  describe("raster demand", () => {
    const flush = async () => {
      for (let turn = 0; turn < 3; turn++) await Promise.resolve();
    };
    const sent = (socket: TargetSocket) =>
      socket.sent.map((message) => JSON.parse(message) as Record<string, unknown>);
    const demands = (socket: TargetSocket) =>
      sent(socket)
        .filter((message) => message.type === "stream.demand")
        .map((message) => message.density);
    const create = (sockets: TargetSocket[], supported = true) =>
      new BrowserWatchStore(
        () => {
          const socket = new TargetSocket();
          sockets.push(socket);
          return socket;
        },
        "control",
        undefined,
        () => 0,
        () => false,
        undefined,
        () => false,
        () => supported,
      );

    it("asks one target for its panes' maximum without resubscribing or touching input", async () => {
      const sockets: TargetSocket[] = [];
      const store = create(sockets);
      const first = store.rasterDemand(sessionId, surfaceId);
      const releaseFirst = store.retain(sessionId, surfaceId, { rasterDemand: true });
      const releaseSecond = store.retain(sessionId, surfaceId, { rasterDemand: true });
      const socket = sockets[0]!;
      socket.open();
      await flush();
      expect(demands(socket)).toEqual([]);
      socket.admit();
      const second = store.rasterDemand(sessionId, surfaceId);
      await flush();
      // Unmeasured panes ask for the densest raster.
      expect(demands(socket)).toEqual([2]);
      first.update(1);
      second.update(0.75);
      first.update(1.25);
      await flush();
      expect(demands(socket)).toEqual([2, 1.25]);
      first.release();
      first.release();
      first.update(2);
      await flush();
      expect(demands(socket)).toEqual([2, 1.25, 0.75]);
      // A remount inside one turn sends nothing.
      second.release();
      const remounted = store.rasterDemand(sessionId, surfaceId);
      remounted.update(0.75);
      await flush();
      expect(demands(socket)).toEqual([2, 1.25, 0.75]);
      expect(sent(socket).filter((message) => message.type === "stream.subscribe")).toHaveLength(1);
      expect(
        sent(socket).filter(
          (message) => message.type === "stream.demand" && "inputSequence" in message,
        ),
      ).toEqual([]);
      expect(socket.sent.some((message) => message.includes("input.cancel"))).toBe(false);
      expect(socket.closes).toEqual([]);
      remounted.release();
      releaseSecond();
      releaseFirst();
      store.dispose();
    });

    it("keeps the densest raster while any picture holder does not state demand", async () => {
      const sockets: TargetSocket[] = [];
      const store = create(sockets);
      const release = store.retain(sessionId, surfaceId, { rasterDemand: true });
      const lease = store.rasterDemand(sessionId, surfaceId);
      lease.update(1);
      const socket = sockets[0]!;
      socket.open();
      socket.admit();
      await flush();
      expect(demands(socket)).toEqual([1]);
      const silent = store.retain(sessionId, surfaceId);
      const following = store.retain(sessionId, surfaceId, { picture: false });
      await flush();
      expect(demands(socket)).toEqual([1, 2]);
      silent();
      await flush();
      expect(demands(socket)).toEqual([1, 2, 1]);
      release();
      lease.release();
      await flush();
      // Following without pictures asks for no raster at all.
      expect(demands(socket)).toEqual([1, 2, 1]);
      following();
      store.dispose();
    });

    it("never sends demand to a Host that does not advertise it", async () => {
      const sockets: TargetSocket[] = [];
      const store = create(sockets, false);
      const release = store.retain(sessionId, surfaceId, { rasterDemand: true });
      const lease = store.rasterDemand(sessionId, surfaceId);
      sockets[0]!.open();
      sockets[0]!.admit();
      lease.update(0.75);
      await flush();
      expect(demands(sockets[0]!)).toEqual([]);
      lease.release();
      release();
      store.dispose();
    });

    it("restates demand on each authorized socket and forgets released leases", async () => {
      const sockets: TargetSocket[] = [];
      const store = create(sockets);
      const release = store.retain(sessionId, surfaceId, { rasterDemand: true });
      const lease = store.rasterDemand(sessionId, surfaceId);
      lease.update(1.5);
      sockets[0]!.open();
      sockets[0]!.admit();
      await flush();
      expect(demands(sockets[0]!)).toEqual([1.5]);
      store.reconnect();
      const replacement = sockets[1]!;
      replacement.open();
      await flush();
      expect(demands(replacement)).toEqual([]);
      replacement.admit();
      await flush();
      expect(demands(replacement)).toEqual([1.5]);
      lease.release();
      release();
      await flush();
      expect(replacement.closes).toMatchObject([{ code: 1000 }]);
      // Nothing of the released lease remains for the next holder.
      const again = store.retain(sessionId, surfaceId, { rasterDemand: true });
      sockets[2]!.open();
      sockets[2]!.admit();
      await flush();
      expect(demands(sockets[2]!)).toEqual([2]);
      again();
      store.dispose();
    });
  });

  it.each([false, true])(
    "negotiates pipelining only when the Host supports it (%s)",
    (supported) => {
      const socket = new TargetSocket();
      const store = new BrowserWatchStore(
        () => socket,
        "watch",
        undefined,
        () => 100,
        () => false,
        undefined,
        () => supported,
      );
      const release = store.retain(sessionId, surfaceId, { frameWindow: true });
      socket.open();
      socket.admit();
      expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
        type: "stream.subscribe",
        surfaceId,
        ...(supported ? { frameWindow: 1 } : {}),
      });
      release();
      store.dispose();
    },
  );

  it("requires every picture holder to support pipelining and settles receipts only on presentation or retirement", () => {
    const socket = new TargetSocket();
    const store = new BrowserWatchStore(
      () => socket,
      "control",
      undefined,
      () => 100,
      () => false,
      undefined,
      () => true,
    );
    const release = store.retain(sessionId, surfaceId, { frameWindow: true });
    socket.open();
    socket.admit();
    socket.picture(1);
    store.claim(sessionId, surfaceId, "00000000-0000-4000-8000-000000000001");
    socket.picture(2);
    const acknowledgements = () =>
      socket.sent
        .map((message) => JSON.parse(message))
        .filter((message) => message.type === "stream.ack");
    // The presenter can still be decoding picture 1 while picture 2 waits.
    // Replacing the store's newest frame is not a presentation or a discard.
    expect(acknowledgements()).toEqual([]);
    store.accept(sessionId, surfaceId, "00000000-0000-4000-8000-000000000001");
    expect(acknowledgements().map((message) => message.token)).toEqual([
      "00000000-0000-4000-8000-000000000001",
    ]);
    const legacy = store.retain(sessionId, surfaceId);
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: "stream.subscribe", surfaceId });
    expect(acknowledgements()).toHaveLength(2);
    legacy();
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ frameWindow: 1 });
    socket.picture(3);
    store.accept(sessionId, surfaceId, "00000000-0000-4000-8000-000000000002");
    store.accept(sessionId, surfaceId, "00000000-0000-4000-8000-000000000003");
    socket.picture(4);
    store.claim(sessionId, surfaceId, "00000000-0000-4000-8000-000000000004");
    socket.picture(5);
    store.claim(sessionId, surfaceId, "00000000-0000-4000-8000-000000000005");
    expect(acknowledgements()).toHaveLength(3);
    socket.receive({ type: "browser.stream.state", surfaceId, state: "capacity" });
    expect(socket.closes).toEqual([]);
    expect(store.get(sessionId, surfaceId).frame?.header.frameId).toBe(5);
    expect(store.status(sessionId, surfaceId)).toMatchObject({
      status: "unavailable",
      error: { code: "rejected", reason: "browser-capture-limit" },
    });
    store.accept(sessionId, surfaceId, "00000000-0000-4000-8000-000000000004");
    socket.picture(6);
    socket.picture(7);
    expect(acknowledgements()).toHaveLength(6);
    release();
    expect(acknowledgements().map((message) => message.token)).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map(
        (sequence) => `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
      ),
    );
    store.dispose();
  });

  it("ignores another surface's events until the Host answers its subscription", () => {
    const sessionId = `bsn_${crypto.randomUUID()}`;
    const socket = new TargetSocket();
    const received: string[] = [];
    const store = new BrowserWatchStore(
      () => socket,
      "control",
      (_sessionId, message) => received.push(message.type),
      () => 60_000,
      () => false,
    );
    const release = store.retain(sessionId, "page-a", { picture: false });
    socket.open();
    socket.receive({
      access: "read-write",
      dialog: null,
      sessionId,
      state: "ready",
      surfaces: [
        { active: false, id: "page-a", title: "Watched", url: "https://example.com/a" },
        { active: true, id: "page-b", title: "Download", url: "https://example.com/b" },
      ],
      targetedStreamingVersion: 1,
      type: "browser.snapshot",
    });
    expect(JSON.parse(socket.sent.at(-1) ?? "null")).toMatchObject({
      type: "stream.subscribe",
      surfaceId: "page-a",
    });

    // Sent by the Host before it took the subscription: the active surface's.
    const otherDialog = {
      id: "00000000-0000-4000-8000-0000000000e1",
      message: "Leave page?",
      surfaceId: "page-b",
      type: "confirm",
    };
    socket.receive({ type: "browser.dialog.changed", dialog: otherDialog });
    socket.receive({
      type: "browser.editing",
      surfaceId: "page-b",
      context: { contextId: crypto.randomUUID(), field: null, caret: null },
    });
    expect(socket.closes).toEqual([]);
    expect(store.get(sessionId, "page-a").error).toBeNull();
    expect(received).toEqual(["browser.snapshot"]);

    socket.receive({ type: "browser.dialog.changed", surfaceId: "page-a", dialog: null });
    expect(received).toEqual(["browser.snapshot", "browser.dialog.changed"]);
    socket.receive({ type: "browser.dialog.changed", surfaceId: "page-b", dialog: otherDialog });
    expect(store.get(sessionId, "page-a").error).toEqual({
      code: "open-failed",
      resource: "this page",
    });
    expect(socket.closes).toMatchObject([{ code: 4002 }]);
    release();
  });
});

describe("frames a target cannot read", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function target() {
    const sockets: TargetSocket[] = [];
    const delays: Array<readonly [number, number]> = [];
    const store = new BrowserWatchStore(
      () => {
        const socket = new TargetSocket();
        sockets.push(socket);
        return socket;
      },
      "watch",
      undefined,
      (attempt, unreadableFrames) => {
        delays.push([attempt, unreadableFrames]);
        return 10 * 2 ** Math.max(attempt, unreadableFrames - 1);
      },
    );
    return { delays, release: store.retain(sessionId, surfaceId), sockets, store };
  }
  const unreadable = { type: "browser.surface", surfaceId, surface: "unreadable" };
  const state = (f: ReturnType<typeof target>) => f.store.get(sessionId, surfaceId);
  /** Fails three times right after a snapshot, which leaves a 40ms wait running. */
  function failThrice(f: ReturnType<typeof target>) {
    for (const delay of [10, 20]) {
      const socket = f.sockets.at(-1)!;
      socket.open();
      socket.admit();
      socket.garbled();
      vi.advanceTimersByTime(delay);
    }
    const socket = f.sockets.at(-1)!;
    socket.open();
    socket.admit();
    socket.garbled();
  }

  it.each([
    ["unreadable JSON", (socket: TargetSocket) => socket.garbled()],
    ["a message its schema refuses", (socket: TargetSocket) => socket.receive(unreadable)],
    [
      "a message past its size limit",
      (socket: TargetSocket) => socket.receive("x".repeat(1024 * 1024 + 1)),
    ],
  ])("reconnects after %s, keeping the last picture and taking no input", (_name, lose) => {
    const f = target();
    const socket = f.sockets[0]!;
    socket.open();
    socket.admit();
    socket.picture(1);
    const { frame } = state(f);
    expect(frame).not.toBeNull();
    lose(socket);
    expect(socket.closes).toMatchObject([{ code: 4002 }]);
    expect(state(f)).toMatchObject({ error: null, status: "connecting" });
    expect(state(f).frame).toBe(frame);
    vi.advanceTimersByTime(9);
    expect(f.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(f.sockets).toHaveLength(2);
    expect(state(f).status).toBe("connecting");
    f.release();
  });

  it.each([
    ["a header that is not JSON", (socket: TargetSocket) => socket.pictureWithHeader("{ not json")],
    ["a header its schema refuses", (socket: TargetSocket) => socket.pictureWithHeader("{}")],
    ["a frame too short to hold one", (socket: TargetSocket) => socket.receive(new ArrayBuffer(2))],
    [
      "a header length past its end",
      (socket: TargetSocket) => {
        const bytes = new Uint8Array(16);
        new DataView(bytes.buffer).setUint32(0, 1_000);
        socket.receive(bytes.buffer);
      },
    ],
  ])("reconnects after a picture with %s, however the decoder reports it", (_name, lose) => {
    const f = target();
    const socket = f.sockets[0]!;
    socket.open();
    socket.admit();
    socket.picture(1);
    const { frame } = state(f);
    lose(socket);
    expect(socket.closes).toMatchObject([{ code: 4002 }]);
    expect(state(f)).toMatchObject({ error: null, status: "connecting" });
    expect(state(f).frame).toBe(frame);
    vi.advanceTimersByTime(10);
    expect(f.sockets).toHaveLength(2);
    f.store.reconnect();
    expect(state(f).error).toBeNull();
    f.release();
  });

  it.each([
    ["a picture", (socket: TargetSocket, sequence: number) => socket.picture(sequence)],
    [
      "a message",
      (socket: TargetSocket) =>
        socket.receive({
          type: "browser.surface",
          surfaceId,
          surface: {
            id: surfaceId,
            title: "Page",
            url: "about:blank",
            favicon: null,
            state: "live",
            documentId: "document",
            geometryRevision: 1,
            loading: false,
            navigationFailed: false,
            canGoBack: false,
            canGoForward: false,
            sizedByAgent: false,
          },
        }),
    ],
  ])("keeps counting failures until %s is read on a socket that has stayed up", (_name, read) => {
    const f = target();
    failThrice(f);
    expect(f.delays.at(-1)).toEqual([0, 3]);
    vi.advanceTimersByTime(40);
    const socket = f.sockets.at(-1)!;
    socket.open();
    socket.admit();
    read(socket, 1);
    vi.advanceTimersByTime(healthySocketMs);
    read(socket, 2);
    socket.garbled();
    expect(f.delays.at(-1)).toEqual([0, 1]);
    f.release();
  });

  it.each([
    ["the Host's dialog reply", (socket: TargetSocket) => socket.subscribed()],
    [
      "a good picture",
      (socket: TargetSocket) => {
        socket.subscribed();
        socket.picture(1);
      },
    ],
    [
      "the stream's state",
      (socket: TargetSocket) =>
        socket.receive({ type: "browser.stream.state", state: "admitted", surfaceId }),
    ],
  ])("grows the delay when %s precedes the same bad picture on every connect", (_name, reply) => {
    const f = target();
    for (const [failures, delay] of [
      [1, 10],
      [2, 20],
      [3, 40],
      [4, 80],
    ] as const) {
      const socket = f.sockets.at(-1)!;
      socket.open();
      socket.admit();
      reply(socket);
      socket.pictureWithHeader("{ not json");
      expect(f.delays.at(-1)).toEqual([0, failures]);
      vi.advanceTimersByTime(delay);
    }
    f.release();
  });

  it("keeps counting when the frame that fails after each snapshot is a picture", () => {
    const f = target();
    for (const [failures, delay] of [
      [1, 10],
      [2, 20],
      [3, 40],
    ] as const) {
      const socket = f.sockets.at(-1)!;
      socket.open();
      socket.admit();
      socket.pictureWithHeader("{ not json");
      expect(f.delays.at(-1)).toEqual([0, failures]);
      vi.advanceTimersByTime(delay);
    }
    f.release();
  });

  it("acknowledges to a new socket only the frames that socket sent", () => {
    const f = target();
    const token = (sequence: number) =>
      `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
    const first = f.sockets[0]!;
    first.open();
    first.admit();
    for (let sequence = 1; sequence <= 8; sequence += 1) {
      first.picture(sequence);
      f.store.claim(sessionId, surfaceId, token(sequence));
    }
    first.garbled();
    vi.advanceTimersByTime(10);
    const next = f.sockets[1]!;
    next.open();
    next.admit();
    next.picture(9);
    expect(next.closes).toEqual([]);
    expect(state(f)).toMatchObject({ error: null, status: "live" });
    f.store.accept(sessionId, surfaceId, token(9));
    const acknowledged = next.sent
      .map((sent) => JSON.parse(sent) as { type: string; token?: string })
      .filter(({ type }) => type === "stream.ack")
      .map((message) => message.token);
    expect(acknowledged).toEqual([token(9)]);
    f.release();
  });

  it("keeps its retry time through network changes and another holder, and a fresh view tries at once", () => {
    const f = target();
    failThrice(f);
    vi.advanceTimersByTime(10);
    f.store.reconnect();
    f.store.reconnect();
    const second = f.store.retain(sessionId, surfaceId);
    expect(f.sockets).toHaveLength(3);
    vi.advanceTimersByTime(29);
    expect(f.sockets).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(f.sockets).toHaveLength(4);
    second();
    f.release();
    const fresh = f.store.retain(sessionId, surfaceId);
    expect(f.sockets).toHaveLength(5);
    fresh();
  });

  it("does not restart an attempt in flight", () => {
    const f = target();
    failThrice(f);
    vi.advanceTimersByTime(40);
    expect(f.sockets).toHaveLength(4);
    f.store.reconnect();
    expect(f.sockets).toHaveLength(4);
    f.release();
  });

  it.each([
    [
      "a Host that refuses target control",
      (socket: TargetSocket) => {
        socket.admit();
        socket.receive({
          type: "browser.error",
          error: {
            code: "bad_message",
            message: "Update the Host.",
            reason: "browser-target-control-unsupported",
            retryable: false,
          },
        });
      },
    ],
    [
      "a Host without targeted streaming",
      (socket: TargetSocket) =>
        socket.receive({
          type: "browser.snapshot",
          sessionId,
          state: "ready",
          access: "read-write",
          dialog: null,
          surfaces: [{ id: surfaceId, active: true, title: "Page", url: "about:blank" }],
        }),
    ],
    [
      "a picture of another target",
      (socket: TargetSocket) => {
        socket.admit();
        socket.picture(1, "srf_00000000-0000-4000-8000-000000000002");
      },
    ],
    [
      "the Host closing with a protocol violation",
      (socket: TargetSocket) => {
        socket.admit();
        socket.drop(4002);
      },
    ],
    [
      "access ending",
      (socket: TargetSocket) => {
        socket.admit();
        socket.drop(4003);
      },
    ],
  ])("still stops for good on %s", (_name, stop) => {
    const f = target();
    const socket = f.sockets[0]!;
    socket.open();
    stop(socket);
    expect(state(f).error).not.toBeNull();
    vi.advanceTimersByTime(600_000);
    f.store.reconnect();
    expect(f.sockets).toHaveLength(1);
    f.release();
  });
});

describe("retained browser pictures", () => {
  let sockets: TargetSocket[];
  let store: BrowserWatchStore;
  beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
    store = new BrowserWatchStore(
      () => {
        const socket = new TargetSocket();
        sockets.push(socket);
        return socket;
      },
      "watch",
      undefined,
      () => 100,
    );
  });
  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
  });

  it.each(["hidden", "network", "transport"] as const)(
    "keeps its picture through %s until the new socket delivers",
    (reason) => {
      store.retain(sessionId, surfaceId);
      sockets[0]!.open();
      sockets[0]!.admit();
      sockets[0]!.picture();
      expect(store.get(sessionId, surfaceId).error).toBeNull();
      const first = store.get(sessionId, surfaceId).frame;
      expect(first).not.toBeNull();
      const statuses: string[] = [];
      const stop = store.subscribe(sessionId, surfaceId, () => {
        statuses.push(store.get(sessionId, surfaceId).status);
      });
      if (reason === "hidden") store.suspend(true);
      else if (reason === "network") store.reconnect();
      else sockets[0]!.drop(1006);
      expect(store.get(sessionId, surfaceId).frame).toBe(first);
      expect(store.get(sessionId, surfaceId).status).toBe("connecting");
      if (reason === "transport") vi.advanceTimersByTime(100);
      if (reason === "hidden") store.suspend(false);
      expect(sockets).toHaveLength(2);
      sockets[1]!.open();
      sockets[1]!.admit();
      expect(store.get(sessionId, surfaceId).frame).toBe(first);
      sockets[1]!.picture();
      stop();
      expect(statuses).not.toContain("unavailable");
      expect(store.get(sessionId, surfaceId).frame).not.toBe(first);
      expect(store.get(sessionId, surfaceId).status).toBe("live");
    },
  );

  it.each([1008, 4003, 4002, "clear"] as const)(
    "clears the retained browser picture on terminal %s",
    (reason) => {
      store.retain(sessionId, surfaceId);
      sockets[0]!.open();
      sockets[0]!.admit();
      sockets[0]!.picture();
      expect(store.get(sessionId, surfaceId).frame).not.toBeNull();
      if (reason === "clear") store.clear();
      else sockets[0]!.drop(reason);
      expect(store.get(sessionId, surfaceId)).toMatchObject({ frame: null, status: "unavailable" });
      vi.advanceTimersByTime(100);
      expect(sockets).toHaveLength(1);
    },
  );
});

it("keeps a retained target's frame through eligibility gaps, releases transport and credit, and clears on access loss", () => {
  const sockets: TargetSocket[] = [];
  const store = new BrowserWatchStore(
    () => {
      const socket = new TargetSocket();
      sockets.push(socket);
      return socket;
    },
    "watch",
    undefined,
    () => 100,
  );
  const release = store.retain(sessionId, surfaceId);
  try {
    const first = sockets[0]!;
    first.open();
    first.admit();
    first.picture();
    const frame = store.get(sessionId, surfaceId).frame;
    expect(frame).not.toBeNull();
    store.reconcile(() => false);
    expect(first.readyState).toBe(3);
    expect(store.get(sessionId, surfaceId)).toMatchObject({ frame, status: "connecting" });
    store.reconcile(() => true);
    expect(sockets).toHaveLength(2);
    const restored = sockets[1]!;
    restored.open();
    restored.admit();
    expect(store.get(sessionId, surfaceId).frame).toBe(frame);
    restored.drop(4003);
    expect(store.get(sessionId, surfaceId).frame).toBeNull();
  } finally {
    release();
    store.dispose();
  }
});

it.each([false, true])(
  "clears catalog-revoked frames and inactive presenter fences before socket close (released %s)",
  (released) => {
    const socket = new TargetSocket();
    const store = new BrowserWatchStore(
      () => socket,
      "watch",
      undefined,
      () => 100,
    );
    const changed = vi.fn();
    const unsubscribe = store.subscribe(sessionId, surfaceId, changed);
    const release = store.retain(sessionId, surfaceId);
    try {
      socket.open();
      socket.admit();
      socket.picture();
      const before = store.invalidationKey(sessionId, surfaceId);
      if (released) release();
      else store.reconcile(() => false);
      changed.mockClear();
      store.reconcile(
        () => false,
        () => false,
      );
      expect(store.get(sessionId, surfaceId).frame).toBeNull();
      expect(store.invalidationKey(sessionId, surfaceId)).not.toBe(before);
      expect(changed).toHaveBeenCalled();
    } finally {
      release();
      unsubscribe();
      store.dispose();
    }
  },
);

it("stops a cloud-tab typing burst on browser-input-overload, keeps an ordered prefix and held releases, and shows one typing sentence", async () => {
  vi.useFakeTimers();
  const socket = new TargetSocket();
  const watch = new BrowserWatchStore(
    () => socket,
    "control",
    (sid, message, srf) => editing.receive(sid, message, srf),
    () => 0,
  );
  const editing = new BrowserEditingStore((sid, srf, command) => watch.send(sid, srf, command));
  const release = watch.retain(sessionId, surfaceId);
  const statusIssues: (string | null)[] = [];
  const unsubscribeStatus = watch.subscribeStatus(sessionId, surfaceId, () => {
    const issue = watch.status(sessionId, surfaceId).inputError;
    statusIssues.push(issue ? presentClientIssue(issue).title : null);
  });

  // Model the runtime's 128-entry BrowserInputLane + reserved cleanup releases:
  // ordinary presses saturate past 128 pending entries and emit browser-input-overload;
  // releases for already-admitted presses always bypass ordinary capacity.
  const queueLimit = 128;
  const admittedKeys: {
    readonly action: string;
    readonly code: string | undefined;
    readonly text: string | undefined;
  }[] = [];
  const reservedReleases = new Set<string>();
  const pending: {
    readonly action: string;
    readonly code: string | undefined;
    readonly text: string | undefined;
  }[] = [];
  let freedAfterOverload = false;
  const originalSend = socket.send.bind(socket);
  socket.send = (raw: string) => {
    originalSend(raw);
    const frame = JSON.parse(raw) as {
      type: string;
      action?: string;
      code?: string;
      text?: string;
      inputSequence?: number;
      inputGeneration?: number;
    };
    if (frame.type !== "input.key") return;
    const isRelease = frame.action === "up";
    const isReserved = isRelease && frame.code !== undefined && reservedReleases.has(frame.code);
    if (isRelease && !isReserved) return;
    if (!isReserved && pending.length >= queueLimit) {
      socket.receive({
        type: "browser.error",
        inputSequence: frame.inputSequence,
        inputGeneration: frame.inputGeneration,
        error: {
          code: "conflict",
          reason: "browser-input-overload",
          message: "Browser input was not applied. Try the action again.",
          retryable: false,
        },
      });
      // Free a queue slot right after the first overload refusal: if the viewer kept sending
      // trailing keys, they would land past the gap and break the ordered prefix invariant.
      if (!freedAfterOverload && pending.length > 0) {
        freedAfterOverload = true;
        admittedKeys.push(pending.shift()!);
      }
      return;
    }
    if (!isRelease && frame.code) reservedReleases.add(frame.code);
    if (isReserved && frame.code) reservedReleases.delete(frame.code);
    pending.push({ action: frame.action ?? "", code: frame.code, text: frame.text });
  };

  try {
    socket.open();
    socket.admit();
    editing.negotiate(sessionId, 2, surfaceId, true);
    socket.subscribed();
    socket.picture();
    statusIssues.length = 0;

    const target = editing.target(sessionId, surfaceId);
    const first200 = "abcdefghijklmnopqrstuvwxyz0123456789".repeat(6).slice(0, 200);

    // Hold Shift down first so we also prove its reserved release still goes out after overload.
    await target.send({
      kind: "key",
      keystroke: { action: "down", key: "Shift", code: "ShiftLeft", modifiers: ["shift"] },
    });
    for (const ch of first200) {
      const code = ch >= "0" && ch <= "9" ? `Digit${ch}` : `Key${ch.toUpperCase()}`;
      await target.send({
        kind: "key",
        keystroke: { action: "down", key: ch, code, modifiers: ["shift"], text: ch },
      });
      await target.send({
        kind: "key",
        keystroke: { action: "up", key: ch, code, modifiers: ["shift"] },
      });
    }
    await target.send({
      kind: "key",
      keystroke: { action: "up", key: "Shift", code: "ShiftLeft", modifiers: [] },
    });

    // Simulate duplicate in-flight overload replies arriving from keys already on the wire.
    const sentKeyFrames = socket.sent
      .map((raw) => JSON.parse(raw) as { type: string; action?: string; inputSequence?: number })
      .filter((frame) => frame.type === "input.key");
    const lastSentKeySeq = sentKeyFrames.at(-1)?.inputSequence;
    socket.receive({
      type: "browser.error",
      inputSequence: lastSentKeySeq,
      error: {
        code: "conflict",
        reason: "browser-input-overload",
        message: "Browser input was not applied. Try the action again.",
        retryable: false,
      },
    });

    // Drain the admitted queue to see exactly what arrived at the page.
    while (pending.length > 0) admittedKeys.push(pending.shift()!);
    const arrivedText = admittedKeys
      .filter((entry) => entry.action === "down" && entry.text)
      .map((entry) => entry.text!)
      .join("");

    // Exact prefix in order, stopped right after the lane saturated (no tail keys sent after refusal).
    expect(arrivedText.length).toBeGreaterThan(0);
    expect(arrivedText.length).toBeLessThan(first200.length);
    expect(first200.startsWith(arrivedText)).toBe(true);
    // Held Shift release was still delivered via the reserved cleanup slot.
    expect(admittedKeys.at(-1)).toMatchObject({ action: "up", code: "ShiftLeft" });
    // Client stopped sending key-down commands right after the first refusal instead of sending all 200.
    const sentDowns = sentKeyFrames.filter((frame) => frame.action === "down");
    expect(sentDowns.length).toBeLessThan(100);

    // One typing sentence in the product's voice, shown once per burst (not once per refused key).
    const sentence = "Typing stopped. Some of it may not have arrived: check the text.";
    const shown = watch.get(sessionId, surfaceId).inputError;
    expect(shown ? presentClientIssue(shown).title : null).toBe(sentence);
    expect(statusIssues.filter((title) => title === sentence)).toHaveLength(1);

    // After the burst goes quiet, fresh typing resumes cleanly.
    vi.advanceTimersByTime(350);
    const countBeforeResume = socket.sent.length;
    await target.send({
      kind: "key",
      keystroke: { action: "down", key: "z", code: "KeyZ", modifiers: [], text: "z" },
    });
    expect(socket.sent.length).toBe(countBeforeResume + 1);

    // A non-key overload refusal still says "Couldn't send that to the page." rather than "Typing stopped".
    watch.send(sessionId, surfaceId, {
      type: "input.pointer",
      surfaceId: BrowserSurfaceIdSchema.parse(surfaceId),
      action: "down",
      button: "left",
      geometryRevision: 1,
      x: 0.5,
      y: 0.5,
      viewportWidth: 800,
      viewportHeight: 600,
      modifiers: [],
    });
    const clickSeq = (JSON.parse(socket.sent.at(-1)!) as { inputSequence: number }).inputSequence;
    socket.receive({
      type: "browser.error",
      inputSequence: clickSeq,
      error: {
        code: "conflict",
        reason: "browser-input-overload",
        message: "Browser input was not applied.",
        retryable: false,
      },
    });
    expect(presentClientIssue(watch.get(sessionId, surfaceId).inputError!).title).toBe(
      "Couldn't send that to the page.",
    );
  } finally {
    unsubscribeStatus();
    release();
    editing.dispose();
    watch.dispose();
    vi.useRealTimers();
  }
});

it("negotiates H.264 video, claims watchToken before #set, enforces key&&seq===1 + contiguous seq, and falls back to JPEG stickily", () => {
  const socket = new TargetSocket();
  const watch = new BrowserWatchStore(
    () => socket,
    "control",
    undefined,
    () => 0,
  );
  const videoSessionId = "bsn_00000000-0000-4000-8000-000000000099";
  const videoSurfaceId = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000099");

  const makeH264 = (
    frameId: number,
    generation: number,
    seq: number,
    key: boolean,
    watchToken: string,
  ): ArrayBuffer => {
    const header = new TextEncoder().encode(
      JSON.stringify({
        encoding: "h264",
        codec: "avc1.640032",
        key,
        generation,
        seq,
        pts: frameId * 16_666,
        frameId,
        surfaceId: videoSurfaceId,
        geometryRevision: 1,
        watchToken,
        viewportWidth: 800,
        viewportHeight: 600,
        rasterWidth: 800,
        rasterHeight: 600,
      }),
    );
    const payload = new Uint8Array([0x00, 0x00, 0x00, 0x01, key ? 0x65 : 0x41]);
    const out = new Uint8Array(4 + header.byteLength + payload.byteLength);
    new DataView(out.buffer).setUint32(0, header.byteLength, false);
    out.set(header, 4);
    out.set(payload, 4 + header.byteLength);
    return out.buffer;
  };

  const videoDelivered: Array<{ frameId: number; token: string }> = [];
  const unsubVideo = watch.subscribeVideo(videoSessionId, videoSurfaceId, (frame) => {
    videoDelivered.push({ frameId: frame.header.frameId, token: frame.header.watchToken! });
  });
  const release = watch.retain(videoSessionId, videoSurfaceId, { frameWindow: true, video: true });
  try {
    socket.open();
    // Host snapshot advertises video: ["h264"] -> subscribe requests video: "h264".
    socket.receive({
      type: "browser.snapshot",
      sessionId: videoSessionId,
      state: "ready",
      access: "read-write",
      dialog: null,
      targetedStreamingVersion: 1,
      video: ["h264"],
      surfaces: [{ id: videoSurfaceId, title: "Video", url: "https://example.com", active: true }],
    });
    const subscribe = socket.sent
      .map((raw) => JSON.parse(raw))
      .find((m) => m.type === "stream.subscribe");
    expect(subscribe).toMatchObject({
      type: "stream.subscribe",
      surfaceId: videoSurfaceId,
      video: "h264",
    });
    socket.receive({ type: "browser.dialog.changed", surfaceId: videoSurfaceId, dialog: null });

    const tokBad = "00000000-0000-4000-8000-000000000101";
    const tokIdr = "00000000-0000-4000-8000-000000000102";
    const tokGap = "00000000-0000-4000-8000-000000000103";

    // Non-key new generation (seq 2) is rejected, ACKed immediately, and requests a keyframe.
    socket.receive(makeH264(1, 1, 2, false, tokBad));
    expect(videoDelivered).toHaveLength(0);
    const sentAfterBad = socket.sent.map((raw) => JSON.parse(raw));
    expect(sentAfterBad).toContainEqual({
      type: "stream.ack",
      surfaceId: videoSurfaceId,
      token: tokBad,
    });
    expect(sentAfterBad).toContainEqual({ type: "stream.keyframe", surfaceId: videoSurfaceId });

    // Valid IDR (gen 1, seq 1): watchToken MUST be claimed before #set so it is NOT auto-acked!
    const acksBefore = socket.sent.filter((r) => JSON.parse(r).type === "stream.ack").length;
    socket.receive(makeH264(2, 1, 1, true, tokIdr));
    expect(videoDelivered).toEqual([{ frameId: 2, token: tokIdr }]);
    expect(socket.sent.filter((r) => JSON.parse(r).type === "stream.ack")).toHaveLength(acksBefore);

    // Explicit accept from video consumer ACKs tokIdr.
    watch.accept(videoSessionId, videoSurfaceId, tokIdr);
    expect(socket.sent.filter((r) => JSON.parse(r).type === "stream.ack")).toHaveLength(
      acksBefore + 1,
    );

    // Sequence gap (seq 3 after seq 1) drops frame, ACKs it, and requests keyframe.
    socket.receive(makeH264(3, 1, 3, false, tokGap));
    expect(videoDelivered).toHaveLength(1);
    expect(socket.sent.map((r) => JSON.parse(r)).at(-1)).toEqual({
      type: "stream.keyframe",
      surfaceId: videoSurfaceId,
    });

    // Sticky fallback to JPEG resubscribes without `video`.
    watch.fallbackVideoToJpeg(videoSessionId, videoSurfaceId);
    const lastSub = socket.sent
      .map((r) => JSON.parse(r))
      .findLast((m) => m.type === "stream.subscribe");
    expect(lastSub).toMatchObject({ type: "stream.subscribe", surfaceId: videoSurfaceId });
    expect("video" in lastSub!).toBe(false);

    // rememberBrowserLastPicture must reject H.264 frames at the source so RunPlacePicture
    // never stores `data:image/h264;base64,...` thumbnails.
    const fakeStore = {
      invalidationKey: () => 1,
      get: () => null,
      subscribe: () => () => undefined,
    };
    const jpegFrame = {
      data: Uint8Array.from([0xff, 0xd8, 0xff]).buffer,
      header: {
        encoding: "jpeg" as const,
        frameId: 1,
        surfaceId: videoSurfaceId,
        geometryRevision: 1,
        viewportWidth: 800,
        viewportHeight: 600,
        rasterWidth: 800,
        rasterHeight: 600,
      },
    };
    const h264Frame = {
      data: Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x65]).buffer,
      header: {
        encoding: "h264" as const,
        codec: "avc1.640032",
        key: true,
        generation: 1,
        seq: 1,
        pts: 1000,
        frameId: 2,
        surfaceId: videoSurfaceId,
        geometryRevision: 1,
        viewportWidth: 800,
        viewportHeight: 600,
        rasterWidth: 800,
        rasterHeight: 600,
      },
    };
    rememberBrowserLastPicture(fakeStore, videoSessionId, videoSurfaceId, jpegFrame);
    rememberBrowserLastPicture(fakeStore, videoSessionId, videoSurfaceId, h264Frame);
    expect(getBrowserLastPicture(fakeStore, videoSessionId, videoSurfaceId)?.frame).toBe(jpegFrame);
  } finally {
    unsubVideo();
    release();
    watch.dispose();
  }
});
