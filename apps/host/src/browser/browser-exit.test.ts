import { createId } from "@opensteer/core";
import type { RunnerIdentity, RunnerRegistry } from "@opensteer/orchestration";
import type { BrowserExitView } from "@opensteer/control-plane-protocol/browser-exit";
import { it, expect, vi } from "vitest";
import { BrowserExits } from "./browser-exit.js";

it("requires a live self Runner and the exact local approval, redacts the target and reports sleep independently", async () => {
  const deviceId = createId("device"),
    runnerId = createId("runner");
  const identity = {
    runnerId,
    device: { platform: "macos", form: "desktop" },
    capabilities: ["browser-exit-v1"],
    runnerKind: "local",
    connectionId: "original",
  } as unknown as RunnerIdentity;
  let current = true,
    asleep = false;
  const send = vi.fn(async (_: RunnerIdentity, _control: unknown) => true);
  const runners = {
    isCurrentConnection: () => current,
    isRunnerAsleep: () => asleep,
    identityForRunner: () => identity,
    sendBrowserExit: send,
  } as unknown as RunnerRegistry;
  const state: BrowserExitView = {
    browserId: "browser",
    version: 0,
    appliedVersion: null,
    mutable: true,
    selected: { kind: "proxy", source: "managed" },
    health: "managed",
    devices: [],
  };
  const call = vi.fn(async (action: string) => {
    if (action === "device")
      state.devices = [{ deviceId, revision: 1, enabled: true, online: false, up: false }];
    if (action === "device/beat") {
      state.devices[0]!.online = true;
      return {
        target: {
          active: true,
          browserId: "browser",
          host: "h",
          slot: 1,
          peerEndpoint: "203.0.113.9:51822",
          peerPublicKey: Buffer.alloc(32, 2).toString("base64"),
          relayUdpAddr: null,
          relayTcpAddr: null,
          relayToken: "fixture-only",
        },
      };
    }
    if (action === "exit/set") {
      state.version++;
      state.selected = { kind: "device", deviceId, revision: 1 };
      state.health = "waiting";
    }
    return state;
  });
  const service = new BrowserExits(
    { call },
    {
      browserId: "browser",
      runnerId: createId("runner"),
      store: {
        getSelfDeviceId: async () => deviceId,
        getDeviceSelfRunnerId: async () => runnerId,
      } as never,
    },
    runners,
    vi.fn(),
  );
  try {
    await vi.waitFor(() => expect(service.view).toBeDefined());
    await service.command({
      type: "device.exit.enable",
      deviceId,
      browserId: "browser",
      expectedRevision: 0,
      idempotencyKey: "request",
    });
    const request = send.mock.calls[0]![1] as { requestId: string };
    const reply = {
      op: "enrol",
      requestId: request.requestId,
      publicKey: Buffer.alloc(32, 1).toString("base64"),
    } as const;
    await service.report(
      { ...identity, connectionId: "replacement" as RunnerIdentity["connectionId"] },
      reply,
    );
    await service.report(identity, { ...reply, requestId: crypto.randomUUID() });
    expect(call.mock.calls.filter(([op]) => op === "device")).toHaveLength(0);
    await service.report(identity, reply);
    await service.report(identity, reply);
    expect(call.mock.calls.filter(([op]) => op === "device")).toHaveLength(1);
    const first = state.devices[0]!;
    state.devices = [{ ...first, enabled: false, enrolling: true }];
    await vi.waitFor(async () => {
      await service.refresh();
      expect(service.view?.devices[0]?.enabled).toBe(false);
    });
    await service.report(identity, { op: "beat", revision: 1, sequence: 2, up: false });
    expect(send).toHaveBeenCalledTimes(1);
    state.devices = [first];
    await service.command({
      browserId: "browser",
      type: "browser.exit.set",
      expectedVersion: 0,
      setting: { kind: "device", deviceId, revision: 1 },
      idempotencyKey: "set",
    });
    await vi.waitFor(() => expect(service.view?.version).toBe(1));
    await service.report(identity, { op: "beat", revision: 1, up: true, sequence: 3 });
    expect(send).toHaveBeenLastCalledWith(
      identity,
      expect.objectContaining({ op: "target", sequence: 3 }),
    );
    expect(JSON.stringify(service.view)).not.toContain("fixture-only");
    current = false;
    await service.report(identity, { op: "beat", revision: 1, up: true, sequence: 4 });
    expect(send).toHaveBeenCalledTimes(2);
    asleep = true;
    await service.refresh();
    expect(service.view?.health).toBe("asleep");
    expect(
      service.project({
        id: deviceId,
        selfRunnerId: runnerId,
        capabilities: [],
      } as never as import("@opensteer/protocol").MachineListSummary).capabilities,
    ).toContainEqual(
      expect.objectContaining({
        id: "browser-exit",
        allowed: true,
        reason: { kind: "driver-asleep" },
      }),
    );
  } finally {
    service.close();
  }
});

it("expires the current route during a stalled Account read and forwards explicit restart consent", async () => {
  vi.useFakeTimers();
  const deviceId = createId("device");
  const selected = { kind: "device" as const, deviceId, revision: 1 };
  const state: BrowserExitView = {
    browserId: "browser",
    selected,
    version: 3,
    appliedVersion: 4,
    mutable: false,
    restartRequired: true,
    devices: [],
    health: "carrying",
    observation: {
      intended: selected,
      version: 4,
      applied: selected,
      generation: "run",
      verified: true,
      removed: false,
      unconfirmed: false,
      expiresAt: Date.now() + 25000,
    },
  };
  const stalled = Promise.withResolvers<unknown>();
  const changed = vi.fn();
  let first = true;
  const call = vi.fn(async (action: string, _body: object) => {
    if (action === "exit/read" && !first) return stalled.promise;
    first = false;
    return state;
  });
  const service = new BrowserExits(
    { call },
    {
      browserId: "browser",
      runnerId: createId("runner"),
      store: {} as never,
    },
    {} as never,
    changed,
  );
  try {
    await vi.advanceTimersByTimeAsync(1);
    expect(service.view?.health).toBe("carrying");
    await vi.advanceTimersByTimeAsync(24999);
    expect(service.view).toMatchObject({ health: "waiting", observation: { verified: false } });
    expect(changed).toHaveBeenCalledTimes(2);
    const body = {
      browserId: "browser",
      expectedVersion: 3,
      applyNow: true as const,
      setting: { kind: "proxy" as const, source: "managed" as const },
    };
    await service.command({ type: "browser.exit.set", idempotencyKey: "switch", ...body });
    expect(call).toHaveBeenCalledWith("exit/set", body);
  } finally {
    service.close();
    stalled.resolve(state);
    vi.useRealTimers();
  }
});

it("does not poll Account while idle, refreshes before a short proof expires, and catches external changes on use", async () => {
  vi.useFakeTimers();
  const deviceId = createId("device");
  const runnerId = createId("runner");
  const state: BrowserExitView = {
    browserId: "browser",
    version: 0,
    appliedVersion: null,
    mutable: true,
    selected: { kind: "proxy", source: "managed" },
    health: "managed",
    devices: [],
  };
  const call = vi.fn(async () => state);
  const changed = vi.fn();
  const service = new BrowserExits(
    { call },
    {
      browserId: "browser",
      runnerId: createId("runner"),
      store: {
        getSelfDeviceId: async () => deviceId,
        getDeviceSelfRunnerId: async () => runnerId,
      } as never,
    },
    {
      isCurrentConnection: () => true,
      isRunnerAsleep: () => false,
      identityForRunner: () =>
        ({
          runnerId,
          device: { platform: "macos", form: "desktop" },
          capabilities: ["browser-exit-v1"],
          runnerKind: "local",
          connectionId: "conn",
        }) as unknown as RunnerIdentity,
      sendBrowserExit: vi.fn(async () => true),
    } as unknown as RunnerRegistry,
    changed,
  );
  try {
    await vi.advanceTimersByTimeAsync(1);
    expect(service.view?.health).toBe("managed");
    expect(call).toHaveBeenCalledTimes(1);

    // One idle hour with no enabled/enrolling device exit and no viewer reads: zero Account calls.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(call).toHaveBeenCalledTimes(1);

    // An external change on Account arrives when a viewer uses the result after 20 s.
    state.devices = [{ deviceId, revision: 1, enabled: true, online: true, up: true }];
    state.selected = { kind: "device", deviceId, revision: 1 };
    state.health = "carrying";
    state.appliedVersion = 1;
    state.observation = {
      intended: state.selected,
      version: 1,
      applied: state.selected,
      generation: "run",
      verified: true,
      removed: false,
      unconfirmed: false,
      expiresAt: Date.now() + 12_000,
    };
    void service.view;
    await vi.advanceTimersByTimeAsync(1);
    expect(call).toHaveBeenCalledTimes(2);
    expect(service.view?.health).toBe("carrying");

    // Refreshes BEFORE the 12 s proof expires (at 12 s - 5 s = 7 s from the read).
    state.observation = { ...state.observation, expiresAt: Date.now() + 60_000 };
    await vi.advanceTimersByTimeAsync(6_998);
    expect(call).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(call).toHaveBeenCalledTimes(3);

    // Once disabled and back on managed proxy, periodic polling stops again.
    state.devices = [];
    state.selected = { kind: "proxy", source: "managed" };
    state.health = "managed";
    delete state.observation;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(call).toHaveBeenCalledTimes(4);
    expect(service.view?.health).toBe("managed");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(call).toHaveBeenCalledTimes(4);
  } finally {
    service.close();
    vi.useRealTimers();
  }
});

it("retries initial failure until loaded and stops polling once idle", async () => {
  vi.useFakeTimers();
  const state: BrowserExitView = {
    browserId: "browser",
    version: 0,
    appliedVersion: null,
    mutable: true,
    selected: { kind: "proxy", source: "managed" },
    health: "managed",
    devices: [],
  };
  let fail = true;
  const call = vi.fn(async () => {
    if (fail) throw new Error("account outage");
    return state;
  });
  const service = new BrowserExits(
    { call },
    { browserId: "browser", runnerId: createId("runner"), store: {} as never },
    {} as never,
    vi.fn(),
  );
  try {
    await vi.advanceTimersByTimeAsync(1);
    expect(service.view).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(1);
    fail = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(service.view?.health).toBe("managed");
    expect(call).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(call).toHaveBeenCalledTimes(2);
  } finally {
    service.close();
    vi.useRealTimers();
  }
});

it("invalidates and refreshes after a refused exit/set", async () => {
  vi.useFakeTimers();
  const state: BrowserExitView = {
    browserId: "browser",
    version: 0,
    appliedVersion: null,
    mutable: true,
    selected: { kind: "proxy", source: "managed" },
    health: "managed",
    devices: [],
  };
  const call = vi.fn(async (action: string) => {
    if (action === "exit/set") {
      state.version = 1;
      state.mutable = false;
      throw new Error("conflict");
    }
    return state;
  });
  const service = new BrowserExits(
    { call },
    { browserId: "browser", runnerId: createId("runner"), store: {} as never },
    {} as never,
    vi.fn(),
  );
  try {
    await vi.advanceTimersByTimeAsync(1);
    expect(service.view).toMatchObject({ version: 0, mutable: true });
    await expect(
      service.command({
        type: "browser.exit.set",
        browserId: "browser",
        expectedVersion: 0,
        setting: { kind: "proxy", source: "managed" },
        idempotencyKey: "refused",
      }),
    ).rejects.toThrow("conflict");
    await vi.advanceTimersByTimeAsync(1);
    expect(call.mock.calls.filter(([action]) => action === "exit/read")).toHaveLength(2);
    expect(service.view).toMatchObject({ version: 1, mutable: false });
  } finally {
    service.close();
    vi.useRealTimers();
  }
});
