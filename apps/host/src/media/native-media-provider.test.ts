import { randomUUID } from "node:crypto";
import { createId, OpensteerError } from "@opensteer/core";
import type { MediaDisplaySource } from "@opensteer/media";
import { displayFirstFrameTimeoutMs } from "@opensteer/protocol";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceAccessRefusal } from "../administration/device-access.js";
import { fakeNativeMedia, windowId } from "./native-media-provider.test-support.js";

describe("NativeMediaProvider", () => {
  const fixtures: ReturnType<typeof fakeNativeMedia>[] = [];
  const setup = () => {
    const fixture = fakeNativeMedia();
    fixtures.push(fixture);
    return fixture;
  };
  afterEach(() => {
    for (const { provider } of fixtures.splice(0)) provider.close();
  });

  it("shares the exact binding across tab, task session, and authorized owner view", async () => {
    const f = setup();
    const a = f.makeTab(windowId());
    f.current(a.windowId);
    const tab = { kind: "tab", tabId: a.id } as const;
    const [one, two] = await Promise.all([f.authorize(tab), f.authorize(tab)]);
    expect(one).toMatchObject({ allowed: true, producerId: `${f.fence.runnerId}:integrations` });
    if (!one.allowed || !two.allowed) throw new Error("Missing tab authorization");
    expect(two.targetKey).toBe(one.targetKey);
    expect(f.resolveDisplay).toHaveBeenCalledExactlyOnceWith(
      f.computerId,
      f.task,
      expect.any(Number),
      a.windowId,
    );
    const watch = await f.authorize(f.task);
    const owner = await f.authorize(f.owner);
    expect(watch).toMatchObject({ allowed: true, targetKey: one.targetKey });
    expect(owner).toMatchObject({ allowed: true, targetKey: one.targetKey });
    expect(f.authorizeDisplay).toHaveBeenCalledWith(f.task.sessionId, f.ownerId, f.task.appKey);
    expect(f.authorizeOwner).toHaveBeenCalledExactlyOnceWith(f.owner, f.ownerId);
    await f.attach(one, 1);
    await f.attach(owner, 1, { start: false });
    expect(f.starts()).toHaveLength(1);
    expect(f.provider.capture(one.targetKey)).toMatchObject({
      streamId: f.starts()[0]!.streamId,
      generation: null,
      sources: [f.task, f.owner],
    });
    expect(f.messages.at(-1)).toMatchObject({
      type: "host.integrations.media.demand",
      sources: [f.task, f.owner],
    });
  });

  it("publishes the exact target's capture incarnation, sources, and picture generation", async () => {
    const f = setup();
    const a = f.makeTab(windowId());
    f.current(a.windowId);
    const auth = await f.authorize(f.task);
    const target = await f.provider.resolve({
      ownerId: f.ownerId,
      runnerId: f.computerId,
      source: f.task,
    });
    expect(target).toEqual({
      targetKey: auth.allowed ? auth.targetKey : undefined,
      runnerId: f.computerId,
      fence: f.fence,
      target: { kind: "mac-window", bindingId: expect.any(String) },
    });
    if (!target) throw new Error("Missing capture target");
    expect(f.provider.capture(target.targetKey)).toBeNull();
    const changed = vi.fn();
    const unsubscribe = f.provider.subscribe(changed);
    const membership = await f.attach(auth, 1);
    expect(changed).toHaveBeenCalledExactlyOnceWith(target.targetKey);
    const stream = {
      stream: 1,
      targetKey: target.targetKey,
      target: { kind: "display", source: f.task },
    } as const;
    f.provider.onProducerState(stream, { state: "live", epoch: 1 });
    expect(f.provider.capture(target.targetKey)).toEqual({
      ...target,
      streamId: f.starts()[0]!.streamId,
      sources: [f.task],
      generation: 1,
    });
    expect(changed).toHaveBeenCalledTimes(2);
    unsubscribe();
    membership.detach();
    expect(f.provider.capture(target.targetKey)).toBeNull();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("answers foreign and closed tabs with the missing-tab refusal", async () => {
    const f = setup();
    const foreign = f.makeTab(windowId(), createId("user"));
    const closed = f.makeTab(windowId());
    closed.closedAt = new Date();
    const expected = await f.authorize({ kind: "tab", tabId: createId("tab") });
    expect(expected).toMatchObject({ allowed: false, reason: "Display not found" });
    expect(await f.authorize({ kind: "tab", tabId: foreign.id })).toEqual(expected);
    expect(await f.authorize({ kind: "tab", tabId: closed.id })).toEqual(expected);
    expect(await f.authorize(f.task, createId("user"))).toEqual(expected);
    expect(await f.authorize(f.owner, createId("user"))).toEqual(expected);
    expect(f.resolveDisplay).not.toHaveBeenCalled();
  });

  it("closes the old tab retryably when its task moves and resolves the new window", async () => {
    const f = setup();
    const a = f.makeTab(windowId());
    const b = f.makeTab(windowId());
    f.current(a.windowId);
    const aAuth = await f.authorize({ kind: "tab", tabId: a.id });
    const aSubscription = await f.attach(aAuth, 1);
    f.current(b.windowId);
    f.provider.sourcesChanged();
    await vi.waitFor(() =>
      expect(aSubscription.close).toHaveBeenCalledWith("window-not-current", 1013),
    );
    expect(await f.authorize({ kind: "tab", tabId: a.id })).toMatchObject({
      allowed: true,
      state: "asleep",
      producerId: null,
    });
    const bAuth = await f.authorize({ kind: "tab", tabId: b.id });
    expect(bAuth).toMatchObject({ allowed: true, state: "starting" });
    expect(f.resolveDisplay).toHaveBeenLastCalledWith(
      f.computerId,
      f.task,
      expect.any(Number),
      b.windowId,
    );
  });

  it("retains a warm slot until stopped and then starts one waiting capture", async () => {
    const f = setup();
    const a = f.makeTab(windowId());
    const b = f.makeTab(windowId());
    const c = f.makeTab(windowId());
    // Keep A warm under its owner-view witness, while its task starts on B.
    f.current(a.windowId);
    const authA = await f.authorize(f.owner);
    const warm = await f.attach(authA, 1);
    warm.detach();
    await vi.waitFor(() =>
      expect(f.messages.at(-1)).toMatchObject({
        type: "host.integrations.media.demand",
        sources: [],
        warm: { durationMs: expect.any(Number) },
      }),
    );
    const first = f.starts()[0]!;
    f.current(b.windowId);
    await f.attach(await f.authorize({ kind: "tab", tabId: b.id }), 2);
    f.current(c.windowId);
    const waiting = f.attach(await f.authorize({ kind: "tab", tabId: c.id }), 3);
    await vi.waitFor(() =>
      expect(f.messages.at(-1)).toMatchObject({
        type: "host.integrations.media.stop",
        streamId: first.streamId,
      }),
    );
    const receipt = {
      ...f.fence,
      type: "runner.integrations.media.stopped" as const,
      streamId: first.streamId,
    };
    f.provider.handleEvent(f.computerId, { ...receipt, connectionGeneration: 2 });
    expect(f.starts()).toHaveLength(2);
    f.provider.handleEvent(f.computerId, receipt);
    await waiting;
    expect(f.starts().map(({ stream }) => stream)).toEqual([1, 2, 3]);
  });

  it("drains the old capture on a same-boot reconnect before starting again", async () => {
    const f = setup();
    const tab = f.makeTab(windowId());
    f.current(tab.windowId);
    await f.attach(await f.authorize(f.task), 1);
    const first = f.starts()[0]!;
    f.disconnect();
    const newFence = f.reconnect();
    expect(f.messages.some(({ type }) => type === "host.integrations.media.stop")).toBe(false);
    f.provider.uplinkRequested(newFence);
    expect(f.messages.at(-1)).toMatchObject({
      type: "host.integrations.media.stop",
      connectionGeneration: 2,
      streamId: first.streamId,
    });
    const waiting = f.attach(await f.authorize(f.task), 2);
    f.provider.handleEvent(f.computerId, {
      ...f.fence,
      type: "runner.integrations.media.stopped",
      streamId: first.streamId,
    });
    expect(f.starts()).toHaveLength(1);
    f.provider.handleEvent(f.computerId, {
      ...newFence,
      type: "runner.integrations.media.stopped",
      streamId: first.streamId,
    });
    await waiting;
    expect(f.starts()).toHaveLength(2);
    expect(f.starts()[1]!.streamId).not.toBe(first.streamId);
  });

  it.each([
    { stopDelayMs: 2_500, reason: "replacement starts" },
    { stopDelayMs: null, reason: "capture-timeout" },
  ])(
    "gives a returning owner the picture deadline while a warm capture drains ($reason)",
    async ({ stopDelayMs }) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const f = setup();
      f.current(f.makeTab(windowId()).windowId);
      try {
        const auth = await f.authorize(f.owner);
        if (!auth.allowed) throw new Error("Missing owner view authorization");
        const warm = await f.attach(auth, 1);
        const first = f.starts()[0]!;
        warm.detach();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.messages.at(-1)).toMatchObject({
          type: "host.integrations.media.demand",
          warm: { sources: [f.owner] },
        });
        f.provider.onProducerFailure(
          { stream: 1, targetKey: auth.targetKey, target: { kind: "display", source: f.owner } },
          "encoder-failed",
          true,
        );

        const settled = vi.fn();
        const waiting = f.attach(await f.authorize(f.owner), 2).then(settled, settled);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(settled).not.toHaveBeenCalled();
        expect(f.endDisplaySource).not.toHaveBeenCalled();
        expect(f.starts()).toHaveLength(1);

        if (stopDelayMs === null) {
          await vi.advanceTimersByTimeAsync(displayFirstFrameTimeoutMs - 2_000);
          await waiting;
          expect(settled).toHaveBeenCalledExactlyOnceWith(new Error("capture-timeout"));
          expect(f.endDisplaySource).toHaveBeenCalledExactlyOnceWith(
            f.owner,
            f.computerId,
            "capture-timeout",
          );
        } else {
          await vi.advanceTimersByTimeAsync(stopDelayMs - 2_000);
          f.provider.handleEvent(f.computerId, {
            ...f.fence,
            type: "runner.integrations.media.stopped",
            streamId: first.streamId,
            reason: "encoder-failed",
          });
          await waiting;
          expect(f.starts()[1]).toMatchObject({
            stream: 2,
            timeoutMs: displayFirstFrameTimeoutMs - stopDelayMs,
          });
          expect(f.starts()[1]!.streamId).not.toBe(first.streamId);
          expect(f.endDisplaySource).not.toHaveBeenCalled();
        }
      } finally {
        f.provider.close();
        vi.useRealTimers();
      }
    },
  );

  it("closes only the aliases of the changed provider source", async () => {
    const f = setup();
    const tab = f.makeTab(windowId());
    f.current(tab.windowId);
    const a = await f.attach(await f.authorize({ kind: "tab", tabId: tab.id }), 1);
    const b = await f.attach(await f.authorize(f.task), 1, { start: false });
    const c = await f.attach(await f.authorize(f.owner), 1, { start: false });
    f.provider.handleEvent(f.computerId, {
      ...f.fence,
      type: "runner.integrations.display.source-changed",
      streamId: f.starts()[0]!.streamId,
      source: f.task,
    });
    expect(a.close).toHaveBeenCalledExactlyOnceWith("window-not-current", 1013);
    expect(b.close).toHaveBeenCalledExactlyOnceWith("window-not-current", 1013);
    expect(c.close).not.toHaveBeenCalled();
    expect(f.messages.at(-1)).toMatchObject({
      type: "host.integrations.media.demand",
      sources: [f.owner],
    });
  });

  it("ends an owner view's picture with the view, and the capture keeps serving its other sources", async () => {
    const f = setup();
    const tab = f.makeTab(windowId());
    f.current(tab.windowId);
    const watch = await f.attach(await f.authorize(f.task), 1);
    const owner = await f.attach(await f.authorize(f.owner), 1, { start: false });
    const before = f.messages.length;
    // As the view service reports any end of a generation: closed, expired, revoked, or its
    // Mac restarting (Stop), when every app opens the view's next generation itself.
    f.provider.endOwnerView(f.owner, "disconnected");
    expect(owner.close).toHaveBeenCalledExactlyOnceWith("disconnected", 1000);
    expect(watch.close).not.toHaveBeenCalled();
    expect(f.messages.slice(before)).toContainEqual(
      expect.objectContaining({ type: "host.integrations.media.demand", sources: [f.task] }),
    );
    expect(f.messages.slice(before)).not.toContainEqual(
      expect.objectContaining({ type: "host.integrations.media.stop" }),
    );
  });

  it("ends owner views for resolve, capacity and capture failures while preserving route-loss handling", async () => {
    const f = setup();
    const a = f.makeTab(windowId());
    const b = f.makeTab(windowId());
    const c = f.makeTab(windowId());
    f.current(a.windowId);
    f.resolveDisplay.mockResolvedValueOnce({ target: null, reason: "target-unavailable" });
    expect(await f.authorize(f.owner)).toMatchObject({ allowed: false });
    expect(f.endDisplaySource).toHaveBeenLastCalledWith(
      f.owner,
      f.computerId,
      "target-unavailable",
    );

    const aAuth = await f.authorize(f.owner);
    await f.attach(aAuth, 1);
    f.current(b.windowId);
    await f.attach(await f.authorize({ kind: "tab", tabId: b.id }), 2);
    f.current(c.windowId);
    await expect(f.attach(await f.authorize(f.owner), 3)).rejects.toThrow("capacity");
    expect(f.endDisplaySource).toHaveBeenLastCalledWith(f.owner, f.computerId, "capacity");

    if (!aAuth.allowed) throw new Error("Missing owner view authorization");
    const stream = {
      stream: 1,
      targetKey: aAuth.targetKey,
      target: { kind: "display", source: f.owner },
    } as const;
    f.provider.onProducerState(stream, { state: "live", epoch: 1 });
    f.provider.onProducerState(stream, { state: "failed", epoch: 1, reason: "encoder-failed" });
    expect(f.provider.capture(aAuth.targetKey)?.generation).toBeNull();
    f.provider.onProducerFailure(stream, "encoder-failed");
    expect(f.endDisplaySource).toHaveBeenLastCalledWith(f.owner, f.computerId, "encoder-failed");
    f.provider.onProducerFailure(stream, "window-closed");
    expect(f.endDisplaySource).toHaveBeenLastCalledWith(f.owner, f.computerId, "window-closed");

    f.endDisplaySource.mockClear();
    f.disconnect();
    f.provider.onProducerFailure(stream, "sharing-stopped");
    expect(f.endDisplaySource).not.toHaveBeenCalled();
  });

  it("refuses an excess owner source without disturbing the live capture", async () => {
    const f = setup();
    const tab = f.makeTab(windowId());
    f.current(tab.windowId);
    const first = await f.authorize(f.owner);
    if (!first.allowed) throw new Error("Missing owner view authorization");
    await f.attach(first, 1);
    for (let index = 1; index < 8; index++) {
      const source = { kind: "owner-view", viewId: `cvw_${randomUUID()}`, generation: 1 } as const;
      await f.attach(await f.authorize(source), 1, { start: false });
    }
    const extra = { kind: "owner-view", viewId: `cvw_${randomUUID()}`, generation: 1 } as const;
    const rejected = await f.attach(await f.authorize(extra), 1, { start: false });
    expect(rejected.close).toHaveBeenCalledExactlyOnceWith("capacity", 1013);
    expect(f.endDisplaySource).toHaveBeenCalledExactlyOnceWith(extra, f.computerId, "capacity");
    expect(f.provider.capture(first.targetKey)?.sources).toHaveLength(8);
  });

  it("releases a capture reported stopped before Home requested its stop", async () => {
    const f = setup();
    const a = f.makeTab(windowId());
    f.current(a.windowId);
    const auth = await f.authorize(f.owner);
    if (!auth.allowed) throw new Error("Missing owner view authorization");
    await f.attach(auth, 1);
    const first = f.starts()[0]!;
    f.provider.handleEvent(f.computerId, {
      ...f.fence,
      type: "runner.integrations.media.stopped",
      streamId: first.streamId,
    });
    expect(f.provider.capture(auth.targetKey)).toBeNull();
    expect(f.media.retireStream).toHaveBeenCalledExactlyOnceWith(1, "producer-lost");
    expect(f.messages.some(({ type }) => type === "host.integrations.media.stop")).toBe(false);
    expect(f.endDisplaySource).not.toHaveBeenCalled();
    await f.attach(await f.authorize(f.owner), 2);
    expect(f.starts()).toHaveLength(2);
  });

  it("associates Watch posters with the exact open window tab and purges upon protection", async () => {
    const f = setup();
    const tab = f.makeTab(windowId());
    const other = f.makeTab(windowId());
    f.current(tab.windowId);
    const auth = await f.authorize(f.task);
    if (!auth.allowed) throw new Error("Missing Watch authorization");
    await f.attach(auth, 1);
    const stream = {
      stream: 1,
      targetKey: auth.targetKey,
      target: { kind: "display", source: f.task },
    } as const;
    const payload = await sharp({
      create: { width: 6, height: 6, channels: 3, background: "black" },
    })
      .jpeg()
      .toBuffer();
    f.provider.onProducerState(stream, { state: "live", epoch: 1 });
    f.provider.onPoster({ ...stream, payload, width: 6, height: 6, documentId: null });
    expect(await f.provider.readStill(f.ownerId, other.id, undefined)).toBeNull();
    expect(await f.provider.readStill(f.ownerId, tab.id, undefined)).toMatchObject({
      width: 6,
      height: 6,
    });
    f.provider.onProducerState(stream, { state: "protected", epoch: 1, reason: "minimized" });
    expect(await f.provider.readStill(f.ownerId, tab.id, undefined)).toBeNull();
    expect(f.provider.capture(auth.targetKey)?.generation).toBeNull();
    f.provider.onProducerState(stream, { state: "live", epoch: 2 });
    f.provider.onPoster({ ...stream, payload, width: 6, height: 6, documentId: null });
    f.disconnect();
    expect(await f.provider.readStill(f.ownerId, tab.id, undefined)).toBeNull();
    expect(f.provider.capture(auth.targetKey)).toBeNull();
  });

  it("re-checks a live alias's authority and exact target without resolving its window again", async () => {
    const f = setup();
    const a = f.makeTab(windowId());
    f.current(a.windowId);
    const tab = { kind: "tab", tabId: a.id } as const;
    const auth = await f.authorize(tab);
    if (!auth.allowed) throw new Error("Missing tab authorization");
    await f.attach(auth, 1);
    await f.attach(await f.authorize(f.owner), 1, { start: false });
    await keepPoster(f, auth.targetKey, 1);
    // A helper that would now time out or refuse is never asked by a re-check.
    f.resolveDisplay.mockClear();
    f.resolveDisplay.mockRejectedValue(new Error("display.resolve timed out"));
    const recheck = (source: MediaDisplaySource) =>
      f.provider.authorizeViewer({
        userId: f.ownerId,
        authSessionId: "person",
        mode: "watch",
        target: { kind: "display", source },
        reauthorize: true,
        currentTargetKey: auth.targetKey,
      });
    for (const source of [tab, f.task, f.owner])
      expect(await recheck(source)).toMatchObject({ allowed: true, targetKey: auth.targetKey });
    expect(f.resolveDisplay).not.toHaveBeenCalled();
    expect(f.endDisplaySource).not.toHaveBeenCalled();
    expect(await f.provider.readStill(f.ownerId, a.id, undefined)).toMatchObject({ width: 6 });

    // A real authority refusal still ends the alias for good.
    f.authorizeDisplay.mockRejectedValueOnce(new Error("Grant revoked"));
    expect(await recheck(f.task)).toMatchObject({ allowed: false, code: 4003 });
    f.authorizeOwner.mockRejectedValueOnce(new Error("View ended"));
    expect(await recheck(f.owner)).toMatchObject({ allowed: false, code: 4003 });

    // The tab's task moved to another window: asleep under another target, so the live alias
    // ends retryably.
    f.current(f.makeTab(windowId()).windowId);
    const switched = await recheck(tab);
    expect(switched).toMatchObject({
      allowed: true,
      producerId: null,
      state: "asleep",
      reason: "no-current-session",
    });
    expect(switched.allowed && switched.targetKey).not.toBe(auth.targetKey);
    expect(f.resolveDisplay).not.toHaveBeenCalled();
    expect(f.endDisplaySource).not.toHaveBeenCalled();
  });

  it("keeps a window's still past a normal capture end and purges it when the producer is lost", async () => {
    const f = setup();
    const a = f.makeTab(windowId());
    f.current(a.windowId);
    const auth = await f.authorize({ kind: "tab", tabId: a.id });
    if (!auth.allowed) throw new Error("Missing tab authorization");
    const viewer = await f.attach(auth, 1);
    await keepPoster(f, auth.targetKey, 1);
    f.current(null);
    viewer.detach();
    await vi.waitFor(() =>
      expect(f.media.retireStream).toHaveBeenCalledExactlyOnceWith(1, "no-viewers"),
    );
    expect(await f.provider.readStill(f.ownerId, a.id, undefined)).toMatchObject({ width: 6 });
    f.disconnect();
    expect(await f.stills.read(a.id, undefined)).toBeNull();

    const g = setup();
    const b = g.makeTab(windowId());
    g.current(b.windowId);
    const bAuth = await g.authorize({ kind: "tab", tabId: b.id });
    if (!bAuth.allowed) throw new Error("Missing tab authorization");
    await g.attach(bAuth, 1);
    await keepPoster(g, bAuth.targetKey, 1);
    g.provider.handleEvent(g.computerId, {
      ...g.fence,
      type: "runner.integrations.media.stopped",
      streamId: g.starts()[0]!.streamId,
    });
    expect(g.media.retireStream).toHaveBeenCalledExactlyOnceWith(1, "producer-lost");
    expect(await g.provider.readStill(g.ownerId, b.id, undefined)).toBeNull();
  });

  it("sleeps the person's own window tab on an offline or switched-off Mac", async () => {
    const f = setup();
    const a = f.makeTab(windowId());
    f.current(a.windowId);
    const tab = { kind: "tab", tabId: a.id } as const;
    const auth = await f.authorize(tab);
    if (!auth.allowed) throw new Error("Missing tab authorization");
    await f.attach(auth, 1);
    await keepPoster(f, auth.targetKey, 1);
    f.resolveDisplay.mockClear();
    for (const reason of ["device-offline", "device-access-off"] as const) {
      f.windowStateFails(new DeviceAccessRefusal(reason, f.computerId, "apps"));
      expect(await f.authorize(tab)).toMatchObject({
        allowed: true,
        producerId: null,
        state: "asleep",
        reason: "no-current-session",
      });
    }
    expect(f.resolveDisplay).not.toHaveBeenCalled();
    f.windowStateFails(new OpensteerError({ code: "not_found", message: "Computer not found" }));
    expect(await f.authorize(tab)).toMatchObject({ allowed: false, reason: "Display not found" });

    const g = setup();
    const b = g.makeTab(windowId());
    g.current(b.windowId);
    const bAuth = await g.authorize({ kind: "tab", tabId: b.id });
    if (!bAuth.allowed) throw new Error("Missing tab authorization");
    await g.attach(bAuth, 1);
    await keepPoster(g, bAuth.targetKey, 1);
    g.windowStateFails(new Error("connection refused"));
    await expect(g.provider.readStill(g.ownerId, b.id, undefined)).resolves.toBeNull();
  });

  it("sends an unanswered stop again with backoff until the Runner reports it stopped", async () => {
    const f = setup();
    const a = f.makeTab(windowId());
    f.current(a.windowId);
    const viewer = await f.attach(await f.authorize({ kind: "tab", tabId: a.id }), 1);
    const first = f.starts()[0]!;
    const stops = () =>
      f.messages.filter(
        (message) =>
          message.type === "host.integrations.media.stop" && message.streamId === first.streamId,
      ).length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      f.current(null);
      viewer.detach();
      await vi.advanceTimersByTimeAsync(0);
      expect(stops()).toBe(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(stops()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(stops()).toBe(2);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(stops()).toBe(3);
      await vi.advanceTimersByTimeAsync(4_000 + 8_000 + 15_000);
      expect(stops()).toBe(6);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(stops()).toBe(7);
      f.provider.handleEvent(f.computerId, {
        ...f.fence,
        type: "runner.integrations.media.stopped",
        streamId: first.streamId,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(stops()).toBe(7);
    } finally {
      vi.useRealTimers();
    }
    const b = f.makeTab(windowId());
    const c = f.makeTab(windowId());
    f.current(b.windowId);
    await f.attach(await f.authorize({ kind: "tab", tabId: b.id }), 2);
    f.current(c.windowId);
    await f.attach(await f.authorize({ kind: "tab", tabId: c.id }), 3);
    expect(f.starts().map(({ stream }) => stream)).toEqual([1, 2, 3]);
  });

  it("closes the remaining viewers retryably before demand empties and retires the capture", async () => {
    const f = setup();
    const a = f.makeTab(windowId());
    f.current(a.windowId);
    const viewer = await f.attach(await f.authorize({ kind: "tab", tabId: a.id }), 1);
    f.current(null);
    f.provider.handleEvent(f.computerId, {
      ...f.fence,
      type: "runner.integrations.display.source-changed",
      streamId: f.starts()[0]!.streamId,
      source: f.owner,
    });
    expect(viewer.close).toHaveBeenCalledExactlyOnceWith("window-not-current", 1013);
    expect(f.media.retireStream).toHaveBeenCalledExactlyOnceWith(1, "no-viewers");
    expect(viewer.close.mock.invocationCallOrder[0]!).toBeLessThan(
      f.media.retireStream.mock.invocationCallOrder[0]!,
    );
  });
});

async function keepPoster(
  f: ReturnType<typeof fakeNativeMedia>,
  targetKey: string,
  stream: number,
): Promise<void> {
  const identity = { stream, targetKey, target: { kind: "display", source: f.task } } as const;
  const payload = await sharp({ create: { width: 6, height: 6, channels: 3, background: "black" } })
    .jpeg()
    .toBuffer();
  f.provider.onProducerState(identity, { state: "live", epoch: 1 });
  f.provider.onPoster({ ...identity, payload, width: 6, height: 6, documentId: null });
}
