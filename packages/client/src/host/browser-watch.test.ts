import { presentClientIssue } from "../feedback/client-issue.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComputerViewRetainers } from "./computer-view-retention.js";
import { BrowserEditingStore } from "./browser-editing.js";
import { BrowserWatchStore, browserInputRefusalShownMs } from "./browser-watch.js";
import type { WebSocketClient } from "./host-session-client.js";
import { healthySocketMs } from "./realtime-frames.js";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol";

const sessionId = "bsn_00000000-0000-4000-8000-000000000001";
const surfaceId = "srf_00000000-0000-4000-8000-000000000001";

it("keeps basic input refusals local to input, preserving the viewer", () => {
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
    const sentPointer = JSON.parse(socket.sent.at(-1)!) as Record<string, unknown>;
    expect(sentPointer).toMatchObject({ ...pointer, button: "left" });
    // The Host stamps the sequence; the viewer never does.
    expect(sentPointer).not.toHaveProperty("inputSequence");
    for (const reason of ["unsupported-operation", "target-suspended"]) {
      socket.receive({
        type: "browser.error",
        error: { code: "conflict", reason, message: "Raw implementation detail", retryable: false },
      });
      expect(store.get(sessionId, surfaceId)).toMatchObject({ status: "live", error: null });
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

it.each(["automatic", "explicit"])(
  "flushes only the latest Fit after an %s control reconnect",
  async (reconnect) => {
    vi.useFakeTimers();
    const sockets = [new TargetSocket(), new TargetSocket()];
    let next = 0;
    const store = new BrowserWatchStore(
      () => sockets[next++]!,
      "control",
      undefined,
      () => 0,
    );
    const release = store.retain(sessionId, surfaceId);
    try {
      sockets[0]!.open();
      sockets[0]!.admit();
      sockets[0]!.drop(1006);
      const fit = {
        type: "viewport.set" as const,
        surfaceId: BrowserSurfaceIdSchema.parse(surfaceId),
        width: 1000,
        height: 650,
      };
      store.send(sessionId, surfaceId, fit);
      store.send(sessionId, surfaceId, { ...fit, width: 1020 });
      if (reconnect === "explicit") store.reconnect();
      else await vi.advanceTimersByTimeAsync(0);
      sockets[1]!.open();
      expect(sockets[1]!.sent).toHaveLength(0);
      sockets[1]!.admit();
      expect(sockets[1]!.sent.map((data) => JSON.parse(data))).toEqual([
        { type: "stream.subscribe", surfaceId },
        { ...fit, width: 1020 },
      ]);
    } finally {
      release();
      store.dispose();
      vi.useRealTimers();
    }
  },
);

it.each(["clear", "socketless", "reconcile", "basic input"])(
  "discards an unsent Fit across %s",
  (reason) => {
    const sockets = [new TargetSocket(), new TargetSocket()];
    let next = 0;
    const store = new BrowserWatchStore(
      () => sockets[next++]!,
      "control",
      undefined,
      () => 0,
    );
    const keep = store.retain(sessionId, surfaceId, { connect: false });
    let release = store.retain(sessionId, surfaceId);
    const fit = {
      type: "viewport.set" as const,
      surfaceId: BrowserSurfaceIdSchema.parse(surfaceId),
      width: 1000,
      height: 650,
    };
    try {
      store.send(sessionId, surfaceId, fit);
      if (reason === "clear") {
        store.clear();
        store.reconcile();
      } else if (reason === "socketless") {
        release();
        expect(sockets[0]!.readyState).toBe(3);
        release = store.retain(sessionId, surfaceId);
      } else if (reason === "reconcile") {
        store.reconcile(() => false);
        store.reconcile(() => true);
      } else {
        const unsubscribe = store.subscribeStatus(sessionId, surfaceId, () => {
          const state = store.status(sessionId, surfaceId);
          if (state.admitted && state.input === "basic")
            store.send(sessionId, surfaceId, {
              type: "input.pointer",
              surfaceId: fit.surfaceId,
              action: "down",
              button: "right",
              x: 0.5,
              y: 0.5,
              modifiers: [],
              viewportWidth: 800,
              viewportHeight: 600,
            });
        });
        sockets[0]!.open();
        sockets[0]!.admit(1);
        unsubscribe();
        expect(store.status(sessionId, surfaceId).input).toBe("basic");
        expect(sockets[0]!.sent.map((frame) => JSON.parse(frame))).toEqual([
          { type: "stream.subscribe", surfaceId },
        ]);
        store.reconnect();
      }
      sockets[1]!.open();
      sockets[1]!.admit();
      expect(store.status(sessionId, surfaceId).admitted).toBe(true);
      expect(sockets[1]!.sent.map((frame) => JSON.parse(frame))).toEqual([
        { type: "stream.subscribe", surfaceId },
      ]);
    } finally {
      release();
      keep();
      store.dispose();
    }
  },
);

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

  admit(basicInput?: 1) {
    this.receive({
      type: "browser.snapshot",
      sessionId,
      state: "ready",
      access: "read-write",
      targetedStreamingVersion: 1,
      basicInput,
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
  /** What a Host that still sent pictures on this socket would send. */
  binary() {
    this.receive(new Uint8Array([0, 0, 0, 2, 0x7b, 0x7d, 0xff, 0xd8]).buffer);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  #emit(type: string, event: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event as never);
  }
}

describe("BrowserWatchStore", () => {
  it("keeps a target under a socketless hold, and opens a socket only for the others", () => {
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
    const live = store.retain(sessionId, surfaceId);
    expect(sockets).toHaveLength(1);
    sockets[0]!.open();
    sockets[0]!.admit();
    expect(store.get(sessionId, surfaceId)).toMatchObject({ admitted: true, status: "live" });
    // The view no one sees swaps its live hold for the socketless one: the socket goes, the target stays.
    live();
    expect(sockets[0]!.readyState).toBe(3);
    expect(store.has(sessionId, surfaceId)).toBe(true);
    expect(store.get(sessionId, surfaceId)).toMatchObject({ status: "connecting" });
    // Seen again: a socket opens.
    const again = store.retain(sessionId, surfaceId);
    expect(sockets).toHaveLength(2);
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
      undefined,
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
    const releaseFirst = store.retain(sessionId, surfaceId, { selected: true });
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
      const releaseSecond = store.retain(sessionId, secondSurfaceId, { selected: true });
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
        { type: "stream.subscribe", surfaceId, subscriptionRevision: 1, selected: true },
        {
          type: "stream.subscribe",
          surfaceId: secondSurfaceId,
          subscriptionRevision: 2,
          selected: true,
        },
      ]);
      // Replayed snapshot negotiates editing for the newly targeted surface.
      expect(seen).toContainEqual({ type: "browser.snapshot", surfaceId: secondSurfaceId });

      // B's dialog arriving before A's drained metadata must NOT confirm B or let A's late
      // dialog/metadata/clipboard close the socket with 4002.
      socket.receive({
        type: "browser.dialog.changed",
        surfaceId: secondSurfaceId,
        subscriptionRevision: 2,
        dialog: null,
      });
      expect(store.status(sessionId, secondSurfaceId).admitted).toBeUndefined();
      socket.receive({
        type: "browser.dialog.changed",
        surfaceId,
        subscriptionRevision: 1,
        dialog: null,
      });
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

      // The Host is the one source of sequence and generation: the viewer stamps neither.
      store.send(sessionId, secondSurfaceId, {
        type: "input.key",
        surfaceId: BrowserSurfaceIdSchema.parse(secondSurfaceId),
        action: "down",
        key: "b",
        code: "KeyB",
        modifiers: [],
      });
      const lastInput = JSON.parse(socket.sent.at(-1)!) as Record<string, unknown>;
      expect(lastInput).not.toHaveProperty("inputSequence");
      expect(lastInput).not.toHaveProperty("inputGeneration");
      socket.receive({
        type: "browser.error",
        subscriptionRevision: 2,
        inputSequence: 7,
        error: {
          code: "conflict",
          message: "Input queue full",
          retryable: true,
          reason: "browser-input-overload",
        },
      });
      // A refusal is said as it is, and nothing the person types next is held back.
      expect(store.status(sessionId, secondSurfaceId).inputError?.reason).toBe(
        "browser-input-overload",
      );
      expect(socket.closes).toEqual([]);
      store.send(sessionId, secondSurfaceId, {
        type: "input.key",
        surfaceId: BrowserSurfaceIdSchema.parse(secondSurfaceId),
        action: "down",
        key: "c",
        code: "KeyC",
        modifiers: [],
      });
      expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ type: "input.key", code: "KeyC" });

      // A->B->C rapid switch: late revision-1 message from A after switching to C does not kill C.
      releaseSecond();
      const releaseC = store.retain(sessionId, thirdSurfaceId);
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
      socket.receive({
        type: "browser.dialog.changed",
        surfaceId: "srf_00000000-0000-4000-8000-000000000004",
        subscriptionRevision: 3,
        dialog: null,
      });
      expect(store.status(sessionId, thirdSurfaceId).error).not.toBeNull();
      expect(socket.closes).toMatchObject([{ code: 4002 }]);
      releaseC();

      // Unclaimed released socket closes on the next microtask, and peer 4002 triggers onTerminal.
      const releaseFourth = store.retain(sessionId, "srf_00000000-0000-4000-8000-000000000004");
      sockets[1]!.open();
      sockets[1]!.admit();
      sockets[1]!.close(4002, "Stale target");
      expect(terminal).toEqual([
        { sessionId, surfaceId: "srf_00000000-0000-4000-8000-000000000004", code: 4002 },
      ]);
      releaseFourth();

      const releaseFifth = store.retain(sessionId, "srf_00000000-0000-4000-8000-000000000005");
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

  it("holds admission until browser.surface confirms the current subscription revision", () => {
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
      undefined,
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
    try {
      const releaseA = store.retain(sessionId, surfaceId);
      const socket = sockets[0]!;
      socket.open();
      socket.admit();
      // Before rev 1 browser.surface confirms A, A is not admitted.
      expect(store.status(sessionId, surfaceId).admitted).toBeUndefined();
      socket.receive({
        type: "browser.surface",
        surfaceId,
        subscriptionRevision: 1,
        surface: makeSurface(surfaceId, "A"),
      });
      expect(store.status(sessionId, surfaceId)).toMatchObject({ admitted: true, status: "live" });

      // Retarget A -> rejectedSurfaceId: Host rejects with surface: null; the socket stays.
      releaseA();
      const releaseRejected = store.retain(sessionId, rejectedSurfaceId);
      socket.receive({
        type: "browser.surface",
        surfaceId: rejectedSurfaceId,
        subscriptionRevision: 2,
        surface: null,
      });
      expect(store.status(sessionId, rejectedSurfaceId).admitted).toBeUndefined();
      expect(socket.closes).toEqual([]);

      // Retarget to B: it stays connecting until browser.surface (rev 3) arrives.
      releaseRejected();
      const releaseB = store.retain(sessionId, secondSurfaceId);
      expect(store.status(sessionId, secondSurfaceId)).toMatchObject({ status: "connecting" });
      const fit = {
        type: "viewport.set" as const,
        surfaceId: BrowserSurfaceIdSchema.parse(secondSurfaceId),
        width: 900,
        height: 600,
      };
      const sent = socket.sent.length;
      store.send(sessionId, secondSurfaceId, fit);
      store.send(sessionId, secondSurfaceId, { ...fit, width: 910 });
      expect(socket.sent).toHaveLength(sent);
      socket.receive({
        type: "browser.surface",
        surfaceId,
        subscriptionRevision: 1,
        surface: makeSurface(surfaceId, "A"),
      });
      expect(socket.sent).toHaveLength(sent);
      socket.receive({
        type: "browser.surface",
        surfaceId: secondSurfaceId,
        subscriptionRevision: 3,
        surface: makeSurface(secondSurfaceId, "B"),
      });
      expect(store.status(sessionId, secondSurfaceId)).toMatchObject({
        admitted: true,
        status: "live",
      });

      expect(socket.sent.slice(sent).map((data) => JSON.parse(data))).toEqual([
        { ...fit, width: 910 },
      ]);

      // Same-tab resubscription (upgrading to selected) bumps revision to 4:
      // unversioned browser.surface does NOT confirm, and send() is blocked until rev 4 arrives.
      const releaseExtra = store.retain(sessionId, secondSurfaceId, { selected: true });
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
      socket.receive({
        type: "browser.surface",
        surfaceId: secondSurfaceId,
        subscriptionRevision: 4,
        surface: makeSurface(secondSurfaceId, "B"),
      });
      expect(store.status(sessionId, secondSurfaceId)).toMatchObject({
        admitted: true,
        status: "live",
        error: null,
      });
      expect(
        socket.sent
          .map((raw) => JSON.parse(raw) as Record<string, unknown>)
          .filter((message) => message.type === "stream.subscribe")
          .at(-1),
      ).toEqual({
        type: "stream.subscribe",
        surfaceId: secondSurfaceId,
        subscriptionRevision: 4,
        selected: true,
      });
      releaseExtra();
      releaseB();
    } finally {
      store.dispose();
    }
  });

  it("backs off across snapshots when the Home repeatedly fails to subscribe", () => {
    vi.useFakeTimers();
    const sockets: TargetSocket[] = [];
    const store = new BrowserWatchStore(
      () => {
        const socket = new TargetSocket();
        sockets.push(socket);
        return socket;
      },
      "control",
      undefined,
      (attempt) => 100 * 2 ** attempt,
      undefined,
      undefined,
      () => true,
    );
    try {
      store.retain(sessionId, surfaceId);
      for (const delay of [100, 200, 400]) {
        const count = sockets.length;
        const socket = sockets.at(-1)!;
        socket.open();
        socket.admit();
        socket.drop(1013);
        vi.advanceTimersByTime(delay - 1);
        expect(sockets).toHaveLength(count);
        vi.advanceTimersByTime(1);
        expect(sockets).toHaveLength(count + 1);
      }
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });

  it("asks again for a tab the Host did not have yet, as long as it is shown", () => {
    vi.useFakeTimers();
    const socket = new TargetSocket();
    const store = new BrowserWatchStore(
      () => socket,
      "control",
      undefined,
      () => 100,
      undefined,
      undefined,
      () => true,
    );
    const answer = (subscriptionRevision: number, known: boolean) =>
      socket.receive({
        type: "browser.surface",
        surfaceId,
        subscriptionRevision,
        surface: known
          ? {
              id: surfaceId,
              title: "Example",
              url: "https://example.com/",
              favicon: null,
              state: "live",
              documentId: "document",
              geometryRevision: 1,
              loading: false,
              navigationFailed: false,
              canGoBack: false,
              canGoForward: false,
              sizedByAgent: false,
            }
          : null,
      });
    const asked = () =>
      socket.sent.filter((data) => JSON.parse(data).type === "stream.subscribe").length;
    try {
      const release = store.retain(sessionId, surfaceId);
      socket.open();
      socket.admit();
      answer(1, false);
      expect(store.status(sessionId, surfaceId).status).toBe("connecting");
      vi.advanceTimersByTime(100);
      expect(asked()).toBe(2);
      answer(2, false);
      vi.advanceTimersByTime(100);
      answer(3, true);
      expect(store.status(sessionId, surfaceId)).toMatchObject({ admitted: true, status: "live" });
      vi.advanceTimersByTime(1_000);
      expect(asked()).toBe(3);
      // The tab goes from the Host again, and the person leaves it: nobody asks for it any more.
      answer(3, false);
      release();
      vi.advanceTimersByTime(1_000);
      expect(asked()).toBe(3);
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });

  it("is admitted at its snapshot and never waits for a picture: pictures come over the media link", () => {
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
      socket.admit();
      expect(store.status(sessionId, surfaceId)).toMatchObject({ admitted: true, status: "live" });
      expect(JSON.parse(socket.sent[0]!)).toEqual({ type: "stream.subscribe", surfaceId });
      // A Host that sends a picture here speaks another wire: the view is told to update.
      socket.binary();
      expect(socket.closes).toMatchObject([{ code: 4002 }]);
      expect(store.get(sessionId, surfaceId)).toMatchObject({
        status: "unavailable",
        error: { code: "open-failed" },
      });
    } finally {
      release();
      store.dispose();
    }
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
    );
    const release = store.retain(sessionId, "page-a");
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

describe("messages a target cannot read", () => {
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
  ])("reconnects after %s, taking no input meanwhile", (_name, lose) => {
    const f = target();
    const socket = f.sockets[0]!;
    socket.open();
    socket.admit();
    expect(state(f)).toMatchObject({ admitted: true, status: "live" });
    lose(socket);
    expect(socket.closes).toMatchObject([{ code: 4002 }]);
    expect(state(f)).toMatchObject({ error: null, status: "connecting" });
    expect(state(f).admitted).toBeUndefined();
    vi.advanceTimersByTime(9);
    expect(f.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(f.sockets).toHaveLength(2);
    expect(state(f).status).toBe("connecting");
    f.release();
  });

  it.each([
    [
      "a surface",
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
    read(socket);
    vi.advanceTimersByTime(healthySocketMs);
    read(socket);
    socket.garbled();
    expect(f.delays.at(-1)).toEqual([0, 1]);
    f.release();
  });

  it("grows the delay when the Host's dialog reply precedes the same unreadable message on every connect", () => {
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
      socket.subscribed();
      socket.garbled();
      expect(f.delays.at(-1)).toEqual([0, failures]);
      vi.advanceTimersByTime(delay);
    }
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
      "a dialog of another target",
      (socket: TargetSocket) => {
        socket.admit();
        socket.subscribed();
        socket.receive({
          type: "browser.dialog.changed",
          surfaceId: "srf_00000000-0000-4000-8000-000000000002",
          dialog: null,
        });
      },
    ],
    [
      "a picture on the control socket",
      (socket: TargetSocket) => {
        socket.admit();
        socket.binary();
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

describe("retained browser targets", () => {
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

  it.each(["hidden", "network", "transport", "login-ended", "try-again"] as const)(
    "reconnects through %s, connecting meanwhile and never unavailable",
    (reason) => {
      store.retain(sessionId, surfaceId);
      sockets[0]!.open();
      sockets[0]!.admit();
      expect(store.get(sessionId, surfaceId)).toMatchObject({ status: "live", error: null });
      const statuses: string[] = [];
      const stop = store.subscribe(sessionId, surfaceId, () => {
        statuses.push(store.get(sessionId, surfaceId).status);
      });
      if (reason === "hidden") store.suspend(true);
      else if (reason === "network") store.reconnect();
      else sockets[0]!.drop({ transport: 1006, "login-ended": 1008, "try-again": 1013 }[reason]);
      expect(store.get(sessionId, surfaceId).status).toBe("connecting");
      if (reason !== "hidden" && reason !== "network") vi.advanceTimersByTime(100);
      if (reason === "hidden") store.suspend(false);
      expect(sockets).toHaveLength(2);
      sockets[1]!.open();
      sockets[1]!.admit();
      stop();
      expect(statuses).not.toContain("unavailable");
      expect(store.get(sessionId, surfaceId).status).toBe("live");
    },
  );

  it.each([4003, 4002, "clear"] as const)("ends the target on terminal %s", (reason) => {
    store.retain(sessionId, surfaceId);
    sockets[0]!.open();
    sockets[0]!.admit();
    if (reason === "clear") store.clear();
    else sockets[0]!.drop(reason);
    expect(store.get(sessionId, surfaceId)).toMatchObject({ status: "unavailable" });
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(1);
  });
});

it("keeps a retained target through eligibility gaps, releases its transport, and ends on access loss", () => {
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
    store.reconcile(() => false);
    expect(first.readyState).toBe(3);
    expect(store.get(sessionId, surfaceId)).toMatchObject({ status: "connecting" });
    store.reconcile(() => true);
    expect(sockets).toHaveLength(2);
    const restored = sockets[1]!;
    restored.open();
    restored.admit();
    expect(store.get(sessionId, surfaceId)).toMatchObject({ status: "live" });
    restored.drop(4003);
    expect(store.get(sessionId, surfaceId)).toMatchObject({
      status: "unavailable",
      error: { code: "access-lost" },
    });
  } finally {
    release();
    store.dispose();
  }
});

it.each([false, true])(
  "revokes what a view showed of a catalog-revoked target before its socket closes (released %s)",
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
      const before = store.invalidationKey(sessionId, surfaceId);
      if (released) release();
      else store.reconcile(() => false);
      changed.mockClear();
      store.reconcile(
        () => false,
        () => false,
      );
      expect(store.get(sessionId, surfaceId).status).toBe("unavailable");
      expect(store.invalidationKey(sessionId, surfaceId)).not.toBe(before);
      expect(changed).toHaveBeenCalled();
    } finally {
      release();
      unsubscribe();
      store.dispose();
    }
  },
);

it("sends every key of a burst in order, holds nothing back after a refusal, and says the refusal", async () => {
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
  try {
    socket.open();
    socket.admit();
    editing.negotiate(sessionId, 2, surfaceId, true);
    socket.subscribed();
    const target = editing.target(sessionId, surfaceId);
    const typed = "abcdefghijklmnopqrstuvwxyz0123456789".repeat(6).slice(0, 200);
    const codeOf = (ch: string) =>
      ch >= "0" && ch <= "9" ? `Digit${ch}` : `Key${ch.toUpperCase()}`;
    await target.send({
      kind: "key",
      keystroke: { action: "down", key: "Shift", code: "ShiftLeft", modifiers: ["shift"] },
    });
    for (const [index, ch] of [...typed].entries()) {
      await target.send({
        kind: "key",
        keystroke: { action: "down", key: ch, code: codeOf(ch), modifiers: ["shift"], text: ch },
      });
      // A page that took nothing refuses one: it is said, and typing goes on.
      if (index === 50)
        socket.receive({
          type: "browser.error",
          error: {
            code: "conflict",
            reason: "browser-input-overload",
            message: "Browser input was not applied. Try the action again.",
            retryable: false,
          },
        });
      await target.send({
        kind: "key",
        keystroke: { action: "up", key: ch, code: codeOf(ch), modifiers: ["shift"] },
      });
    }
    await target.send({
      kind: "key",
      keystroke: { action: "up", key: "Shift", code: "ShiftLeft", modifiers: [] },
    });
    const keys = socket.sent
      .map((raw) => JSON.parse(raw) as { type: string; action?: string; text?: string })
      .filter((frame) => frame.type === "input.key");
    // Every press and release left, in order: nothing was dropped or paused by the viewer.
    expect(keys).toHaveLength(2 + typed.length * 2);
    expect(
      keys
        .filter((frame) => frame.action === "down" && frame.text)
        .map((frame) => frame.text)
        .join(""),
    ).toBe(typed);
    expect(keys.at(-1)).toMatchObject({ action: "up", code: "ShiftLeft" });
    expect(presentClientIssue(watch.get(sessionId, surfaceId).inputError!).title).toBe(
      "Not sent. The page isn't responding.",
    );
    expect(socket.closes).toEqual([]);
  } finally {
    release();
    editing.dispose();
    watch.dispose();
    vi.useRealTimers();
  }
});

it("holds Home only for a visible live view", () => {
  const store = new BrowserWatchStore(
    () => new TargetSocket(),
    "control",
    undefined,
    () => 0,
  );
  const release = store.retain(sessionId, surfaceId);
  try {
    expect(store.watching()).toBe(true);
    store.presence("keep");
    expect(store.watching()).toBe(false);
  } finally {
    release();
  }
  store.presence("open");
  expect(store.watching()).toBe(false);
  const views = new ComputerViewRetainers(vi.fn(), () => true);
  const view = views.retain("screen", 1);
  try {
    expect(views.watching()).toBe(true);
    view.setVisible(false);
    expect(views.watching()).toBe(false);
  } finally {
    view.release();
  }
});
