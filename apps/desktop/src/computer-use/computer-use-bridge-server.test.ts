import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createUnixServer, type Socket } from "node:net";
import { createId } from "@opensteer/core";
import type { DesktopIphoneRunnerPort } from "../iphone/iphone-service.js";
import { fixture as iphoneFixture, ownerA, ownerB } from "../iphone/test-support.js";
import {
  ComputerUseSessionParamsSchema,
  MacOwnerSourceSchema,
  DisplayStreamIdSchema,
  displayMaxEnvelopeBytes,
  encodeDisplayMediaFrame,
} from "@opensteer/protocol";
import type {
  ComputerUseHelperEvent,
  MacSessionState,
  ComputerUseHelperMethod,
  ComputerUseSessionId,
} from "@opensteer/protocol";
import {
  allClosed,
  connectionRefused,
  holdHttpConnections,
  holdRefusedConnection,
  holdUpgradedConnection,
  observeClose,
  settleWithin,
  webSocketUpgradeRequest,
  writeTransportCloseReport,
} from "@opensteer/shared/test-support/httpServer";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  ComputerUseBridgeServer,
  type ComputerUseBridgeServerOptions,
  ComputerUseSessionCleanupCoordinator,
  ComputerUseSessionOwnership,
  type AppleDataBridgePort,
  type ComputerUseBridgeHelperPort,
  type PasswordsAuthorityPort,
} from "./computer-use-bridge-server.js";
import {
  ComputerUseHelperDeadlineFailure,
  ComputerUseHelperFailure,
  type ComputerUseHelperRequestOptions,
} from "./helper-client.js";

const sessionA = "cus_3f1a2b4c-5d6e-4f80-9a1b-2c3d4e5f6071" as ComputerUseSessionId;
const sessionB = "cus_4a2b3c5d-6e7f-4801-8b2c-3d4e5f607182" as ComputerUseSessionId;
const notes = {
  access: "read" as const,
  identity: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
};
const lockedRunId = createId("run");
const lockedUseConsole = { loginId: 502, userId: 501 } as const;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function sessionSource(initial: MacSessionState) {
  let state = initial;
  const listeners = new Set<(state: MacSessionState) => void>();
  return {
    getSnapshot: () => state,
    subscribe: (listener: (state: MacSessionState) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listeners,
    set: (next: MacSessionState) => {
      state = next;
      for (const listener of listeners) listener(state);
    },
  };
}

it("prunes the prior generation's secure-cleanup marker on repeat claim", () => {
  const ownership = new ComputerUseSessionOwnership();
  const owner = {};
  const first = ownership.claim(sessionA, owner, lockedUseConsole);
  expect(ownership.requiresSecureRelock(sessionA, first)).toBe(true);

  const second = ownership.claim(sessionA, owner);
  expect(ownership.requiresSecureRelock(sessionA, first)).toBe(false);
  expect(ownership.requiresSecureRelock(sessionA, second)).toBe(false);
});

it("binds secure cleanup to its exact console until that epoch settles", () => {
  const ownership = new ComputerUseSessionOwnership();
  const owner = {};
  const generation = ownership.claim(sessionA, owner, lockedUseConsole);
  expect(ownership.lockedUseConsole(sessionA, generation)).toEqual(lockedUseConsole);
  expect(ownership.hasSecureCleanup()).toBe(false);

  expect(ownership.beginCleanup(sessionA, generation)).toBe(true);
  expect(ownership.hasSecureCleanup()).toBe(true);
  ownership.confirmCleanup(sessionA, generation);
  expect(ownership.hasSecureCleanup()).toBe(false);
  expect(ownership.lockedUseConsole(sessionA, generation)).toBeUndefined();
});

describe("Mac session transitions", () => {
  it.each([true, false])(
    "keeps permissions and data live while locked, reporting negotiated events only (%s)",
    async (reportSession) => {
      const macSession = sessionSource("locked");
      const h = await bridgeHarness({ macSession, reportSession });
      const socket = await h.connect(h.token);
      await socket.call(1, "permissions.get", {});
      expect(socket.events).toEqual(
        reportSession ? [{ kind: "event", event: "mac.session", state: "locked" }] : [],
      );
      const open = { sessionId: sessionA, threadTitle: null };
      expect(await socket.call(2, "session.open", open)).toMatchObject({
        error: { code: "unsupported", message: expect.stringContaining("locked") },
      });
      expect(h.calls).toEqual([]);
      expect(await socket.call(3, "data.status", {})).toMatchObject({
        result: { grants: { contacts: "granted" } },
      });
      expect(await socket.call(4, "session.close", { sessionId: sessionA })).toMatchObject({
        result: {},
      });
      macSession.set("interactive");
      h.reply("session.open", openAnswer);
      expect(await socket.call(5, "session.open", open)).toMatchObject({
        result: { sessionId: sessionA },
      });
      expect(socket.events).toHaveLength(reportSession ? 2 : 0);
      expect(h.readinessProbes()).toBe(2);
      socket.close();
      await vi.waitFor(() => expect(macSession.listeners.size).toBe(0));
    },
  );

  it("reports locked instead of locked-available whenever native Locked Use becomes unavailable", async () => {
    const macSession = sessionSource("locked");
    let available = true;
    const listeners = new Set<() => void>();
    const h = await bridgeHarness({
      macSession,
      reportSession: true,
      lockedUsePort: {
        available: () => available,
        console: () => lockedUseConsole,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    const socket = await h.connect(h.token);
    await socket.call(1, "permissions.get", {});
    expect(socket.events).toEqual([
      { kind: "event", event: "mac.session", state: "locked-available" },
    ]);
    available = false;
    for (const listener of listeners) listener();
    await vi.waitFor(() =>
      expect(socket.events).toEqual([
        { kind: "event", event: "mac.session", state: "locked-available" },
        { kind: "event", event: "mac.session", state: "locked" },
      ]),
    );
    available = true;
    for (const listener of listeners) listener();
    await vi.waitFor(() =>
      expect(socket.events).toEqual([
        { kind: "event", event: "mac.session", state: "locked-available" },
        { kind: "event", event: "mac.session", state: "locked" },
        { kind: "event", event: "mac.session", state: "locked-available" },
      ]),
    );
    socket.close();
  });

  it("invalidates observations and all affected slots even on immediate unlock", async () => {
    const macSession = sessionSource("interactive");
    const h = await bridgeHarness({ macSession, reportSession: true });
    h.reply("session.open", openAnswer);
    const first = await h.connect(h.token);
    const slot = await h.startBridge();
    const second = await slot.connect(slot.token);
    await first.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    await second.call(1, "session.open", { sessionId: sessionB, threadTitle: null });
    const release = h.hold("session.observe");
    const observed = first.call(2, "session.observe", {
      sessionId: sessionA,
      app: notes,
      includeScreenshot: true,
      window: "window-1",
    });
    await vi.waitFor(() => expect(h.options("session.observe")).toBeDefined());
    const admitted = h.options("session.observe")!.admitted!;
    macSession.set("locked");
    macSession.set("interactive");
    expect(admitted).toThrow(/session changed/);
    release();
    expect(await observed).toMatchObject({ error: { code: "unsupported" } });
    expect(h.calls.filter(([method]) => method === "session.close")).toEqual([
      ["session.close", { sessionId: sessionA }],
      ["session.close", { sessionId: sessionB }],
    ]);
    await vi.waitFor(() =>
      expect(second.events).toContainEqual(expect.objectContaining({ event: "session.stopped" })),
    );
    expect(h.closedSockets()).toBe(0);
    expect(h.calls.filter(([method]) => method === "session.observe")).toHaveLength(1);
  });

  it("fences old actions during a slow native close and waits for cleanup on disconnect", async () => {
    const macSession = sessionSource("interactive");
    const h = await bridgeHarness({ macSession });
    h.reply("session.open", openAnswer);
    const socket = await h.connect(h.token);
    await socket.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    const release = h.hold("session.close");
    macSession.set("locked");
    macSession.set("interactive");
    expect(
      await socket.call(2, "session.act", {
        actions: [{ text: "Hello", type: "type" }],
        app: { ...notes, access: "read-write" },
        snapshot: "obs-1",
        window: "window-1",
        sessionId: sessionA,
      }),
    ).toMatchObject({ error: { code: "no-session" } });
    expect(h.options("session.act")).toBeUndefined();
    socket.close();
    await vi.waitFor(() => expect(macSession.listeners.size).toBe(0));
    const done = vi.fn();
    const drained = h.server.workerDisconnected().withinGrace.then(done);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();
    release();
    await drained;
    expect(done).toHaveBeenCalledWith(true);
  });

  it("holds replacement until interrupted-session cleanup is confirmed", async () => {
    const macSession = sessionSource("interactive");
    const h = await bridgeHarness({ macSession });
    h.reply("session.open", openAnswer);
    const socket = await h.connect(h.token);
    await socket.call(1, "session.open", {
      sessionId: sessionA,
      threadTitle: "Earlier",
    });
    const releaseClose = h.hold("session.close");

    macSession.set("locked");
    await vi.waitFor(() =>
      expect(h.calls).toContainEqual(["session.close", { sessionId: sessionA }]),
    );
    macSession.set("interactive");
    await expect(
      socket.call(2, "session.open", {
        sessionId: sessionA,
        threadTitle: "Replacement",
      }),
    ).resolves.toMatchObject({ error: { code: "no-session" } });

    releaseClose();
    await vi.waitFor(() =>
      expect(socket.events).toContainEqual({
        event: "session.stopped",
        kind: "event",
        params: { reason: "app-quit", sessionId: sessionA },
      }),
    );
    await expect(
      socket.call(3, "session.open", {
        sessionId: sessionA,
        threadTitle: "Replacement",
      }),
    ).resolves.toMatchObject({ result: { sessionId: sessionA } });
    expect(socket.events).toHaveLength(1);
    expect(h.agentSessions()).toEqual([
      { app: null, sessionId: sessionA, threadTitle: "Replacement" },
    ]);
  });

  it("drops an old native stop event while its replacement open is pending", async () => {
    const h = await bridgeHarness();
    h.reply("session.open", openAnswer);
    const socket = await h.connect(h.token);
    await socket.call(1, "session.open", {
      sessionId: sessionA,
      threadTitle: "Earlier",
    });
    const releaseOpen = h.hold("session.open");
    const replacement = socket.call(2, "session.open", {
      sessionId: sessionA,
      threadTitle: "Replacement",
    });
    await vi.waitFor(() =>
      expect(h.calls.filter(([method]) => method === "session.open")).toHaveLength(2),
    );

    h.emit({
      event: "session.stopped",
      params: { cleanupPending: true, lockedUseConsole, reason: "app-quit", sessionId: sessionA },
    });
    releaseOpen();
    await expect(replacement).resolves.toMatchObject({
      id: 2,
      result: { sessionId: sessionA },
    });

    expect(socket.events).not.toContainEqual(expect.objectContaining({ event: "session.stopped" }));
    expect(h.agentSessions()).toEqual([
      { app: null, sessionId: sessionA, threadTitle: "Replacement" },
    ]);
  });

  it("retires the old claim when a stop precedes a failed replacement open", async () => {
    const h = await bridgeHarness();
    h.reply("session.open", openAnswer);
    const socket = await h.connect(h.token);
    await socket.call(1, "session.open", {
      sessionId: sessionA,
      threadTitle: "Earlier",
    });
    const releaseOpen = h.hold("session.open");
    const replacement = socket.call(2, "session.open", {
      sessionId: sessionA,
      threadTitle: "Replacement",
    });
    await vi.waitFor(() =>
      expect(h.calls.filter(([method]) => method === "session.open")).toHaveLength(2),
    );

    h.emit({
      event: "session.stopped",
      params: { cleanupPending: true, lockedUseConsole, reason: "app-quit", sessionId: sessionA },
    });
    h.fail("session.open", new ComputerUseHelperFailure("no-session", "The app quit."));
    releaseOpen();

    await expect(replacement).resolves.toMatchObject({
      error: { code: "no-session" },
      id: 2,
    });
    await vi.waitFor(() =>
      expect(socket.events).toContainEqual({
        event: "session.stopped",
        kind: "event",
        params: { cleanupPending: true, lockedUseConsole, reason: "app-quit", sessionId: sessionA },
      }),
    );
    expect(h.calls).toContainEqual([
      "session.close",
      { cleanupVersion: 1, requireSecureRelock: true, lockedUseConsole, sessionId: sessionA },
    ]);
    expect(h.agentSessions()).toEqual([]);
  });

  it("closes a late open after switching users without resurrecting the session", async () => {
    const macSession = sessionSource("interactive");
    const h = await bridgeHarness({ macSession });
    h.reply("session.open", openAnswer);
    const socket = await h.connect(h.token);
    const release = h.hold("session.open");
    const opened = socket.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    macSession.set("inactive");
    macSession.set("interactive");
    await vi.waitFor(() =>
      expect(h.calls).toContainEqual(["session.close", { sessionId: sessionA }]),
    );
    release();
    expect(await opened).toMatchObject({ error: { code: "unsupported" } });
    expect(h.calls.at(-1)).toEqual(["session.close", { sessionId: sessionA }]);
  });

  it("returns an in-flight act receipt before retiring its session and never replays it", async () => {
    const macSession = sessionSource("interactive");
    const h = await bridgeHarness({ macSession });
    h.reply("session.open", openAnswer);
    const socket = await h.connect(h.token);
    await socket.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    const release = h.hold("session.act");
    const receipt = {
      performed: ["Typed text"],
      error: { code: "no-session", message: "Session closed." },
    };
    h.reply("session.act", () => receipt);
    const act = socket.call(2, "session.act", {
      actions: [{ text: "Hello", type: "type" }],
      app: { ...notes, access: "read-write" },
      snapshot: "obs-1",
      window: "window-1",
      sessionId: sessionA,
    });
    await vi.waitFor(() => expect(h.options("session.act")).toBeDefined());
    macSession.set("locked");
    await socket.call(3, "permissions.get", {});
    expect(socket.events).toEqual([]);
    release();
    expect(await act).toMatchObject({ result: receipt });
    await vi.waitFor(() => expect(socket.events).toHaveLength(1));
    expect(h.calls.filter(([method]) => method === "session.act")).toHaveLength(1);
  });

  it("returns an old epoch's completed act receipt without touching its replacement", async () => {
    const macSession = sessionSource("interactive");
    const h = await bridgeHarness({ macSession });
    h.reply("session.open", openAnswer);
    const otherSlot = await h.startBridge();
    const first = await h.connect(h.token);
    const second = await otherSlot.connect(otherSlot.token);
    await first.call(1, "session.open", {
      sessionId: sessionA,
      threadTitle: "Earlier",
    });
    const releaseAct = h.hold("session.act");
    const receipt = { error: null, performed: ["Typed text"] };
    h.reply("session.act", () => receipt);
    const act = first.call(2, "session.act", {
      actions: [{ text: "Hello", type: "type" }],
      app: { ...notes, access: "read-write" },
      snapshot: "obs-1",
      window: "window-1",
      sessionId: sessionA,
    });
    await vi.waitFor(() => expect(h.options("session.act")).toBeDefined());

    macSession.set("locked");
    await vi.waitFor(() =>
      expect(h.calls).toContainEqual(["session.close", { sessionId: sessionA }]),
    );
    macSession.set("interactive");
    await expect(
      second.call(3, "session.open", {
        sessionId: sessionA,
        threadTitle: "Replacement",
      }),
    ).resolves.toMatchObject({ result: { sessionId: sessionA } });

    releaseAct();
    await expect(act).resolves.toMatchObject({ result: receipt });
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(first.events).toEqual([]);
    expect(h.agentSessions()).toEqual([
      { app: null, sessionId: sessionA, threadTitle: "Replacement" },
    ]);
  });
});

describe("ComputerUseBridgeServer", () => {
  it("forwards the exact expected task window through the bridge", async () => {
    const h = await bridgeHarness();
    const socket = await h.connect(h.token);
    const expectedWindowId = "win_00000000-0000-4000-8000-000000000042";
    const source = { kind: "task-session", sessionId: sessionA, appKey: "com.apple.notes" };
    const result = {
      target: { kind: "mac-window", bindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      windowId: expectedWindowId,
    };
    h.reply("session.open", () => ({ sessionId: sessionA }));
    h.reply("display.resolve", () => result);
    await socket.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    expect(await socket.call(2, "display.resolve", { source, expectedWindowId })).toMatchObject({
      result,
    });
    expect(h.calls.at(-1)).toMatchObject(["display.resolve", { source, expectedWindowId }]);
  });

  it.each([
    [undefined, 1],
    [1, undefined],
    [1, 2],
    [1, 1],
  ] as const)("negotiates helper %s and Runner %s video profiles", async (videoProfile, offer) => {
    const h = await bridgeHarness({ videoProfile });
    const socket = await h.connect(h.token, undefined, offer);
    const call = async (...args: Parameters<typeof socket.call>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          socket.call(...args),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Bridge never answered ${args[1]}`)), 2_500);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const negotiated = videoProfile === 1 && offer === 1;
    expect(await call(1, "permissions.get", {}, 2_000)).toMatchObject({
      result: {
        permissions: { accessibility: "denied", screenRecording: "denied" },
        ...(negotiated ? { videoProfile: 1 } : {}),
      },
    });
    const readiness = await call(2, "permissions.get", {}, 2_000);
    if (!negotiated) expect(readiness).not.toHaveProperty("result.videoProfile");
    const streamId = "dsp_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await call(
      3,
      "display.start",
      {
        streamId,
        target: { kind: "mac-window", bindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
        sources: [],
        maxLongSide: 1280,
        maxFps: 60,
        maxBitrate: null,
      },
      2_000,
    );
    expect(h.calls.at(-1)?.[1]).toMatchObject({ maxFps: negotiated ? 60 : 30 });
    if (negotiated) expect(h.calls.at(-1)?.[1]).toHaveProperty("maxBitrate", null);
    else expect(h.calls.at(-1)?.[1]).not.toHaveProperty("maxBitrate");
    for (const maxBitrate of [900_000, null]) {
      await call(4, "display.demand", { streamId, revision: 1, sources: [], maxBitrate }, 2_000);
      if (negotiated) expect(h.calls.at(-1)?.[1]).toHaveProperty("maxBitrate", maxBitrate);
      else expect(h.calls.at(-1)?.[1]).not.toHaveProperty("maxBitrate");
    }
  });
  it.each(["display.input-reset", "display.input"] as const)(
    "refuses %s before the helper when the connection did not opt in",
    async (method) => {
      const h = await bridgeHarness({ ownerInputVersion: 2 });
      const socket = await h.connect(h.token);
      const response = await socket.call(1, method, {
        streamId: "dsp_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        source: {
          kind: "owner-view",
          viewId: "cvw_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          generation: 1,
        },
        ...(method === "display.input-reset"
          ? {}
          : {
              sequence: 0,
              geometry: 1,
              events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
            }),
      });
      expect(response).toMatchObject({ error: { code: "unsupported" } });
      expect(h.calls).toEqual([]);
    },
  );

  it.each([undefined, 2] as const)(
    "forwards owner input events only to opted-in video owners (%s)",
    async (offer) => {
      const h = await bridgeHarness({ ownerInputVersion: 2 });
      const socket = await h.connect(h.token, offer);
      const source = MacOwnerSourceSchema.parse({
        kind: "owner-view",
        viewId: "cvw_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        generation: 1,
      });
      const streamId = DisplayStreamIdSchema.parse("dsp_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
      h.reply("view.open", () => ({
        viewId: source.viewId,
        generation: 1,
        state: "ready",
        captureTargetId: source.viewId,
      }));
      h.reply("display.start", () => ({ attachmentToken: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }));
      await socket.call(1, "view.open", {
        viewId: source.viewId,
        generation: 1,
        leaseDurationMs: 30_000,
        target: {
          kind: "app",
          app: notes.identity,
          windowId: "win_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      });
      await socket.call(2, "display.start", {
        streamId,
        target: { kind: "mac-window", bindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
        sources: [source],
        maxLongSide: 1280,
        maxFps: 30,
      });
      const event = {
        event: "display.owner-input" as const,
        params: {
          streamId,
          source,

          message: {
            type: "display.input.result" as const,
            sequence: 0,
            outcome: "refused" as const,
            reason: "unsupported" as const,
          },
        },
      };
      h.emit(event);
      await socket.call(3, "permissions.get", {});
      expect(socket.events).toEqual(offer === 2 ? [{ ...event, kind: "event" }] : []);
    },
  );

  it("passes through the remaining owner input budget and reports an overdue helper answer as unknown", async () => {
    const h = await bridgeHarness({ ownerInputVersion: 2 });
    const socket = await h.connect(h.token, 2);
    const source = MacOwnerSourceSchema.parse({
      kind: "owner-view",
      viewId: "cvw_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      generation: 1,
    });
    const streamId = DisplayStreamIdSchema.parse("dsp_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    h.reply("view.open", () => ({
      viewId: source.viewId,
      generation: 1,
      state: "ready",
      captureTargetId: source.viewId,
    }));
    h.reply("display.start", () => ({ attachmentToken: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }));
    await socket.call(1, "view.open", {
      viewId: source.viewId,
      generation: 1,
      leaseDurationMs: 30_000,
      target: {
        kind: "app",
        app: notes.identity,
        windowId: "win_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      },
    });
    await socket.call(2, "display.start", {
      streamId,
      target: { kind: "mac-window", bindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      sources: [source],
      maxLongSide: 1280,
      maxFps: 30,
    });
    h.reply("display.input", () => ({ sequence: 0, outcome: "dispatched" }));
    const release = h.hold("display.input");
    const receivedAt = 20;
    const clock = vi.spyOn(performance, "now").mockReturnValue(receivedAt);
    const result = socket.call(
      3,
      "display.input",
      {
        streamId,
        source,
        sequence: 0,
        geometry: 1,
        events: [{ kind: "key", action: "down", key: "a", code: "KeyA", modifiers: [], text: "a" }],
      },
      5_000,
    );
    try {
      await expect
        .poll(() => h.options("display.input")?.ownerInputDeadline)
        .toBe(receivedAt + 5_000);
      h.clock.at -= 9_000;
      clock.mockReturnValue(receivedAt + 5_001);
      release();
      await expect(result).resolves.toMatchObject({ error: { code: "outcome-unknown" } });
    } finally {
      clock.mockRestore();
    }
  });

  it("does not let a late old stream start tear down a reconnect's reused ID", async () => {
    const h = await bridgeHarness();
    h.reply("view.open", (raw) => {
      const p = raw as { viewId: string; generation: number };
      return {
        viewId: p.viewId,
        generation: p.generation,
        state: "ready",
        captureTargetId: p.viewId,
      };
    });
    h.reply("display.start", () => ({ attachmentToken: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }));
    const streamId = "dsp_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const view = (suffix: string) =>
      `cvw_${suffix.repeat(8)}-${suffix.repeat(4)}-4${suffix.repeat(3)}-8${suffix.repeat(3)}-${suffix.repeat(12)}`;
    const open = async (socket: Awaited<ReturnType<typeof h.connect>>, viewId: string) => {
      await socket.call(1, "view.open", {
        viewId,
        generation: 1,
        leaseDurationMs: 30_000,
        target: {
          kind: "app",
          app: notes.identity,
          windowId: "win_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      });
    };
    const start = (viewId: string) => ({
      streamId,
      target: { kind: "mac-window", bindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      sources: [{ kind: "owner-view", viewId, generation: 1 }],
      maxLongSide: 1280,
      maxFps: 30,
    });
    const a = await h.connect(h.token);
    await open(a, view("a"));
    const release = h.hold("display.start");
    void a.call(2, "display.start", start(view("a")));
    await vi.waitFor(() => expect(h.calls.filter(([m]) => m === "display.start")).toHaveLength(1));
    a.close();
    await vi.waitFor(() => expect(h.closedSockets()).toBe(1));
    const b = await h.connect(h.token);
    await open(b, view("b"));
    const next = b.call(2, "display.start", start(view("b")));
    await vi.waitFor(() => expect(h.calls.filter(([m]) => m === "display.start")).toHaveLength(2));
    const stops = h.calls.filter(([m]) => m === "display.stop").length;
    release();
    expect(await next).toMatchObject({
      result: { attachmentToken: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });
    expect(h.calls.filter(([m]) => m === "display.stop")).toHaveLength(stops);
  });

  it("fences duplicate native stream IDs across slots before they can receive another source's clipboard", async () => {
    const h = await bridgeHarness();
    const a = await h.connect(h.token);
    const second = await h.startBridge();
    const b = await second.connect(second.token);
    const firstView = "cvw_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const otherView = "cvw_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const streamId = "dsp_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    h.reply("view.open", (raw) => {
      const params = raw as { viewId: string; generation: number };
      return {
        viewId: params.viewId,
        generation: params.generation,
        state: "ready",
        captureTargetId: params.viewId,
      };
    });
    for (const [socket, viewId] of [
      [a, firstView],
      [b, otherView],
    ] as const)
      await socket.call(1, "view.open", {
        viewId,
        generation: 1,
        leaseDurationMs: 30_000,
        target: {
          kind: "app",
          app: notes.identity,
          windowId: "win_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      });
    const source = (viewId: string) => ({ kind: "owner-view" as const, viewId, generation: 1 });
    const release = h.hold("display.start");
    h.reply("display.start", () => ({ attachmentToken: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }));
    const start = (viewId: string) => ({
      streamId,
      target: { kind: "mac-window", bindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      sources: [source(viewId)],
      maxLongSide: 1280,
      maxFps: 30,
    });
    const first = a.call(2, "display.start", start(firstView));
    await vi.waitFor(() =>
      expect(h.calls.filter(([method]) => method === "display.start")).toHaveLength(1),
    );
    const duplicate = b.call(2, "display.start", start(otherView));
    try {
      // A later response on this socket follows its synchronous stream admission.
      await b.call(3, "permissions.get", {});
      h.emit({
        event: "display.owner-input",
        params: {
          streamId: streamId as never,
          source: source(firstView),
          message: {
            type: "display.clipboard",
            sequence: 0,
            outcome: "copied",
            text: "fixture-secret-selection",
          },
        },
      });
      await b.call(4, "permissions.get", {});
      expect(b.events).toEqual([]);
      expect(h.calls.filter(([method]) => method === "display.start")).toHaveLength(1);
    } finally {
      release();
      await Promise.all([first, duplicate]);
    }
    expect(await duplicate).toMatchObject({ error: { code: "busy" } });
  });

  it("forwards owner window inventories without acquiring a view lease", async () => {
    const harness = await bridgeHarness();
    const socket = await harness.connect(harness.token);
    harness.reply("view.windows", () => ({ windows: [] }));
    expect(await socket.call(1, "view.windows", { app: notes.identity })).toEqual({
      id: 1,
      kind: "response",
      result: { windows: [] },
    });
    expect(harness.calls).toEqual([["view.windows", { app: notes.identity }]]);
  });

  it("discovers without starting a helper and refuses authority on an ordinary slot", async () => {
    const harness = await bridgeHarness();
    const client = await harness.connect(harness.token);
    expect(await client.call(1, "passwords.capabilities", {})).toMatchObject({
      result: { authority: null, receiver: null },
    });
    expect(
      await client.call(2, "passwords.control", {
        type: "signin.probe",
        site: "https://example.com",
      }),
    ).toMatchObject({ result: { type: "unavailable" } });
    expect(harness.calls).toEqual([]);
  });

  it("keeps a live sign-in with the connection that started it", async () => {
    const operationId = "00000000-0000-4000-8000-000000000001";
    const control = vi.fn<PasswordsAuthorityPort["control"]>(async (command) =>
      command.type === "login.authorize"
        ? { type: "login.authorize.started" }
        : { type: "login.get.result", card: { stage: "gone" } },
    );
    const end = vi.fn(async () => undefined);
    const h = await bridgeHarness({ passwords: { control, end } });
    const owner = await h.connect(h.token);
    const second = await h.startBridge();
    const other = await second.connect(second.token);
    const authorize = {
      type: "login.authorize",
      operationId,
      loginRef: `lgn_${"0".repeat(32)}`,
      site: "https://example.com",
      deploymentId: "dep_00000000-0000-4000-8000-000000000002",
      requester: {
        deploymentId: "test",
        deploymentName: "Test",
        threadTitle: "Checkout",
        reason: "Sign in",
      },
      expiresAt: "2030-01-01T00:00:00.000Z",
    };

    expect(await owner.call(1, "passwords.control", authorize)).toMatchObject({
      result: { type: "login.authorize.started" },
    });
    expect(await other.call(2, "passwords.control", authorize)).toMatchObject({
      result: { type: "unavailable" },
    });
    expect(
      await other.call(3, "passwords.control", { type: "login.get", operationId }),
    ).toMatchObject({ result: { type: "unavailable" } });
    expect(control).toHaveBeenCalledTimes(1);

    other.close();
    await vi.waitFor(() => expect(h.closedSockets()).toBe(1));
    expect(end).not.toHaveBeenCalled();
    expect(
      await owner.call(4, "passwords.control", { type: "login.get", operationId }),
    ).toMatchObject({ result: { type: "login.get.result" } });
  });

  it("refuses an upgrade with no token or the wrong one", async () => {
    const harness = await bridgeHarness();

    await expect(harness.connect(null)).rejects.toThrow(/401/u);
    await expect(harness.connect(`${harness.token}x`)).rejects.toThrow(/401/u);
  });

  it("takes one live connection per slot, and a reconnect once it has closed", async () => {
    const harness = await bridgeHarness();
    const first = await harness.connect(harness.token);

    // Somebody else holding the token while the Runner is connected is not
    // given a second socket onto the slot's sessions.
    await expect(harness.connect(harness.token)).rejects.toThrow(/409/u);

    first.close();
    await vi.waitFor(() => expect(harness.closedSockets()).toBe(1));
    await expect(harness.connect(harness.token)).resolves.toBeDefined();
  });

  it("forwards a request with what is left of its deadline and answers with the helper's result", async () => {
    const harness = await bridgeHarness();
    harness.reply("app.resolve", () => ({
      app: {
        allowed: true,
        identity: notes.identity,
        path: "/System/Applications/Notes.app",
        reason: null,
        risk: "standard",
        running: false,
      },
    }));
    const socket = await harness.connect(harness.token);

    const response = await socket.call(1, "app.resolve", { app: "Notes" }, 9_000);

    expect(response).toMatchObject({ id: 1, kind: "response" });
    expect(harness.calls).toContainEqual(["app.resolve", { app: "Notes" }]);
    // One instant, fixed as the frame arrived; installing and connecting
    // spend from it rather than starting a count of their own.
    expect(harness.options("app.resolve")?.deadline).toBe(harness.clock.at + 9_000);
  });

  it("holds a status probe to the deadline its frame arrived with", async () => {
    const harness = await bridgeHarness();
    const socket = await harness.connect(harness.token);

    await socket.call(1, "permissions.get", {}, 5_000);

    expect(harness.readinessOptions()).toEqual([{ deadline: harness.clock.at + 5_000 }]);
  });

  it("answers a status probe from the readiness path, which never installs the helper", async () => {
    const harness = await bridgeHarness();
    const socket = await harness.connect(harness.token);

    const response = await socket.call(1, "permissions.get", {}, 5_000);

    expect(response).toEqual({
      id: 1,
      kind: "response",
      result: { permissions: { accessibility: "denied", screenRecording: "denied" } },
    });
    expect(harness.readinessProbes()).toBe(1);
    expect(harness.calls).toHaveLength(0);
  });

  it.each([undefined, 2] as const)(
    "advertises only the helper's negotiated owner input version (%s)",
    async (ownerInputVersion) => {
      const harness = await bridgeHarness({ ownerInputVersion });
      const socket = await harness.connect(harness.token, 2);
      const response = await socket.call(1, "permissions.get", {}, 5_000);
      expect(response).toEqual({
        id: 1,
        kind: "response",
        result: {
          permissions: { accessibility: "denied", screenRecording: "denied" },
          ...(ownerInputVersion === 2 ? { ownerInputVersion: 2 } : {}),
        },
      });
      expect(harness.calls).toHaveLength(0);
    },
  );

  it.each([undefined, 1])("keeps baseline readiness for a Runner offering %s", async (offer) => {
    const harness = await bridgeHarness({ ownerInputVersion: 2 });
    const socket = await harness.connect(harness.token, offer);
    const response = await socket.call(1, "permissions.get", {}, 5_000);
    expect(response).toEqual({
      id: 1,
      kind: "response",
      result: {
        permissions: { accessibility: "denied", screenRecording: "denied" },
      },
    });
  });

  it("never forwards permissions.request from a Runner", async () => {
    const harness = await bridgeHarness();
    const socket = await harness.connect(harness.token);

    const response = await socket.call(2, "permissions.request", {});

    expect(response).toMatchObject({
      error: { code: "unsupported" },
      id: 2,
      kind: "response",
    });
    expect(harness.calls).toHaveLength(0);
  });

  it("answers a malformed request rather than forwarding it", async () => {
    const harness = await bridgeHarness();
    const socket = await harness.connect(harness.token);

    const response = await socket.call(3, "session.observe", { sessionId: "not-a-session" });

    expect(response).toMatchObject({ error: { code: "failed" }, id: 3 });
    expect(harness.calls).toHaveLength(0);
  });

  it("carries the helper's own refusal code back", async () => {
    const harness = await bridgeHarness();
    harness.fail("apps.installed", new ComputerUseHelperFailure("permission-required", "Nope."));
    const socket = await harness.connect(harness.token);

    await expect(socket.call(4, "apps.installed", {})).resolves.toMatchObject({
      error: { code: "permission-required", message: "Nope." },
    });
  });

  it("sends the Mac's app data to Opensteer Apple Data, and nothing to computer use", async () => {
    const harness = await bridgeHarness();
    const socket = await harness.connect(harness.token);
    const poll = {
      accountId: "A1B2C3D4-0000-4000-8000-000000000001",
      after: { guid: "8C5A1E2F-3B4D-4E6F-8A9B-0C1D2E3F4A5B", rowId: 4182 },
      limit: 100,
      owner: "cha_01J9Z6Q0Y2E8C9T8Q5V6X7W8Y9",
    };
    const ping = { message: { id: 7, jsonrpc: "2.0", method: "ping" }, pluginId: "apple-contacts" };
    const pong = { message: { id: 7, jsonrpc: "2.0", result: {} } };
    harness.reply("imessage.poll", () => ({ messages: [] }));
    harness.reply("plugins.mcp", () => pong);

    expect(await socket.call(2, "imessage.poll", poll)).toMatchObject({
      result: { messages: [] },
    });
    expect(await socket.call(3, "plugins.mcp", ping)).toMatchObject({ result: pong });
    expect(harness.appleDataCalls.map(([method, params]) => [method, params])).toEqual([
      ["imessage.poll", poll],
      ["plugins.mcp", ping],
    ]);
    expect(harness.calls).toEqual([]);
    expect(harness.permissionRequired).not.toHaveBeenCalled();
  });

  it("stops a plugin call only for the connection that sent it, and while it runs", async () => {
    const harness = await bridgeHarness();
    const socket = await harness.connect(harness.token);
    const ping = { message: { id: 7, jsonrpc: "2.0", method: "ping" }, pluginId: "apple-contacts" };
    const release = harness.hold("plugins.mcp");
    const running = socket.call(3, "plugins.mcp", ping);
    await vi.waitFor(() => expect(harness.pluginCalls).toHaveLength(1));
    // An id the connection never sent, or one that has ended, is nothing this desktop can vouch for.
    expect(await socket.call(4, "plugins.cancel", { requestId: 99 })).toEqual({
      id: 4,
      kind: "response",
      result: { stopped: false },
    });
    expect(await socket.call(5, "plugins.cancel", { requestId: 3 })).toMatchObject({
      result: { stopped: true },
    });
    harness.pluginStopAnswer.stopped = false;
    expect(await socket.call(6, "plugins.cancel", { requestId: 3 })).toMatchObject({
      result: { stopped: false },
    });
    expect(harness.pluginCalls[0]!.stops).toBe(2);
    release();
    await running;
    expect(await socket.call(7, "plugins.cancel", { requestId: 3 })).toMatchObject({
      result: { stopped: false },
    });
    expect(harness.pluginCalls[0]!.stops).toBe(2);
    // The ids are the Runner's: none reaches the helper as one of its own.
    expect(harness.appleDataCalls.map(([method]) => method)).toEqual(["plugins.mcp"]);
  });

  it("stops a connection's plugin calls when it goes", async () => {
    const harness = await bridgeHarness();
    const socket = await harness.connect(harness.token);
    const ping = { message: { id: 7, jsonrpc: "2.0", method: "ping" }, pluginId: "apple-contacts" };
    harness.hold("plugins.mcp");
    void socket.call(3, "plugins.mcp", ping);
    await vi.waitFor(() => expect(harness.pluginCalls).toHaveLength(1));
    expect(harness.pluginCalls[0]!.signal?.aborted).toBe(false);
    socket.close();
    await vi.waitFor(() => expect(harness.pluginCalls[0]!.signal?.aborted).toBe(true));
  });

  it("lets no Runner ask macOS for a grant, or send a malformed plugin message", async () => {
    const harness = await bridgeHarness();
    const socket = await harness.connect(harness.token);
    for (const [id, method, params] of [
      [2, "permissions.request", { permission: "accessibility" }],
      [3, "plugins.mcp", { message: "ping", pluginId: "apple-contacts" }],
    ] as const)
      expect(await socket.call(id, method, params)).toHaveProperty("error");
    expect(await socket.call(4, "data.request", { grant: "full-disk-access" })).toMatchObject({
      error: { code: "unsupported" },
    });
    expect(harness.appleDataCalls).toEqual([]);
    expect(harness.calls).toEqual([]);
  });

  it("offers setup when a plugin's tool answers that a grant is missing", async () => {
    const harness = await bridgeHarness();
    const socket = await harness.connect(harness.token);
    const refused = (code: string) => ({
      message: {
        id: 1,
        jsonrpc: "2.0",
        result: {
          content: [{ text: "No.", type: "text" }],
          isError: true,
          structuredContent: { error: { code, message: "No." } },
        },
      },
    });
    const toolCall = (name: string) => ({
      message: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { arguments: {}, name } },
      pluginId: "apple-messages",
    });
    harness.reply("plugins.mcp", () => refused("failed"));
    await socket.call(1, "plugins.mcp", toolCall("query_messages"));
    expect(harness.permissionRequired).not.toHaveBeenCalled();

    harness.reply("plugins.mcp", () => refused("permission-required"));
    // The Runner reads the tool's own refusal; only this Mac's setup is extra.
    expect(await socket.call(2, "plugins.mcp", toolCall("query_messages"))).toMatchObject({
      result: refused("permission-required"),
    });
    await socket.call(3, "plugins.mcp", toolCall("send_message"));
    expect(harness.permissionRequired.mock.calls).toEqual([
      [{ access: "read", definitionId: "apple-messages" }],
      [{ access: "read-write", definitionId: "apple-messages" }],
    ]);
  });

  it("refuses a session another slot's Runner opened", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const otherSlot = await harness.startBridge();
    const first = await harness.connect(harness.token);
    const second = await otherSlot.connect(otherSlot.token);
    await first.call(1, "session.open", { sessionId: sessionA, threadTitle: null });

    const response = await second.call(2, "session.observe", {
      app: notes,
      includeScreenshot: true,
      window: "window-1",
      sessionId: sessionA,
    });

    expect(response).toMatchObject({ error: { code: "no-session" }, id: 2 });
    // The helper never heard about the second Runner's attempt.
    expect(harness.calls.filter(([method]) => method === "session.observe")).toHaveLength(0);
  });

  it("closes the sessions a dropped socket held", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const socket = await harness.connect(harness.token);
    await socket.call(1, "session.open", { sessionId: sessionA, threadTitle: null });

    socket.close();

    await vi.waitFor(() =>
      expect(harness.calls).toContainEqual(["session.close", { sessionId: sessionA }]),
    );
  });

  it("retains dropped-Runner cleanup across transport loss until reconnect confirms it", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const first = await harness.connect(harness.token);
    await first.call(1, "session.open", { sessionId: sessionA, threadTitle: "Earlier" });
    harness.fail(
      "session.close",
      new ComputerUseHelperFailure("failed", "The helper connection ended."),
    );

    first.close();
    await vi.waitFor(() => expect(harness.closedSockets()).toBe(1));
    const closes = () => harness.calls.filter(([method]) => method === "session.close").length;
    await vi.waitFor(() => expect(closes()).toBe(1));

    // A socket is only transport. The exact shared cleanup reservation must
    // survive it and refuse reuse until a reconnecting close confirms.
    harness.loseHelper();
    const otherSlot = await harness.startBridge();
    const second = await otherSlot.connect(otherSlot.token);
    await expect(
      second.call(2, "session.open", { sessionId: sessionA, threadTitle: "New lifetime" }),
    ).resolves.toMatchObject({ id: 2, error: { code: "no-session" } });
    harness.fail("session.close", null);
    await vi.waitFor(() => expect(closes()).toBe(2), { timeout: 3_000 });
    await expect(
      second.call(3, "session.open", { sessionId: sessionA, threadTitle: "New lifetime" }),
    ).resolves.toMatchObject({ id: 3, result: { sessionId: sessionA } });
  });

  it("can close an interrupted locked open before the helper replies", async () => {
    const macSession = sessionSource("locked");
    const h = await bridgeHarness({ lockedUseReady: true, macSession });
    const socket = await h.connect(h.token);
    h.reply("session.open", openAnswer);
    const release = h.hold("session.open");
    const opened = socket.call(1, "session.open", {
      sessionId: sessionA,
      allowLockedUse: true,
      runId: lockedRunId,
      threadTitle: null,
    });
    try {
      await vi.waitFor(() => expect(h.calls[0]?.[0]).toBe("session.open"));
      h.loseHelper();
      await vi.waitFor(() =>
        expect(h.calls).toContainEqual([
          "session.close",
          { cleanupVersion: 1, requireSecureRelock: true, lockedUseConsole, sessionId: sessionA },
        ]),
      );
    } finally {
      release();
      await opened;
    }
    macSession.set("interactive");
    await expect(
      socket.call(2, "session.open", { sessionId: sessionB, threadTitle: null }),
    ).resolves.toMatchObject({ result: { sessionId: sessionB } });
  });

  it("rejects a bookkeeping Run ID without Host authorization", async () => {
    const h = await bridgeHarness({ lockedUseReady: true, macSession: sessionSource("locked") });
    const socket = await h.connect(h.token);
    await expect(
      socket.call(1, "session.open", {
        sessionId: sessionA,
        threadTitle: null,
        runId: lockedRunId,
      }),
    ).resolves.toMatchObject({ error: { code: "unsupported" } });
    expect(h.calls).toEqual([]);
  });

  it("refuses locked opens without a Run before reserving a cleanup", async () => {
    const h = await bridgeHarness({ lockedUseReady: true, macSession: sessionSource("locked") });
    const socket = await h.connect(h.token);
    await expect(
      socket.call(1, "session.open", {
        sessionId: sessionA,
        threadTitle: null,
        allowLockedUse: true,
        cleanupVersion: 1,
      }),
    ).resolves.toMatchObject({ error: { code: "unsupported" } });
    expect(h.calls).toEqual([]);
  });

  it("retains active Locked Use cleanup across helper loss until a secure receipt", async () => {
    const macSession = sessionSource("locked");
    const harness = await bridgeHarness({ lockedUseReady: true, macSession });
    harness.reply("session.open", openAnswer);
    const first = await harness.connect(harness.token);
    await expect(
      first.call(1, "session.open", {
        allowLockedUse: true,
        runId: lockedRunId,
        sessionId: sessionA,
        threadTitle: "Locked lifetime",
      }),
    ).resolves.toMatchObject({
      id: 1,
      result: { lockedUse: true, sessionId: sessionA },
    });
    expect(harness.calls).toContainEqual([
      "session.open",
      {
        allowLockedUse: true,
        runId: lockedRunId,
        cleanupVersion: 1,
        sessionId: sessionA,
        threadTitle: "Locked lifetime",
      },
    ]);
    harness.fail(
      "session.close",
      new ComputerUseHelperFailure("failed", "The replacement helper is not ready."),
    );

    harness.loseHelper();
    const closes = () => harness.calls.filter(([method]) => method === "session.close");
    await vi.waitFor(() => expect(closes()).toHaveLength(1));
    expect(closes()[0]).toEqual([
      "session.close",
      {
        cleanupVersion: 1,
        lockedUseConsole,
        requireSecureRelock: true,
        sessionId: sessionA,
      },
    ]);

    const otherSlot = await harness.startBridge();
    const second = await otherSlot.connect(otherSlot.token);
    await expect(
      second.call(2, "session.open", {
        allowLockedUse: true,
        runId: lockedRunId,
        sessionId: sessionA,
        threadTitle: "Too early",
      }),
    ).resolves.toMatchObject({ id: 2, error: { code: "busy" } });

    harness.fail("session.close", null);
    await vi.waitFor(() => expect(closes()).toHaveLength(2), { timeout: 3_000 });
    await expect(
      second.call(3, "session.open", {
        allowLockedUse: true,
        runId: lockedRunId,
        sessionId: sessionA,
        threadTitle: "Replacement",
      }),
    ).resolves.toMatchObject({
      id: 3,
      result: { lockedUse: true, sessionId: sessionA },
    });
  });

  it("globally fences fresh GUI authority while secure cleanup is unresolved", async () => {
    const macSession = sessionSource("interactive");
    const harness = await bridgeHarness({ lockedUseReady: true, macSession });
    const socket = await harness.connect(harness.token);
    const viewId = "cvw_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    harness.reply("view.open", (raw) => {
      const params = raw as { readonly generation: number; readonly viewId: string };
      return {
        captureTargetId: params.viewId,
        generation: params.generation,
        state: "ready",
        viewId: params.viewId,
      };
    });
    await socket.call(1, "view.open", {
      viewId,
      generation: 1,
      leaseDurationMs: 30_000,
      target: {
        kind: "app",
        app: notes.identity,
        windowId: "win_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      },
    });

    macSession.set("locked");
    harness.reply("session.open", openAnswer);
    await socket.call(2, "session.open", {
      allowLockedUse: true,
      runId: lockedRunId,
      sessionId: sessionA,
      threadTitle: null,
    });
    harness.fail(
      "session.close",
      new ComputerUseHelperFailure("failed", "Secure cleanup remains in progress."),
    );
    await expect(socket.call(3, "session.close", { sessionId: sessionA })).resolves.toMatchObject({
      error: { code: "failed" },
    });
    expect(harness.calls.at(-1)).toEqual([
      "session.close",
      {
        cleanupVersion: 1,
        lockedUseConsole,
        requireSecureRelock: true,
        sessionId: sessionA,
      },
    ]);
    macSession.set("interactive");

    const callsBefore = harness.calls.length;
    await expect(
      socket.call(4, "session.open", { sessionId: sessionB, threadTitle: null }),
    ).resolves.toMatchObject({ error: { code: "busy" } });
    expect(harness.calls).toHaveLength(callsBefore);
    await expect(
      harness.server.activateView({
        app: notes.identity,
        deploymentId: "dep_test",
        generation: 1,
        machineId: "runner_test",
        viewId,
      } as never),
    ).rejects.toMatchObject({ code: "busy" });
    expect(harness.calls.some(([method]) => method === "view.activate")).toBe(false);
  });

  it("reconciles a close the helper refused without dropping anybody's connection", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const otherSlot = await harness.startBridge();
    const first = await harness.connect(harness.token);
    const second = await otherSlot.connect(otherSlot.token);
    await first.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    await second.call(2, "session.open", { sessionId: sessionB, threadTitle: null });
    harness.fail("session.close", new ComputerUseHelperFailure("no-session", "Already closed."));

    await expect(first.call(3, "session.close", { sessionId: sessionA })).resolves.toMatchObject({
      error: { code: "no-session", message: "Already closed." },
    });

    // The other slot's session is untouched and still its own.
    expect(second.events).toEqual([]);
    harness.fail("session.close", null);
    const closes = () => harness.calls.filter(([method]) => method === "session.close").length;
    await vi.waitFor(() => expect(closes()).toBe(2), { timeout: 3_000 });
    await expect(
      second.call(4, "session.observe", {
        app: notes,
        includeScreenshot: true,
        window: "window-1",
        sessionId: sessionB,
      }),
    ).resolves.toMatchObject({ id: 4, kind: "response", result: {} });
    // The closed session's claim is reusable only after native reconciliation.
    await expect(
      first.call(5, "session.open", { sessionId: sessionA, threadTitle: null }),
    ).resolves.toMatchObject({ id: 5, result: { sessionId: sessionA } });
  });

  it("sends a close the helper did not confirm again, and gives the claim back", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const socket = await harness.connect(harness.token);
    await socket.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    harness.fail(
      "session.close",
      new ComputerUseHelperFailure("failed", "The Mac did not answer."),
    );
    await expect(socket.call(2, "session.close", { sessionId: sessionA })).resolves.toMatchObject({
      error: { code: "failed" },
    });
    harness.fail("session.close", null);
    const closes = () => harness.calls.filter(([method]) => method === "session.close").length;
    const tried = closes();

    // Nothing waits on the Host or the Runner: the bridge says it again.
    await vi.waitFor(() => expect(closes()).toBe(tried + 1), { timeout: 3_000 });
    // Cleanup fences only that public ID; unrelated sessions remain usable.
    await expect(
      socket.call(3, "session.open", { sessionId: sessionB, threadTitle: null }),
    ).resolves.toMatchObject({ id: 3, result: { sessionId: sessionB } });
  });

  it("does not admit a replacement until an old close retry confirms cleanup", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const socket = await harness.connect(harness.token);
    await socket.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    harness.fail(
      "session.close",
      new ComputerUseHelperFailure("failed", "The Mac did not answer."),
    );
    await expect(socket.call(2, "session.close", { sessionId: sessionA })).resolves.toMatchObject({
      error: { code: "failed" },
    });
    harness.fail("session.close", null);

    await expect(
      socket.call(3, "session.open", { sessionId: sessionA, threadTitle: "Replacement" }),
    ).resolves.toMatchObject({ id: 3, error: { code: "no-session" } });
    const closes = () => harness.calls.filter(([method]) => method === "session.close").length;
    const beforeRetry = closes();
    await vi.waitFor(() => expect(closes()).toBe(beforeRetry + 1), { timeout: 3_000 });
    await expect(
      socket.call(4, "session.open", { sessionId: sessionA, threadTitle: "Replacement" }),
    ).resolves.toMatchObject({ id: 4, result: { sessionId: sessionA } });
  });

  it("reserves an explicit close before a same-Runner replacement can dispatch", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const socket = await harness.connect(harness.token);
    await socket.call(1, "session.open", { sessionId: sessionA, threadTitle: "Earlier" });
    const releaseClose = harness.hold("session.close");

    const closing = socket.call(2, "session.close", { sessionId: sessionA });
    await vi.waitFor(() =>
      expect(harness.calls).toContainEqual(["session.close", { sessionId: sessionA }]),
    );
    await expect(
      socket.call(3, "session.open", { sessionId: sessionA, threadTitle: "Too early" }),
    ).resolves.toMatchObject({ id: 3, error: { code: "no-session" } });
    expect(harness.calls.filter(([method]) => method === "session.open")).toHaveLength(1);

    releaseClose();
    await expect(closing).resolves.toMatchObject({ id: 2, result: {} });
    await expect(
      socket.call(4, "session.open", { sessionId: sessionA, threadTitle: "Replacement" }),
    ).resolves.toMatchObject({ id: 4, result: { sessionId: sessionA } });
  });

  it.each(["success", "no-session"] as const)(
    "does not dispatch an open whose ownership was retired by an idempotent close (%s)",
    async (closeResult) => {
      const harness = await bridgeHarness();
      harness.reply("session.open", openAnswer);
      const socket = await harness.connect(harness.token);
      const admission = harness.holdAdmission("session.open");

      const opening = socket.call(1, "session.open", {
        sessionId: sessionA,
        threadTitle: "Handshake pending",
      });
      await admission.entered;

      // Native has not seen the open. The close reaches it first and proves
      // the session absent, retiring the bridge epoch before open admission
      // resumes. Native may express that idempotently as success or absence.
      if (closeResult === "no-session")
        harness.fail(
          "session.close",
          new ComputerUseHelperFailure("no-session", "That session is not open."),
        );
      await expect(socket.call(2, "session.close", { sessionId: sessionA })).resolves.toMatchObject(
        closeResult === "success"
          ? { id: 2, result: {} }
          : { id: 2, error: { code: "no-session" } },
      );

      admission.release();
      await expect(opening).resolves.toMatchObject({ id: 1, error: { code: "no-session" } });
      expect(harness.calls.filter(([method]) => method === "session.open")).toHaveLength(0);
      expect(harness.agentSessions()).toEqual([]);
    },
  );

  it("keeps explicit-close cleanup across helper transport loss", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const socket = await harness.connect(harness.token);
    await socket.call(1, "session.open", { sessionId: sessionA, threadTitle: "Earlier" });
    const releaseClose = harness.hold("session.close");
    harness.fail(
      "session.close",
      new ComputerUseHelperFailure("failed", "The helper connection ended."),
    );

    const closing = socket.call(2, "session.close", { sessionId: sessionA });
    await vi.waitFor(() =>
      expect(harness.calls).toContainEqual(["session.close", { sessionId: sessionA }]),
    );
    harness.loseHelper();
    releaseClose();
    await expect(closing).resolves.toMatchObject({ id: 2, error: { code: "failed" } });
    await expect(
      socket.call(3, "session.open", { sessionId: sessionA, threadTitle: "New lifetime" }),
    ).resolves.toMatchObject({ id: 3, error: { code: "no-session" } });
    harness.fail("session.close", null);
    const closes = () => harness.calls.filter(([method]) => method === "session.close").length;
    await vi.waitFor(() => expect(closes()).toBe(2), { timeout: 3_000 });
    await expect(
      socket.call(4, "session.open", { sessionId: sessionA, threadTitle: "New lifetime" }),
    ).resolves.toMatchObject({ id: 4, result: { sessionId: sessionA } });
  });

  it("keeps shared cleanup alive after the initiating bridge has shut down", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const socket = await harness.connect(harness.token);
    await socket.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    harness.fail(
      "session.close",
      new ComputerUseHelperFailure("failed", "The Mac did not answer."),
    );
    // The close is still with the helper when the bridge shuts down, and
    // fails only afterwards.
    const release = harness.hold("session.close");
    void socket.call(2, "session.close", { sessionId: sessionA });
    const closes = () => harness.calls.filter(([method]) => method === "session.close").length;
    await vi.waitFor(() => expect(closes()).toBe(1));

    await harness.server.close();
    // Slot disposal must not dispose the Mac-wide cleanup owner. Let the
    // first close fail only after the bridge is gone, then let its shared
    // retry confirm before another slot reuses the ID.
    const closesAtShutdown = closes();
    release();
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    harness.fail("session.close", null);
    await vi.waitFor(() => expect(closes()).toBe(closesAtShutdown + 1), { timeout: 3_000 });

    const otherSlot = await harness.startBridge();
    const replacement = await otherSlot.connect(otherSlot.token);
    await expect(
      replacement.call(3, "session.open", {
        sessionId: sessionA,
        threadTitle: "After slot disposal",
      }),
    ).resolves.toMatchObject({ id: 3, result: { sessionId: sessionA } });
  });

  it("ends only the late request's session, across slots, and keeps both sockets", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const otherSlot = await harness.startBridge();
    const first = await harness.connect(harness.token);
    const second = await otherSlot.connect(otherSlot.token);
    await first.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    await second.call(2, "session.open", { sessionId: sessionB, threadTitle: null });
    // The helper client's verdict that no answer is coming for this one act.
    harness.fail("session.act", new ComputerUseHelperDeadlineFailure("session.act"));

    const late = await first.call(3, "session.act", {
      actions: [{ text: "Hello", type: "type" }],
      app: { ...notes, access: "read-write" },
      snapshot: "obs-1",
      window: "window-1",
      sessionId: sessionA,
    });

    expect(late).toMatchObject({ error: { code: "outcome-unknown" }, id: 3 });
    await vi.waitFor(() =>
      expect(harness.calls).toContainEqual(["session.close", { sessionId: sessionA }]),
    );
    // The Runner that asked hears its session ended, after the answer.
    await vi.waitFor(() =>
      expect(first.events).toEqual([
        {
          event: "session.stopped",
          kind: "event",
          params: { reason: "app-quit", sessionId: sessionA, unconfirmed: true },
        },
      ]),
    );
    // The other slot's Run never notices.
    expect(second.events).toEqual([]);
    expect(harness.calls).not.toContainEqual(["session.close", { sessionId: sessionB }]);
    await expect(
      second.call(4, "session.observe", {
        app: notes,
        includeScreenshot: true,
        window: "window-1",
        sessionId: sessionB,
      }),
    ).resolves.toMatchObject({ id: 4, result: {} });
    expect(harness.closedSockets()).toBe(0);
  });

  it("stops waiting at the deadline and grace even when the helper never answers", async () => {
    const harness = await bridgeHarness({ graceMs: 20 });
    harness.reply("session.open", openAnswer);
    const socket = await harness.connect(harness.token);
    await socket.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    harness.hold("session.observe");

    const late = await socket.call(
      2,
      "session.observe",
      { app: notes, includeScreenshot: true, window: "window-1", sessionId: sessionA },
      30,
    );

    expect(late).toEqual({
      error: { code: "failed", message: "The Mac did not answer in time." },
      id: 2,
      kind: "response",
    });
    await vi.waitFor(() =>
      expect(harness.calls).toContainEqual(["session.close", { sessionId: sessionA }]),
    );
  });

  it("abandons a late read on its own, ending no session", async () => {
    const harness = await bridgeHarness({ graceMs: 20 });
    harness.reply("session.open", openAnswer);
    const socket = await harness.connect(harness.token);
    await socket.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    harness.hold("apps.installed");

    const late = await socket.call(2, "apps.installed", {}, 30);

    expect(late).toMatchObject({ error: { code: "failed" }, id: 2 });
    expect(harness.calls.filter(([method]) => method === "session.close")).toHaveLength(0);
    expect(socket.events).toEqual([]);
  });

  it("keeps a live session when a repeated open of it is refused", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const otherSlot = await harness.startBridge();
    const first = await harness.connect(harness.token);
    const second = await otherSlot.connect(otherSlot.token);
    await first.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    harness.fail("session.open", new ComputerUseHelperFailure("failed", "Try again."));

    await expect(
      first.call(2, "session.open", { sessionId: sessionA, threadTitle: "Renamed" }),
    ).resolves.toMatchObject({ error: { code: "failed" } });

    // Only an open that created the claim may give it back.
    await expect(
      second.call(3, "session.observe", {
        app: notes,
        includeScreenshot: true,
        window: "window-1",
        sessionId: sessionA,
      }),
    ).resolves.toMatchObject({ error: { code: "no-session" }, id: 3 });
  });

  it("announces every bridge session when the shared helper connection is lost", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const otherSlot = await harness.startBridge();
    const first = await harness.connect(harness.token);
    const second = await otherSlot.connect(otherSlot.token);
    await first.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    await second.call(2, "session.open", { sessionId: sessionB, threadTitle: null });

    harness.loseHelper();

    await vi.waitFor(() =>
      expect(second.events).toContainEqual({
        event: "session.stopped",
        kind: "event",
        params: { reason: "app-quit", sessionId: sessionB, unconfirmed: true },
      }),
    );
    expect(first.events).toContainEqual({
      event: "session.stopped",
      kind: "event",
      params: { reason: "app-quit", sessionId: sessionA, unconfirmed: true },
    });
  });

  it("forwards only the events of sessions this socket opened", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const otherSlot = await harness.startBridge();
    const first = await harness.connect(harness.token);
    const second = await otherSlot.connect(otherSlot.token);
    await first.call(1, "session.open", { sessionId: sessionA, threadTitle: null });

    harness.emit({ event: "session.stopped", params: { reason: "user", sessionId: sessionA } });
    harness.emit({ event: "session.stopped", params: { reason: "user", sessionId: sessionB } });

    await vi.waitFor(() => expect(first.events).toHaveLength(1));
    expect(first.events[0]).toMatchObject({
      event: "session.stopped",
      kind: "event",
      params: { sessionId: sessionA },
    });
    expect(second.events).toHaveLength(0);
  });

  it("closes a session whose Runner left while the open was in flight", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const release = harness.hold("session.open");
    const socket = await harness.connect(harness.token);

    // The open is in flight when the Runner's socket dies.
    void socket.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    await vi.waitFor(() =>
      expect(harness.calls.some(([method]) => method === "session.open")).toBe(true),
    );
    socket.close();
    await vi.waitFor(() => expect(harness.closedSockets()).toBe(1));
    // Native close cancels the pending preparation gate immediately. Waiting
    // for the open answer could otherwise authorize an abandoned request.
    await vi.waitFor(() =>
      expect(harness.calls).toContainEqual(["session.close", { sessionId: sessionA }]),
    );
    const closesBeforeAnswer = harness.calls.filter(
      ([method]) => method === "session.close",
    ).length;

    release();

    await new Promise((resolvePromise) => setImmediate(resolvePromise));
    expect(harness.calls.filter(([method]) => method === "session.close")).toHaveLength(
      closesBeforeAnswer,
    );
  });

  it("does not let a late abandoned open close another slot's replacement", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const release = harness.hold("session.open");
    const otherSlot = await harness.startBridge();
    const first = await harness.connect(harness.token);
    const second = await otherSlot.connect(otherSlot.token);

    void first.call(1, "session.open", { sessionId: sessionA, threadTitle: "Abandoned" });
    await vi.waitFor(() =>
      expect(harness.calls.filter(([method]) => method === "session.open")).toHaveLength(1),
    );
    first.close();
    await vi.waitFor(() => expect(harness.closedSockets()).toBe(1));
    await vi.waitFor(() =>
      expect(harness.calls).toContainEqual(["session.close", { sessionId: sessionA }]),
    );

    const replacement = second.call(2, "session.open", {
      sessionId: sessionA,
      threadTitle: "Replacement",
    });
    await vi.waitFor(() =>
      expect(harness.calls.filter(([method]) => method === "session.open")).toHaveLength(2),
    );
    release();
    await expect(replacement).resolves.toMatchObject({
      id: 2,
      result: { sessionId: sessionA },
    });
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
    expect(harness.calls.filter(([method]) => method === "session.close")).toHaveLength(1);
    expect(harness.agentSessions()).toEqual([
      { app: null, sessionId: sessionA, threadTitle: "Replacement" },
    ]);
  });

  it("refuses an overlapping open from the same Runner before native admission", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const release = harness.hold("session.open");
    const socket = await harness.connect(harness.token);

    const first = socket.call(1, "session.open", {
      sessionId: sessionA,
      threadTitle: "Earlier",
    });
    await vi.waitFor(() =>
      expect(harness.calls.filter(([method]) => method === "session.open")).toHaveLength(1),
    );
    const replacement = socket.call(2, "session.open", {
      sessionId: sessionA,
      threadTitle: "Replacement",
    });
    await expect(replacement).resolves.toMatchObject({ error: { code: "no-session" }, id: 2 });
    expect(harness.calls.filter(([method]) => method === "session.open")).toHaveLength(1);

    release();
    await expect(first).resolves.toMatchObject({
      id: 1,
      result: { sessionId: sessionA },
    });
    expect(harness.agentSessions()).toEqual([
      { app: null, sessionId: sessionA, threadTitle: "Earlier" },
    ]);
  });

  it("admits a same-Runner retry after a timed-out open is confirmed closed", async () => {
    const harness = await bridgeHarness({ graceMs: 5 });
    harness.reply("session.open", openAnswer);
    const releaseOpen = harness.hold("session.open");
    const socket = await harness.connect(harness.token);

    await expect(
      socket.call(1, "session.open", { sessionId: sessionA, threadTitle: "Timed out" }, 5),
    ).resolves.toMatchObject({ error: expect.any(Object), id: 1 });
    await vi.waitFor(() =>
      expect(harness.calls).toContainEqual(["session.close", { sessionId: sessionA }]),
    );

    const retry = socket.call(2, "session.open", {
      sessionId: sessionA,
      threadTitle: "Retry",
    });
    await vi.waitFor(() =>
      expect(harness.calls.filter(([method]) => method === "session.open")).toHaveLength(2),
    );
    releaseOpen();

    await expect(retry).resolves.toMatchObject({
      id: 2,
      result: { sessionId: sessionA },
    });
    expect(harness.agentSessions()).toEqual([
      { app: null, sessionId: sessionA, threadTitle: "Retry" },
    ]);
  });

  it("reserves a timed-out open across slots until a close retry confirms cleanup", async () => {
    const harness = await bridgeHarness({ graceMs: 5 });
    harness.reply("session.open", openAnswer);
    const releaseOpen = harness.hold("session.open");
    harness.fail(
      "session.close",
      new ComputerUseHelperFailure("failed", "The Mac did not answer."),
    );
    const otherSlot = await harness.startBridge();
    const first = await harness.connect(harness.token);
    const second = await otherSlot.connect(otherSlot.token);

    await expect(
      first.call(1, "session.open", { sessionId: sessionA, threadTitle: "Timed out" }, 5),
    ).resolves.toMatchObject({ error: expect.any(Object), id: 1 });
    const closes = () => harness.calls.filter(([method]) => method === "session.close").length;
    await vi.waitFor(() => expect(closes()).toBe(1));

    await expect(
      second.call(2, "session.open", { sessionId: sessionA, threadTitle: "Too early" }),
    ).resolves.toMatchObject({ error: { code: "no-session" }, id: 2 });
    expect(harness.calls.filter(([method]) => method === "session.open")).toHaveLength(1);

    harness.fail("session.close", null);
    await vi.waitFor(() => expect(closes()).toBe(2), { timeout: 3_000 });
    const replacement = second.call(3, "session.open", {
      sessionId: sessionA,
      threadTitle: "Replacement",
    });
    await vi.waitFor(() =>
      expect(harness.calls.filter(([method]) => method === "session.open")).toHaveLength(2),
    );
    releaseOpen();
    await expect(replacement).resolves.toMatchObject({
      id: 3,
      result: { sessionId: sessionA },
    });
  });

  it("retains a timed-out open epoch until cleanup confirms after transport loss", async () => {
    const harness = await bridgeHarness({ graceMs: 5 });
    harness.reply("session.open", openAnswer);
    const releaseOpen = harness.hold("session.open");
    const releaseClose = harness.hold("session.close");
    const socket = await harness.connect(harness.token);

    await expect(
      socket.call(1, "session.open", { sessionId: sessionA, threadTitle: "Timed out" }, 5),
    ).resolves.toMatchObject({ error: expect.any(Object), id: 1 });
    await vi.waitFor(() =>
      expect(harness.calls).toContainEqual(["session.close", { sessionId: sessionA }]),
    );

    harness.loseHelper();
    await expect(
      socket.call(2, "session.open", {
        sessionId: sessionA,
        threadTitle: "Too early",
      }),
    ).resolves.toMatchObject({ id: 2, error: { code: "no-session" } });
    releaseOpen();
    releaseClose();
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    const retry = socket.call(3, "session.open", {
      sessionId: sessionA,
      threadTitle: "New helper lifetime",
    });
    await vi.waitFor(() =>
      expect(harness.calls.filter(([method]) => method === "session.open")).toHaveLength(2),
    );
    await expect(retry).resolves.toMatchObject({
      id: 3,
      result: { sessionId: sessionA },
    });
    expect(harness.agentSessions()).toEqual([
      { app: null, sessionId: sessionA, threadTitle: "New helper lifetime" },
    ]);
  });

  it("refuses a second Runner opening the same session while the first is in flight", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const release = harness.hold("session.open");
    const otherSlot = await harness.startBridge();
    const first = await harness.connect(harness.token);
    const second = await otherSlot.connect(otherSlot.token);

    const firstOpen = first.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    await vi.waitFor(() =>
      expect(harness.calls.filter(([method]) => method === "session.open")).toHaveLength(1),
    );
    // The reservation is already held, so the second Runner is refused here
    // rather than both believing they hold the Mac.
    const refused = await second.call(2, "session.open", {
      sessionId: sessionA,
      threadTitle: null,
    });

    expect(refused).toMatchObject({ error: { code: "no-session" }, id: 2 });
    expect(harness.calls.filter(([method]) => method === "session.open")).toHaveLength(1);

    release();
    await expect(firstOpen).resolves.toMatchObject({ id: 1, kind: "response" });
  });

  it("gives the reservation back when the helper refuses the open that made it", async () => {
    const harness = await bridgeHarness();
    harness.fail(
      "session.open",
      new ComputerUseHelperFailure("permission-required", "Turn on macOS Screen Recording."),
    );
    const otherSlot = await harness.startBridge();
    const first = await harness.connect(harness.token);
    const second = await otherSlot.connect(otherSlot.token);

    await expect(
      first.call(1, "session.open", { sessionId: sessionA, threadTitle: null }),
    ).resolves.toMatchObject({ error: { code: "permission-required" } });

    // A refused open reserved nothing, so the next Runner is not told the
    // session belongs to somebody else.
    const retried = await second.call(2, "session.open", {
      sessionId: sessionA,
      threadTitle: null,
    });
    expect(retried).toMatchObject({ error: { code: "permission-required" }, id: 2 });
  });
});

/*
 * Ways a stopping bridge can keep the desktop app from quitting, or quit
 * without cleaning up:
 * - a Runner that never answers a WebSocket close keeps the close waiting;
 * - an idle, half-sent or never-used connection keeps it waiting too;
 * - ending the Runner's socket skips its cleanup, so its sessions stay open
 *   on the Mac's helper with nobody to close them;
 * - a connected Runner is cut off without being told the bridge is stopping;
 * - a refused upgrade is answered and left for its peer to end, and a peer
 *   that never does keeps the close waiting;
 * - a close while the bridge is starting leaves it listening.
 */
describe("ComputerUseBridgeServer shutdown", () => {
  const cases: Record<string, unknown>[] = [];

  afterAll(async () => {
    await writeTransportCloseReport("computer-use-bridge", cases);
  });

  it("ends a Runner that never answers at once, and still closes its sessions on the helper", async () => {
    const harness = await bridgeHarness();
    harness.reply("session.open", openAnswer);
    const port = Number(harness.server.url.port);
    const runner = await holdUpgradedConnection(port, harness.server.url.pathname, {
      authorization: `Bearer ${harness.token}`,
    });
    runner.sendText(
      JSON.stringify({
        id: 1,
        kind: "request",
        method: "session.open",
        params: { sessionId: sessionA, threadTitle: null },
      }),
    );
    await vi.waitFor(() => expect(runner.received.length).toBeGreaterThan(0));
    const held = await holdHttpConnections(port);

    const closed = await observeClose(harness.server.close());
    const connections = [runner, ...held];
    const everyConnectionClosed = await allClosed(connections);
    const listenerRefused = await connectionRefused(port);
    const sessionClosed = harness.calls.some(
      ([method, params]) =>
        method === "session.close" &&
        (params as { readonly sessionId?: unknown }).sessionId === sessionA,
    );
    cases.push({
      name: "a silent Runner is ended at once and its session closed on the helper",
      close: closed,
      connections: connections.map((connection) => connection.report()),
      helperCalls: harness.calls.map(([method]) => method),
      sessionClosedOnHelper: sessionClosed,
      listenerRefused,
    });

    expect(closed.settled).toBe("closed");
    expect(everyConnectionClosed).toBe(true);
    expect(sessionClosed).toBe(true);
    expect(listenerRefused).toBe(true);
  }, 30_000);

  it("tells a connected Runner that the bridge is stopping as it ends the socket", async () => {
    const harness = await bridgeHarness();
    const runner = new WebSocket(harness.server.url, {
      headers: { authorization: `Bearer ${harness.token}` },
    });
    await new Promise((resolvePromise) => runner.once("open", resolvePromise));
    const ended = new Promise<{ code: number; reason: string }>((resolvePromise) =>
      runner.once("close", (code, reason) => resolvePromise({ code, reason: reason.toString() })),
    );

    const closed = await observeClose(harness.server.close());
    const runnerClose = await ended;
    cases.push({ name: "a connected Runner is told why", close: closed, runnerClose });

    expect(closed.settled).toBe("closed");
    expect(runnerClose).toEqual({ code: 1001, reason: "stopping" });
  }, 30_000);

  it("refuses an upgrade it will not serve without waiting on the peer that sent it", async () => {
    const harness = await bridgeHarness();
    const port = Number(harness.server.url.port);
    const path = harness.server.url.pathname;
    const token = { authorization: `Bearer ${harness.token}` };
    const refused = [
      {
        name: "unknown path",
        ...(await holdRefusedConnection(port, webSocketUpgradeRequest(port, "/v1/other", token))),
      },
      {
        name: "no token",
        ...(await holdRefusedConnection(port, webSocketUpgradeRequest(port, path))),
      },
      {
        name: "malformed handshake",
        ...(await holdRefusedConnection(
          port,
          webSocketUpgradeRequest(port, path, token, { key: false }),
        )),
      },
    ];
    try {
      const closed = await observeClose(harness.server.close());
      const peersStillHolding = refused.every(({ connection }) => !connection.isClosed());
      cases.push({
        name: "refused upgrades whose peers never end the connection",
        refusals: refused.map(({ connection, name, status }) => ({
          name,
          status,
          ...connection.report(),
        })),
        close: closed,
        peersStillHolding,
      });

      expect(refused.map(({ status }) => status)).toEqual([
        "HTTP/1.1 404 Not Found",
        "HTTP/1.1 401 Unauthorized",
        "HTTP/1.1 400 Bad Request",
      ]);
      expect(closed.settled).toBe("closed");
      expect(peersStillHolding).toBe(true);
    } finally {
      for (const { connection } of refused) connection.destroy();
    }
  }, 30_000);

  it("stops listening when it is closed while still starting", async () => {
    const harness = await bridgeHarness();
    const server = harness.createBridge();
    const starting = settleWithin(server.start());
    const closing = observeClose(server.close());
    const [started, observed] = await Promise.all([starting, closing]);
    const listenerRefused =
      started.settled !== "fulfilled" || (await connectionRefused(Number(started.value.port)));
    cases.push({
      name: "close during startup",
      started: started.settled === "fulfilled" ? started.value.href : started,
      close: observed,
      listenerRefused,
    });

    expect(started.settled).not.toBe("still waiting");
    expect(observed.settled).toBe("closed");
    expect(listenerRefused).toBe(true);
  }, 30_000);
});

function openAnswer(params: unknown): unknown {
  const opened = params as { readonly allowLockedUse?: true; readonly sessionId: unknown };
  return {
    sessionId: opened.sessionId,
    ...(opened.allowLockedUse === true ? { lockedUse: true, lockedUseConsole } : {}),
  };
}

async function bridgeHarness(
  options: {
    readonly macSession?: ReturnType<typeof sessionSource>;
    readonly reportSession?: boolean;
    readonly iphone?: DesktopIphoneRunnerPort;
    readonly lockedUseReady?: boolean;
    readonly lockedUsePort?: ComputerUseBridgeServerOptions["lockedUse"];
    readonly graceMs?: number;
    readonly ownerInputVersion?: 2 | undefined;
    readonly passwords?: PasswordsAuthorityPort;
    readonly videoProfile?: 1 | undefined;
  } = {},
) {
  const calls: [string, unknown][] = [];
  /** What went to Opensteer Apple Data instead, with the deadline it was given. */
  const appleDataCalls: [string, unknown, number][] = [];
  /** Each `plugins.mcp` call, and how often it was asked to stop. */
  const pluginCalls: { params: unknown; signal: AbortSignal | undefined; stops: number }[] = [];
  /** What the helper says when a plugin call is stopped. */
  const pluginStopAnswer = { stopped: true };
  const requestOptions = new Map<string, ComputerUseHelperRequestOptions | undefined>();
  const handlers = new Map<string, (params: unknown) => unknown>();
  const failures = new Map<string, unknown>();
  /** Delays the helper client's final admission check, as a slow handshake does. */
  const admissionGates = new Map<
    string,
    { entered: () => void; release: () => void; waiting: Promise<void> }
  >();
  /** Methods held open until the test releases them, to drive the races. */
  const gates = new Map<string, { release: () => void; waiting: Promise<void> }>();
  const eventListeners = new Set<(event: ComputerUseHelperEvent) => void>();
  const disconnectListeners = new Set<() => void>();
  let readinessProbes = 0;
  const readinessOptions: ComputerUseHelperRequestOptions[] = [];
  // Desktop main's clock, still unless a test moves it, so deadlines are exact.
  const clock = { at: 1_000 };

  const helper: ComputerUseBridgeHelperPort = {
    ...(options.ownerInputVersion === 2 ? { ownerInputVersion: () => 2 as const } : {}),
    videoProfile: () => options.videoProfile,
    onDisconnect: (listener) => {
      disconnectListeners.add(listener);
      return () => disconnectListeners.delete(listener);
    },
    onEvent: (listener) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    readinessPermissions: async (options) => {
      readinessProbes += 1;
      readinessOptions.push(options);
      return { accessibility: "denied", screenRecording: "denied" };
    },
    request: async (method: ComputerUseHelperMethod, params: unknown, options) => {
      const admissionGate = admissionGates.get(method);
      admissionGate?.entered();
      await admissionGate?.waiting;
      if (options?.admitted && !options.admitted()) {
        throw new ComputerUseHelperFailure(
          "stopped-by-user",
          "Agents were stopped on this Mac from the Opensteer menu bar.",
        );
      }
      if (method === "session.close") ComputerUseSessionParamsSchema.parse(params);
      calls.push([method, params]);
      requestOptions.set(method, options);
      await gates.get(method)?.waiting;
      const failure = failures.get(method);
      if (failure) {
        options?.onWireSettled?.();
        throw failure;
      }
      options?.onWireSettled?.();
      const defaultResult =
        method === "session.close" &&
        (params as { readonly requireSecureRelock?: true }).requireSecureRelock === true
          ? { cleanupConfirmed: true as const }
          : {};
      return (handlers.get(method)?.(params) ?? defaultResult) as never;
    },
  };
  const appleData: AppleDataBridgePort = {
    readinessDataGrants: async (options) => {
      readinessProbes += 1;
      readinessOptions.push(options);
      return {
        automation: "unknown",
        calendars: "requestable",
        contacts: "granted",
        "full-disk-access": "denied",
        reminders: "denied",
      };
    },
    request: async (method, params, requested) => {
      appleDataCalls.push([method, params, requested.deadline]);
      await gates.get(method)?.waiting;
      const failure = failures.get(method);
      if (failure) throw failure;
      return handlers.get(method)?.(params) ?? {};
    },
    pluginCall: (params, requested) => {
      const call = { params, signal: requested.signal, stops: 0 };
      pluginCalls.push(call);
      return {
        answer: appleData.request("plugins.mcp", params, requested),
        stop: async () => {
          call.stops += 1;
          return pluginStopAnswer.stopped;
        },
      };
    },
  };
  const ownership = new ComputerUseSessionOwnership();
  const cleanupCoordinator = new ComputerUseSessionCleanupCoordinator({
    helper,
    now: () => clock.at,
    ownership,
  });
  const permissionRequired = vi.fn();
  const servers: ComputerUseBridgeServer[] = [];
  const clients: WebSocket[] = [];
  let closedSockets = 0;
  const createBridge = () => {
    const server = new ComputerUseBridgeServer({
      cleanup: cleanupCoordinator,
      ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
      ...(options.passwords ? { passwords: options.passwords } : {}),
      macSession: options.macSession,
      appleData,
      helper,
      ...(options.lockedUsePort
        ? { lockedUse: options.lockedUsePort }
        : options.lockedUseReady
          ? { lockedUse: { console: () => lockedUseConsole } }
          : {}),
      ...(options.iphone ? { iphone: options.iphone } : {}),
      now: () => clock.at,
      onDataPermissionRequired: permissionRequired,
      ownership,
    });
    servers.push(server);
    return server;
  };
  const startBridge = async () => {
    const server = createBridge();
    const url = await server.start();
    return { server, url };
  };
  const firstBridge = await startBridge();
  cleanups.push(async () => {
    for (const gate of admissionGates.values()) gate.release();
    for (const gate of gates.values()) gate.release();
    for (const client of clients) client.close();
    for (const server of servers.reverse()) await server.close();
    cleanupCoordinator.dispose();
  });
  const connect = async (
    url: URL,
    token: string | null,
    ownerInputVersion?: number,
    videoProfile?: number,
    iphoneScreen?: boolean,
  ) => {
    const socket = new WebSocket(url, {
      headers: {
        ...(options.reportSession ? { "x-opensteer-mac-session": "1" } : {}),
        ...(iphoneScreen ? { "x-opensteer-iphone-screen": "1" } : {}),
        ...(videoProfile === undefined
          ? {}
          : { "x-opensteer-mac-video-profile": String(videoProfile) }),
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(ownerInputVersion === undefined
          ? {}
          : { "x-opensteer-mac-owner-input": String(ownerInputVersion) }),
      },
    });
    clients.push(socket);
    const events: unknown[] = [];
    const pending = new Map<number, (frame: unknown) => void>();
    socket.on("message", (data: Buffer) => {
      const frame: unknown = JSON.parse(data.toString("utf8"));
      const { id, kind } = frame as { id?: number; kind?: string };
      if (kind === "event") {
        events.push(frame);
        return;
      }
      if (typeof id === "number") pending.get(id)?.(frame);
    });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      socket.once("open", resolvePromise);
      socket.once("unexpected-response", (_request, response) =>
        rejectPromise(new Error(`upgrade refused: ${response.statusCode}`)),
      );
      socket.once("error", rejectPromise);
    });
    socket.once("close", () => {
      closedSockets += 1;
    });
    return {
      send: (frame: unknown) => socket.send(JSON.stringify(frame)),
      call: async (id: number, method: string, params: unknown, timeoutMs?: number) =>
        new Promise<unknown>((resolvePromise) => {
          pending.set(id, resolvePromise);
          socket.send(
            JSON.stringify({
              id,
              kind: "request",
              method,
              params,
              ...(timeoutMs === undefined ? {} : { timeoutMs }),
            }),
          );
        }),
      close: () => socket.close(),
      events,
    };
  };
  return {
    agentSessions: () => ownership.agentSessions(),
    appleDataCalls,
    pluginCalls,
    pluginStopAnswer,
    calls,
    closedSockets: () => closedSockets,
    connect: async (
      token: string | null,
      ownerInputVersion?: number,
      videoProfile?: number,
      iphoneScreen?: boolean,
    ) => await connect(firstBridge.url, token, ownerInputVersion, videoProfile, iphoneScreen),
    /** A bridge on the same helper that has not started. */
    createBridge,
    emit: (event: ComputerUseHelperEvent) => {
      for (const listener of eventListeners) listener(event);
    },
    fail: (method: string, error: unknown) => {
      if (error === null) failures.delete(method);
      else failures.set(method, error);
    },
    /** Delays final helper dispatch until the returned release is called. */
    holdAdmission: (method: string) => {
      let markEntered = (): void => undefined;
      let release = (): void => undefined;
      const entered = new Promise<void>((resolvePromise) => {
        markEntered = resolvePromise;
      });
      const waiting = new Promise<void>((resolvePromise) => {
        release = resolvePromise;
      });
      admissionGates.set(method, { entered: markEntered, release, waiting });
      return {
        entered,
        release: () => {
          admissionGates.delete(method);
          release();
        },
      };
    },
    /** Holds every later call to `method` until the returned function runs. */
    hold: (method: string) => {
      let release = (): void => undefined;
      const waiting = new Promise<void>((resolvePromise) => {
        release = resolvePromise;
      });
      gates.set(method, { release, waiting });
      return () => {
        gates.delete(method);
        release();
      };
    },
    /** The shared helper connection drops, as a transport failure would. */
    loseHelper: () => {
      for (const listener of Array.from(disconnectListeners)) listener();
    },
    clock,
    disposeCleanup: () => cleanupCoordinator.dispose(),
    options: (method: string) => requestOptions.get(method),
    permissionRequired,
    readinessOptions: () => [...readinessOptions],
    readinessProbes: () => readinessProbes,
    reply: (method: string, handler: (params: unknown) => unknown) => handlers.set(method, handler),

    server: firstBridge.server,
    startBridge: async () => {
      const bridge = await startBridge();
      return {
        connect: async (token: string | null) => await connect(bridge.url, token),
        token: bridge.server.token,
      };
    },
    token: firstBridge.server.token,
  };
}

it("waits for the worker's agent sessions to close before confirming its disconnect", async () => {
  const h = await bridgeHarness();
  const runner = await h.connect(h.token);
  const sessionId = sessionA;
  h.reply("session.open", openAnswer);
  await expect(
    runner.call(1, "session.open", { sessionId, threadTitle: null }),
  ).resolves.toMatchObject({
    result: { sessionId },
  });
  const confirmed = h.server.workerDisconnected().withinGrace;
  runner.close();
  await expect(confirmed).resolves.toBe(true);
  expect(h.calls).toContainEqual(["session.close", { sessionId }]);
});

it("fences both control and media upgrades before taking the worker drain snapshot", async () => {
  const h = await bridgeHarness();
  const drain = h.server.beginWorkerShutdown();

  await expect(h.connect(h.token)).rejects.toThrow(/upgrade refused: 409/);
  const mediaUrl = new URL(h.server.url);
  mediaUrl.pathname = `${mediaUrl.pathname}/display/${crypto.randomUUID()}`;
  const media = new WebSocket(mediaUrl, {
    headers: { authorization: `Bearer ${h.token}` },
  });
  await expect(
    new Promise<number>((resolvePromise, rejectPromise) => {
      media.once("unexpected-response", (_request, response) => {
        response.resume();
        resolvePromise(response.statusCode ?? 0);
      });
      media.once("error", rejectPromise);
    }),
  ).resolves.toBe(409);
  await expect(drain.withinGrace).resolves.toBe(true);
  await expect(drain.settled).resolves.toBe(true);
});

it("closes an existing control socket instead of accepting work after its worker is fenced", async () => {
  const h = await bridgeHarness();
  const runner = await h.connect(h.token);
  const drain = h.server.beginWorkerShutdown();

  runner.send({
    id: 1,
    kind: "request",
    method: "session.open",
    params: { sessionId: sessionA, threadTitle: null },
  });
  await vi.waitFor(() => expect(h.closedSockets()).toBe(1));
  expect(h.calls).toEqual([]);
  await expect(drain.settled).resolves.toBe(true);
});

it("rechecks the exact worker epoch at final helper dispatch", async () => {
  const h = await bridgeHarness();
  const runner = await h.connect(h.token);
  const admission = h.holdAdmission("session.open");
  const opening = runner.call(1, "session.open", {
    sessionId: sessionA,
    threadTitle: null,
  });
  await admission.entered;

  const drain = h.server.beginWorkerShutdown();
  admission.release();
  await expect(opening).resolves.toMatchObject({
    error: { code: "unsupported", message: expect.stringContaining("stopping") },
  });
  expect(h.calls).toEqual([]);
  runner.close();
  await expect(drain.settled).resolves.toBe(true);
});

it("does not resume a kept bridge until its exact worker cleanup settles", async () => {
  const h = await bridgeHarness();
  const runner = await h.connect(h.token);
  h.reply("session.open", openAnswer);
  await runner.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
  h.fail(
    "session.close",
    new ComputerUseHelperFailure("failed", "Secure cleanup is still pending."),
  );

  const drain = h.server.beginWorkerShutdown();
  runner.close();
  const closes = () => h.calls.filter(([method]) => method === "session.close").length;
  await vi.waitFor(() => expect(closes()).toBe(1));
  const resumed = vi.fn();
  const resuming = h.server.resumeWorker().then(resumed);
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  expect(resumed).not.toHaveBeenCalled();

  h.fail("session.close", null);
  await vi.waitFor(() => expect(closes()).toBe(2), { timeout: 3_000 });
  await expect(drain.settled).resolves.toBe(true);
  await resuming;
  const replacement = await h.connect(h.token);
  await expect(
    replacement.call(2, "session.open", { sessionId: sessionA, threadTitle: null }),
  ).resolves.toMatchObject({ id: 2, result: { sessionId: sessionA } });
});

it("does not confirm worker disconnect while explicit-close reconciliation is outstanding", async () => {
  const h = await bridgeHarness();
  const runner = await h.connect(h.token);
  const sessionId = sessionA;
  h.reply("session.open", openAnswer);
  await runner.call(1, "session.open", { sessionId, threadTitle: null });
  h.fail(
    "session.close",
    new ComputerUseHelperFailure("failed", "The helper did not confirm cleanup."),
  );
  await expect(runner.call(2, "session.close", { sessionId })).resolves.toMatchObject({
    id: 2,
    error: { code: "failed" },
  });

  const confirmed = vi.fn();
  const drained = h.server.workerDisconnected().withinGrace.then(confirmed);
  runner.close();
  await vi.waitFor(() => expect(h.closedSockets()).toBe(1));
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  expect(confirmed).not.toHaveBeenCalled();

  // Transport loss is not secure confirmation. Reconciliation on the next
  // authenticated socket remains part of this worker's drain.
  h.loseHelper();
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  expect(confirmed).not.toHaveBeenCalled();
  h.fail("session.close", null);
  const closes = () => h.calls.filter(([method]) => method === "session.close").length;
  await vi.waitFor(() => expect(closes()).toBe(2), { timeout: 3_000 });
  await drained;
  expect(confirmed).toHaveBeenCalledWith(true);
});

it("keeps a native stopped-session relock in the worker drain until retry confirms it", async () => {
  const h = await bridgeHarness();
  const runner = await h.connect(h.token);
  h.reply("session.open", openAnswer);
  await runner.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
  h.fail(
    "session.close",
    new ComputerUseHelperFailure("failed", "Secure relock is still pending."),
  );

  h.emit({
    event: "session.stopped",
    params: { cleanupPending: true, lockedUseConsole, reason: "user", sessionId: sessionA },
  });
  await vi.waitFor(() =>
    expect(runner.events).toContainEqual({
      event: "session.stopped",
      kind: "event",
      params: { cleanupPending: true, lockedUseConsole, reason: "user", sessionId: sessionA },
    }),
  );
  const closes = () => h.calls.filter(([method]) => method === "session.close").length;
  await vi.waitFor(() => expect(closes()).toBe(1));

  const confirmed = vi.fn();
  const drained = h.server.workerDisconnected().withinGrace.then(confirmed);
  runner.close();
  await vi.waitFor(() => expect(h.closedSockets()).toBe(1));
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  expect(confirmed).not.toHaveBeenCalled();

  h.fail("session.close", null);
  await vi.waitFor(() => expect(closes()).toBe(2), { timeout: 3_000 });
  await drained;
  expect(confirmed).toHaveBeenCalledWith(true);
});

it("requires a native secure-cleanup receipt before settling a stopped-session drain", async () => {
  const h = await bridgeHarness();
  const runner = await h.connect(h.token);
  h.reply("session.open", openAnswer);
  await runner.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
  h.reply("session.close", () => ({}));

  h.emit({
    event: "session.stopped",
    params: { cleanupPending: true, lockedUseConsole, reason: "user", sessionId: sessionA },
  });
  const closes = () => h.calls.filter(([method]) => method === "session.close");
  await vi.waitFor(() => expect(closes()).toHaveLength(1));
  expect(closes()[0]).toEqual([
    "session.close",
    { cleanupVersion: 1, requireSecureRelock: true, lockedUseConsole, sessionId: sessionA },
  ]);

  const confirmed = vi.fn();
  const drained = h.server.workerDisconnected().withinGrace.then(confirmed);
  runner.close();
  await vi.waitFor(() => expect(h.closedSockets()).toBe(1));
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  expect(confirmed).not.toHaveBeenCalled();

  h.reply("session.close", () => ({ cleanupConfirmed: true }));
  await vi.waitFor(() => expect(closes()).toHaveLength(2), { timeout: 3_000 });
  await drained;
  expect(confirmed).toHaveBeenCalledWith(true);
});

it("settles a pending secure-cleanup drain as unconfirmed when its coordinator disposes", async () => {
  const h = await bridgeHarness();
  const runner = await h.connect(h.token);
  h.reply("session.open", openAnswer);
  await runner.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
  h.fail(
    "session.close",
    new ComputerUseHelperFailure("failed", "Secure relock is still pending."),
  );
  h.emit({
    event: "session.stopped",
    params: { cleanupPending: true, lockedUseConsole, reason: "user", sessionId: sessionA },
  });
  await vi.waitFor(() =>
    expect(h.calls).toContainEqual([
      "session.close",
      { cleanupVersion: 1, requireSecureRelock: true, lockedUseConsole, sessionId: sessionA },
    ]),
  );

  const confirmed = vi.fn();
  const drained = h.server.workerDisconnected().withinGrace.then(confirmed);
  runner.close();
  await vi.waitFor(() => expect(h.closedSockets()).toBe(1));
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  expect(confirmed).not.toHaveBeenCalled();

  h.disposeCleanup();
  await drained;
  expect(confirmed).toHaveBeenCalledWith(false);
});

it("keeps failed-open relock cleanup in the worker drain until retry confirms it", async () => {
  const h = await bridgeHarness();
  const runner = await h.connect(h.token);
  h.fail(
    "session.open",
    new ComputerUseHelperFailure("failed", "Secure relock is still pending.", {
      cleanupPending: true,
      lockedUseConsole,
    }),
  );
  h.fail(
    "session.close",
    new ComputerUseHelperFailure("failed", "Secure relock is still pending."),
  );

  await expect(
    runner.call(1, "session.open", { sessionId: sessionA, threadTitle: null }),
  ).resolves.toMatchObject({ id: 1, error: { code: "failed" } });
  const closes = () => h.calls.filter(([method]) => method === "session.close").length;
  await vi.waitFor(() => expect(closes()).toBe(1));
  expect(h.agentSessions()).toEqual([]);

  const confirmed = vi.fn();
  const drained = h.server.workerDisconnected().withinGrace.then(confirmed);
  runner.close();
  await vi.waitFor(() => expect(h.closedSockets()).toBe(1));
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  expect(confirmed).not.toHaveBeenCalled();

  h.fail("session.close", null);
  await vi.waitFor(() => expect(closes()).toBe(2), { timeout: 3_000 });
  await drained;
  expect(confirmed).toHaveBeenCalledWith(true);
});

it.each(["retry", "transport-loss-then-retry"] as const)(
  "keeps a timed-out session operation in the worker drain until cleanup settles by %s",
  async (settlement) => {
    const h = await bridgeHarness({ graceMs: 5 });
    const runner = await h.connect(h.token);
    h.reply("session.open", openAnswer);
    await runner.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
    h.hold("session.observe");
    h.fail(
      "session.close",
      new ComputerUseHelperFailure("failed", "The helper did not confirm cleanup."),
    );

    const observing = runner.call(
      2,
      "session.observe",
      {
        app: notes,
        includeScreenshot: true,
        sessionId: sessionA,
        window: "window-1",
      },
      5,
    );
    await vi.waitFor(() => expect(h.options("session.observe")).toBeDefined());
    // Fence while the original request is still tracked. Its timeout will
    // register cleanup during the drain, which must be picked up by the
    // quiescent re-snapshot loop rather than escaping shutdown proof.
    const exactDrain = h.server.beginWorkerShutdown().settled;
    runner.close();
    await expect(observing).resolves.toMatchObject({ id: 2, error: { code: "failed" } });
    const closes = () => h.calls.filter(([method]) => method === "session.close").length;
    await vi.waitFor(() => expect(closes()).toBe(1));

    const confirmed = vi.fn();
    const drained = exactDrain.then(confirmed);
    await vi.waitFor(() => expect(h.closedSockets()).toBe(1));
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(confirmed).not.toHaveBeenCalled();

    if (settlement === "retry") {
      h.fail("session.close", null);
      await vi.waitFor(() => expect(closes()).toBe(2), { timeout: 3_000 });
    } else {
      h.loseHelper();
      await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
      expect(confirmed).not.toHaveBeenCalled();
      h.fail("session.close", null);
      await vi.waitFor(() => expect(closes()).toBe(2), { timeout: 3_000 });
    }
    await drained;
    expect(confirmed).toHaveBeenCalledWith(true);
  },
);

it("does not keep an interruption unconfirmed after its cleanup retry succeeds", async () => {
  const macSession = sessionSource("interactive");
  const h = await bridgeHarness({ macSession });
  const runner = await h.connect(h.token);
  h.reply("session.open", openAnswer);
  await runner.call(1, "session.open", { sessionId: sessionA, threadTitle: null });
  h.fail(
    "session.close",
    new ComputerUseHelperFailure("failed", "The helper did not confirm cleanup."),
  );

  macSession.set("locked");
  const closes = () => h.calls.filter(([method]) => method === "session.close").length;
  await vi.waitFor(() => expect(closes()).toBe(1));
  const confirmed = vi.fn();
  const drained = h.server.workerDisconnected().withinGrace.then(confirmed);
  runner.close();
  await vi.waitFor(() => expect(h.closedSockets()).toBe(1));
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  expect(confirmed).not.toHaveBeenCalled();

  h.fail("session.close", null);
  await vi.waitFor(() => expect(closes()).toBe(2), { timeout: 3_000 });
  await drained;
  expect(confirmed).toHaveBeenCalledWith(true);
});

it.each([true, false])(
  "remembers prior connection cleanup (%s) across reconnects",
  async (firstResult) => {
    const close = vi.fn().mockResolvedValueOnce(firstResult).mockResolvedValue(true);
    const h = await bridgeHarness({ iphone: { connect: () => ({ request: vi.fn(), close }) } });
    const first = await h.connect(h.token, undefined, undefined, true);
    first.close();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    const next = await h.connect(h.token, undefined, undefined, true);
    const drain = h.server.beginWorkerShutdown();
    next.close();
    await expect(drain.settled).resolves.toBe(firstResult);
    expect(close).toHaveBeenCalledTimes(2);
  },
);

it("does not reopen a worker lifetime whose cleanup was unconfirmed", async () => {
  let closes = 0;
  const h = await bridgeHarness({
    iphone: {
      connect: () => ({
        request: vi.fn(),
        close: async () => ++closes !== 1,
      }),
    },
  });

  const first = await h.connect(h.token, undefined, undefined, true);
  const firstDrain = h.server.workerDisconnected().withinGrace;
  first.close();
  await expect(firstDrain).resolves.toBe(false);

  await expect(h.server.resumeWorker()).rejects.toThrow(/did not confirm cleanup/);
  await expect(h.connect(h.token, undefined, undefined, true)).rejects.toThrow(
    /upgrade refused: 409/,
  );
});

it.each([true, false])(
  "includes the iPhone close result (%s) in worker disconnect proof",
  async (success) => {
    const nativeClosed = Promise.withResolvers<boolean>();
    const close = vi.fn(() => nativeClosed.promise);
    const h = await bridgeHarness({
      iphone: {
        connect: () => ({ request: vi.fn(), close }),
      },
    });
    const runner = await h.connect(h.token, undefined, undefined, true);
    const confirmed = vi.fn();
    const drained = h.server.workerDisconnected().withinGrace.then(confirmed);
    runner.close();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(confirmed).not.toHaveBeenCalled();
    nativeClosed.resolve(success);
    await drained;
    expect(confirmed).toHaveBeenCalledWith(success);
    await expect(h.server.workerDisconnected().withinGrace).resolves.toBe(success);
  },
);

it.each([true, false])(
  "keeps the old worker fenced until its exact close result (%s)",
  async (confirmed) => {
    const closed = Promise.withResolvers<boolean>();
    const close = vi.fn(() => closed.promise);
    const h = await bridgeHarness({
      iphone: { connect: () => ({ request: vi.fn(), close }) },
    });
    const first = await h.connect(h.token, undefined, undefined, true);
    const receipt = h.server.workerDisconnected();
    expect(h.server.workerDisconnected()).toBe(receipt);
    first.close();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    await expect(h.connect(h.token)).rejects.toThrow(/409/u);
    const restart = h.server.resumeWorker();
    closed.resolve(confirmed);
    if (confirmed) {
      await restart;
      const next = await h.connect(h.token);
      expect(h.server.workerDisconnected()).not.toBe(receipt);
      next.close();
    } else {
      await expect(restart).rejects.toThrow("did not confirm cleanup");
      await expect(h.connect(h.token)).rejects.toThrow(/409/u);
    }
  },
);

it("requires iPhone opt-in and fences slot and generation on the shared bridge", async () => {
  const phone = await iphoneFixture();
  cleanups.push(phone.cleanup);
  await phone.bind();
  const h = await bridgeHarness({ iphone: phone.service.forSlot(ownerA) });
  const legacy = await h.connect(h.token);
  const assignment = {
    deviceId: phone.deviceId,
    generation: 1,
    role: "screen",
    definitionId: "iphone-screen",
  };
  expect(await legacy.call(1, "iphone.targets", { assignments: [assignment] })).toMatchObject({
    error: { code: "unsupported" },
  });
  legacy.close();
  await vi.waitFor(() => expect(h.closedSockets()).toBe(1), { timeout: 2000 });
  const connected = await h.connect(h.token, undefined, undefined, true);
  expect(await connected.call(2, "iphone.targets", { assignments: [assignment] })).toMatchObject({
    result: { targets: [{ deviceId: phone.deviceId, driverGeneration: 1 }] },
  });
  expect(
    await connected.call(4, "iphone.observe", {
      deviceId: phone.deviceId,
      driverGeneration: 2,
      sessionId: "session",
      runId: "run",
      includeScreenshot: true,
    }),
  ).toMatchObject({ error: { code: "no-session" } });
  expect(h.calls).toEqual([]);
  connected.send({
    kind: "request",
    id: 5,
    method: "iphone.targets",
    params: { ...ownerB, assignments: [assignment] },
  });
  await vi.waitFor(() => expect(h.closedSockets()).toBe(2), { timeout: 1000 });
});

it.each(["deadline", "disconnect"])("aborts an iPhone observation on %s", async (interruption) => {
  const started = Promise.withResolvers<AbortSignal>();
  const harness = await bridgeHarness({
    graceMs: 20,
    iphone: {
      connect: () => ({
        async request(method, _params, { signal }) {
          if (method !== "iphone.observe" || !signal) throw new Error("No active observation.");
          started.resolve(signal);
          return new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
        close() {},
      }),
    },
  });
  const socket = await harness.connect(harness.token, undefined, undefined, true);
  const response = socket.call(
    1,
    "iphone.observe",
    {
      deviceId: createId("device"),
      driverGeneration: 1,
      sessionId: "session",
      runId: "run",
      includeScreenshot: true,
    },
    interruption === "deadline" ? 100 : 10_000,
  );
  const signal = await started.promise;
  if (interruption === "deadline") {
    expect(await response).toMatchObject({
      error: { code: "failed", message: "The iPhone did not answer in time." },
    });
  } else {
    socket.close();
  }
  await vi.waitFor(() => expect(signal.aborted).toBe(true));
});

it("reports a late iPhone close as unknown without sending another close", async () => {
  const methods: string[] = [];
  const harness = await bridgeHarness({
    graceMs: 20,
    iphone: {
      connect: () => ({
        async request(method, _params, { signal }) {
          methods.push(method);
          return new Promise<never>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
        close() {},
      }),
    },
  });
  const socket = await harness.connect(harness.token, undefined, undefined, true);
  await expect(
    socket.call(
      1,
      "iphone.session.close",
      { deviceId: createId("device"), driverGeneration: 1, sessionId: "session", runId: "run" },
      100,
    ),
  ).resolves.toMatchObject({ error: { code: "outcome-unknown" } });
  expect(methods).toEqual(["iphone.session.close"]);
});

it.skipIf(process.platform === "win32")(
  "relays split and coalesced iPhone Unix frames, returns credit, and tears down on an oversize header",
  async () => {
    const dir = await mkdtemp("/tmp/opensteer-iphone-");
    const socketPath = `${dir}/media.sock`;
    const native = createUnixServer();
    native.listen(socketPath);
    await once(native, "listening");
    const stop = vi.fn();
    const abort = new AbortController();
    const token = randomUUID();
    let taken = false;
    const h = await bridgeHarness({
      iphone: {
        connect() {
          throw new Error("No control RPC expected.");
        },
        claimMediaAttachment(value) {
          if (taken || value !== token) return;
          taken = true;
          return { socketPath, signal: abort.signal, close: stop };
        },
      },
    });
    const address = h.server.url;
    const mediaUrl = new URL(address);
    mediaUrl.pathname += `/display/${token}`;
    const client = new WebSocket(mediaUrl, { headers: { authorization: `Bearer ${h.token}` } });
    let unix: Socket | undefined;
    try {
      const [connected] = await once(native, "connection");
      unix = connected as Socket;
      if (client.readyState !== WebSocket.OPEN) await once(client, "open");
      const streamId = DisplayStreamIdSchema.parse(`dsp_${randomUUID()}`);
      const frame = (sequence: number) => {
        const bytes = encodeDisplayMediaFrame(
          {
            streamId,
            sequence,
            generation: 1,
            ptsUs: sequence,
            key: false,
            width: 100,
            height: 200,
          },
          Uint8Array.from([0, 0, 0, 1, 0x41]),
        );
        const framed = Buffer.alloc(5 + bytes.length);
        framed[0] = 0x01;
        framed.writeUInt32BE(bytes.length, 1);
        framed.set(bytes, 5);
        return { framed, bytes: Buffer.from(bytes) };
      };
      const first = frame(0);
      const second = frame(1);
      const received: unknown[][] = [];
      client.on("message", (...args) => received.push(args));
      unix.write(first.framed.subarray(0, 3));
      unix.write(first.framed.subarray(3, 9));
      unix.write(Buffer.concat([first.framed.subarray(9), second.framed]));
      await vi.waitFor(() =>
        expect(received).toEqual([
          [first.bytes, true],
          [second.bytes, true],
        ]),
      );

      const credit = once(unix, "data");
      const ack = JSON.stringify({ type: "display.ack", sequence: 1 });
      client.send(ack);
      const [bytes] = await credit;
      expect(bytes[0]).toBe(0x02);
      expect(bytes.readUInt32BE(1)).toBe(Buffer.byteLength(ack));
      expect(bytes.subarray(5).toString("utf8")).toBe(ack);

      const closed = Promise.all([once(client, "close"), once(unix, "close")]);
      const oversized = Buffer.alloc(5, 0x01);
      oversized.writeUInt32BE(displayMaxEnvelopeBytes + 1, 1);
      unix.write(oversized);
      await closed;
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      client.terminate();
      unix?.destroy();
      await new Promise<void>((resolve) => native.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
