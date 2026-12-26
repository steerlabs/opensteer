import { describe, expect, it } from "vitest";
import {
  PowerKeepAwakeService,
  type PowerMonitorLike,
  type PowerSaveBlockerLike,
} from "./power-keep-awake.js";

function createFakePowerEnv(initiallyOnBattery = false) {
  let onBattery = initiallyOnBattery;
  const listeners = new Map<string, Set<() => void>>();
  let nextId = 1;
  const started = new Set<number>();

  const powerMonitor: PowerMonitorLike = {
    isOnBatteryPower: () => onBattery,
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    removeListener(event, listener) {
      listeners.get(event)?.delete(listener);
    },
  };

  const powerSaveBlocker: PowerSaveBlockerLike = {
    start() {
      const id = nextId++;
      started.add(id);
      return id;
    },
    stop(id) {
      started.delete(id);
    },
    isStarted(id) {
      return started.has(id);
    },
  };

  return {
    powerMonitor,
    powerSaveBlocker,
    activeBlockers: () => started.size,
    starts: () => nextId - 1,
    resume(onBatteryNow: boolean, lostAssertion = false) {
      onBattery = onBatteryNow;
      if (lostAssertion) started.clear();
      for (const listener of listeners.get("resume") ?? []) listener();
    },
    emit(event: "on-ac" | "on-battery") {
      onBattery = event === "on-battery";
      for (const listener of listeners.get(event) ?? []) listener();
    },
  };
}

describe("PowerKeepAwakeService", () => {
  it("holds prevent-app-suspension while enabled and plugged in (including idle) and releases on battery", async () => {
    const env = createFakePowerEnv(false);
    const service = new PowerKeepAwakeService(env);

    // Off by default even while plugged in
    expect(service.holding).toBe(false);
    expect(env.activeBlockers()).toBe(0);

    // Turning on while plugged in acquires assertion immediately even while idle
    await service.setEnabled(true);
    expect(service.holding).toBe(true);
    expect(env.activeBlockers()).toBe(1);

    // Switching to battery releases immediately
    env.emit("on-battery");
    expect(service.holding).toBe(false);
    expect(env.activeBlockers()).toBe(0);

    // Plugging back in re-acquires automatically
    env.emit("on-ac");
    expect(service.holding).toBe(true);
    expect(env.activeBlockers()).toBe(1);

    // Turning off releases immediately
    await service.setEnabled(false);
    expect(service.holding).toBe(false);
    expect(env.activeBlockers()).toBe(0);

    // Disposing while holding releases and ignores further updates
    await service.setEnabled(true);
    expect(service.holding).toBe(true);
    service.dispose();
    expect(service.holding).toBe(false);
    expect(env.activeBlockers()).toBe(0);
    await service.setEnabled(true);
    expect(service.holding).toBe(false);
  });

  it("checks AC and repairs a lost assertion on resume without duplicating a live one", async () => {
    const env = createFakePowerEnv(false);
    const service = new PowerKeepAwakeService(env);
    await service.setEnabled(true);
    env.resume(false);
    expect(env.starts()).toBe(1);
    env.resume(false, true);
    expect(env.starts()).toBe(2);
    expect(service.holding).toBe(true);
    env.resume(true);
    expect(env.activeBlockers()).toBe(0);
    env.resume(false);
    expect(env.activeBlockers()).toBe(1);
    service.dispose();
    env.resume(false);
    expect(env.activeBlockers()).toBe(0);
  });

  it("loads persisted preference and stays off on battery", async () => {
    const env = createFakePowerEnv(true);
    let saved = true;
    const service = new PowerKeepAwakeService({
      ...env,
      store: {
        read: async () => saved,
        write: async (v) => {
          saved = v;
        },
      },
    });
    await service.load();
    expect(service.enabled).toBe(true);
    expect(service.holding).toBe(false);

    env.emit("on-ac");
    expect(service.holding).toBe(true);

    await service.setEnabled(false);
    expect(saved).toBe(false);
    expect(service.holding).toBe(false);
    service.dispose();
  });

  it("does not let a slow load() overwrite an explicit setEnabled() call", async () => {
    const env = createFakePowerEnv(false);
    const readDeferred = Promise.withResolvers<boolean>();
    const service = new PowerKeepAwakeService({
      ...env,
      store: {
        read: () => readDeferred.promise,
        write: async () => undefined,
      },
    });

    const loading = service.load();
    await service.setEnabled(true);
    expect(service.enabled).toBe(true);
    expect(service.holding).toBe(true);

    readDeferred.resolve(false);
    await loading;
    expect(service.enabled).toBe(true);
    expect(service.holding).toBe(true);
    service.dispose();
  });
});

it("holds for as long as any of its reasons lasts", () => {
  const env = createFakePowerEnv();
  const service = new PowerKeepAwakeService(env);
  service.hold("browser-exit", true);
  service.hold("switch-away", true);
  service.hold("browser-exit", false);
  expect(service.holding).toBe(true);
  service.hold("switch-away", false);
  expect(service.holding).toBe(false);
  service.dispose();
});

it("combines a transient exit lease with AC power without changing the preference", async () => {
  const env = createFakePowerEnv();
  const service = new PowerKeepAwakeService(env);
  service.hold("browser-exit", true);
  expect(service.holding).toBe(true);
  expect(service.enabled).toBe(false);
  env.emit("on-battery");
  expect(service.holding).toBe(false);
  env.emit("on-ac");
  await service.setEnabled(true);
  service.hold("browser-exit", false);
  expect(env.starts()).toBe(2);
  expect(service.holding).toBe(true);
  await service.setEnabled(false);
  expect(service.holding).toBe(false);
  service.dispose();
});
