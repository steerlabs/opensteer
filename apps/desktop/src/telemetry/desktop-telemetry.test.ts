import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TelemetryBatchRequest } from "@opensteer/control-plane-protocol/telemetry";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopTelemetryService } from "./desktop-telemetry.js";
import {
  deriveTelemetryInstallId,
  loadDesktopTelemetryStore,
  type DesktopTelemetryPreferenceStore,
} from "./telemetry-store.js";

describe("DesktopTelemetryService", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "opensteer-desktop-telemetry-"));
    dirs.push(dir);
    return dir;
  }

  it("instantiates zero transport when unpackaged, non-macOS, or env-disabled", async () => {
    const dir = await tempDir();
    const store = await loadDesktopTelemetryStore(dir, vi.fn());
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepted: 1 }), { status: 202 }),
    );

    const devService = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: false,
      platform: "darwin",
      store,
    });
    expect(devService.state()).toEqual({
      available: false,
      enabled: false,
      envDisabledBy: null,
      preferenceEnabled: true,
      noticeAcknowledged: true,
    });
    expect(devService.hasActiveSender()).toBe(false);
    devService.recordAppStarted({ openedAtLogin: false });
    await devService.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    const envDisabled = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: { DO_NOT_TRACK: "1" },
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store,
    });
    expect(envDisabled.state()).toEqual({
      available: true,
      enabled: false,
      envDisabledBy: "DO_NOT_TRACK",
      preferenceEnabled: true,
      noticeAcknowledged: true,
    });
    expect(envDisabled.hasActiveSender()).toBe(false);
    envDisabled.recordAppStarted({ openedAtLogin: false });
    await envDisabled.flush();
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(readFile(path.join(dir, "telemetry.json"), "utf8")).rejects.toThrow();
  });

  it("holds ALL packets (including boot failures and >30s idle) until Step 1 notice is acknowledged, and sends zero packets if opted out during setup", async () => {
    vi.useFakeTimers();
    const dir = await tempDir();
    const store = await loadDesktopTelemetryStore(dir, vi.fn(), {
      defaultNoticeAcknowledged: false,
    });
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepted: 2 }), { status: 202 }),
    );

    const service = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      fetch: fetchMock,
      flushIntervalMs: 30_000,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store,
    });

    expect(service.state().noticeAcknowledged).toBe(false);
    expect(service.hasActiveSender()).toBe(false);

    service.recordAppStarted({ openedAtLogin: false });
    service.record({
      name: "personal_boot",
      properties: { outcome: "degraded", step: "starting-host", durationBucket: "2s_5s" },
    });

    await vi.advanceTimersByTimeAsync(120_000);
    await service.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    // User toggles telemetry OFF on Step 1: zero packets ever sent.
    await service.setEnabled(false);
    await vi.advanceTimersByTimeAsync(120_000);
    await service.stop();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the Step 1 notice gate closed across relaunches (even when launch 1 quits before env probe resolves) and preserves firstLaunch: true", async () => {
    const dir = await tempDir();
    const sent: TelemetryBatchRequest[] = [];
    const fetchMock = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      sent.push(
        JSON.parse(typeof init?.body === "string" ? init.body : "") as TelemetryBatchRequest,
      );
      return new Response(JSON.stringify({ accepted: 2 }), { status: 202 });
    });

    // Launch 1: brand-new install quits on Step 1 BEFORE login-shell env probe resolves.
    const store1 = await loadDesktopTelemetryStore(dir, vi.fn(), {
      defaultNoticeAcknowledged: false,
    });
    const launch1 = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      environmentPending: true,
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store: store1,
    });
    launch1.recordAppStarted({ openedAtLogin: false });
    await launch1.stop();
    expect(fetchMock).not.toHaveBeenCalled();

    // Launch 2: personal-deployment.v1.json now exists (defaultNoticeAcknowledged: true),
    // yet persisted telemetry.json must keep noticeAcknowledged: false until Step 1 completes.
    const store2 = await loadDesktopTelemetryStore(dir, vi.fn(), {
      defaultNoticeAcknowledged: true,
    });
    expect(store2.read().noticeAcknowledged).toBe(false);
    const launch2 = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store: store2,
    });
    expect(launch2.hasActiveSender()).toBe(false);
    launch2.recordAppStarted({ openedAtLogin: false });
    await launch2.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    // Once the user finally leaves Step 1 on Launch 2, app_started still reports firstLaunch: true.
    await launch2.acknowledgeNotice();
    await launch2.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.events[0]!.properties).toEqual({ firstLaunch: true, openedAtLogin: false });
    await launch2.stop();
  });

  it("fails closed for the session when the login-shell environment probe fails or times out", async () => {
    const dir = await tempDir();
    const store = await loadDesktopTelemetryStore(dir, vi.fn(), {
      defaultNoticeAcknowledged: true,
    });
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepted: 1 }), { status: 202 }),
    );

    const service = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      environmentPending: true,
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store,
    });

    service.recordAppStarted({ openedAtLogin: false });
    const next = service.failEnvironmentProbe();
    expect(next.enabled).toBe(false);
    expect(service.applyEnvironment({}).enabled).toBe(false);
    expect(service.hasActiveSender()).toBe(false);
    // Leaving Step 1 during a probe-failed session must not flip noticeAcknowledged on.
    const afterAck = await service.acknowledgeNotice();
    expect(afterAck.enabled).toBe(false);
    await service.flush();
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(readFile(path.join(dir, "telemetry.json"), "utf8")).rejects.toThrow();
  });

  it("keeps telemetry disabled when setEnabled(false) races an in-flight setEnabled(true)", async () => {
    let record = {
      schemaVersion: 1 as const,
      enabled: false,
      installSeed: "11111111-1111-4111-8111-111111111111",
      noticeAcknowledged: true,
    };
    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    let writeCount = 0;
    let chain = Promise.resolve();
    const delayedStore: DesktopTelemetryPreferenceStore = {
      read: () => record,
      createdThisLaunch: () => false,
      isPersisted: () => true,
      ensurePersisted: async () => undefined,
      persistPendingNotice: async () => undefined,
      update: (mutator) => {
        const next = chain.then(async () => {
          writeCount += 1;
          if (writeCount === 1) await firstWriteGate;
          record = mutator(record);
          return record;
        });
        chain = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      },
    };
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepted: 1 }), { status: 202 }),
    );

    const service = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store: delayedStore,
    });

    const enabling = service.setEnabled(true);
    const disabling = service.setEnabled(false);
    releaseFirstWrite();
    const [enableResult, disableResult] = await Promise.all([enabling, disabling]);

    expect(record.enabled).toBe(false);
    expect(enableResult.enabled).toBe(false);
    expect(disableResult.enabled).toBe(false);
    expect(service.state().enabled).toBe(false);
    expect(service.hasActiveSender()).toBe(false);

    service.record({ name: "feature_used", properties: { feature: "browser" } });
    await service.flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("flushes held first-run events once notice is acknowledged on Step 1", async () => {
    const dir = await tempDir();
    const store = await loadDesktopTelemetryStore(dir, vi.fn(), {
      defaultNoticeAcknowledged: false,
    });
    const sent: TelemetryBatchRequest[] = [];
    const fetchMock = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      sent.push(
        JSON.parse(typeof init?.body === "string" ? init.body : "") as TelemetryBatchRequest,
      );
      return new Response(JSON.stringify({ accepted: 2 }), { status: 202 });
    });

    const service = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store,
    });

    service.recordAppStarted({ openedAtLogin: false });
    service.record({ name: "onboarding_step", properties: { step: "ai", action: "viewed" } });
    expect(fetchMock).not.toHaveBeenCalled();

    await service.acknowledgeNotice();
    expect(service.hasActiveSender()).toBe(true);
    await service.flush();

    expect(sent).toHaveLength(1);
    expect(sent[0]!.events.map((event) => event.name)).toEqual(["app_started", "onboarding_step"]);
    expect(sent[0]!.events[0]!.properties).toEqual({ firstLaunch: true, openedAtLogin: false });
  });

  it("honors login-shell environment opt-outs via applyEnvironment before writing or sending anything", async () => {
    const dir = await tempDir();
    const store = await loadDesktopTelemetryStore(dir, vi.fn(), {
      defaultNoticeAcknowledged: true,
    });
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepted: 1 }), { status: 202 }),
    );

    const service = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: { DO_NOT_TRACK: "0" },
      environmentPending: true,
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store,
    });

    const states: boolean[] = [];
    service.subscribe((next) => states.push(next.enabled));

    expect(service.hasActiveSender()).toBe(false);
    service.recordAppStarted({ openedAtLogin: true });
    await service.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    const updated = service.applyEnvironment({ DO_NOT_TRACK: "1" });
    expect(updated.enabled).toBe(false);
    expect(updated.envDisabledBy).toBe("DO_NOT_TRACK");
    expect(service.applyEnvironment({}).enabled).toBe(false);
    expect(service.hasActiveSender()).toBe(false);
    expect(states).toEqual([false]);
    await service.flush();
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(readFile(path.join(dir, "telemetry.json"), "utf8")).rejects.toThrow();
  });

  it("keeps installId stable across restarts even when the first launch flush fails offline", async () => {
    const dir = await tempDir();
    const store1 = await loadDesktopTelemetryStore(dir, vi.fn(), {
      defaultNoticeAcknowledged: true,
    });
    const failingFetch = vi.fn(async () => {
      throw new Error("offline");
    });

    const launch1 = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      fetch: failingFetch,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store: store1,
    });
    launch1.recordAppStarted({ openedAtLogin: false });
    await launch1.flush();
    await launch1.stop();
    await store1.ensurePersisted();

    const expectedInstallId = deriveTelemetryInstallId(store1.read().installSeed);

    const store2 = await loadDesktopTelemetryStore(dir, vi.fn(), {
      defaultNoticeAcknowledged: true,
    });
    const sent: TelemetryBatchRequest[] = [];
    const launch2 = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      fetch: async (_url, init) => {
        sent.push(
          JSON.parse(typeof init?.body === "string" ? init.body : "") as TelemetryBatchRequest,
        );
        return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
      },
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store: store2,
    });

    launch2.recordAppStarted({ openedAtLogin: false });
    await launch2.flush();

    expect(sent).toHaveLength(1);
    expect(sent[0]!.installId).toBe(expectedInstallId);
    expect(sent[0]!.events[0]!.properties).toEqual({ firstLaunch: false, openedAtLogin: false });
  });

  it("aborts in-flight fetch on setEnabled(false) and stays disabled even if disk save throws", async () => {
    let seenSignal: AbortSignal | undefined;
    const failingStore: DesktopTelemetryPreferenceStore = {
      read: () => ({
        schemaVersion: 1,
        enabled: true,
        installSeed: "11111111-1111-4111-8111-111111111111",
        noticeAcknowledged: true,
      }),
      createdThisLaunch: () => false,
      isPersisted: () => true,
      ensurePersisted: async () => undefined,
      persistPendingNotice: async () => undefined,
      update: async () => {
        throw new Error("EACCES");
      },
    };

    const fetchMock = vi.fn(
      (_url: URL | RequestInfo, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          seenSignal = init?.signal ?? undefined;
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );

    const service = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store: failingStore,
    });

    service.record({ name: "feature_used", properties: { feature: "browser" } });
    const inFlight = service.flush();

    await expect(service.setEnabled(false)).rejects.toThrow("EACCES");
    await inFlight;

    expect(seenSignal?.aborted).toBe(true);
    expect(service.hasActiveSender()).toBe(false);
    expect(service.state().enabled).toBe(false);

    service.record({ name: "feature_used", properties: { feature: "voice" } });
    await service.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries transient 503/network failures once and drops permanent 400 errors immediately", async () => {
    const dir = await tempDir();
    const store = await loadDesktopTelemetryStore(dir, vi.fn());
    const responses = [
      () => Promise.resolve(new Response("busy", { status: 503 })),
      () => Promise.resolve(new Response(JSON.stringify({ accepted: 1 }), { status: 202 })),
      () => Promise.resolve(new Response("bad", { status: 400 })),
    ];
    const seenEventIds: string[][] = [];
    const fetchMock = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      const batch = JSON.parse(
        typeof init?.body === "string" ? init.body : "",
      ) as TelemetryBatchRequest;
      seenEventIds.push(batch.events.map((event) => event.eventId));
      const next = responses.shift();
      return next ? next() : new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
    });

    const service = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store,
    });

    service.record({ name: "feature_used", properties: { feature: "browser" } });
    await service.flush(); // 503 -> requeued once
    await service.flush(); // 202 -> delivered with same eventId
    expect(seenEventIds).toHaveLength(2);
    expect(seenEventIds[0]).toEqual(seenEventIds[1]);

    service.record({ name: "feature_used", properties: { feature: "voice" } });
    await service.flush(); // 400 -> NOT retried
    await service.flush();
    expect(seenEventIds).toHaveLength(3);
  });

  it("resolves cleanly during shutdown even if the telemetry endpoint hangs forever", async () => {
    const dir = await tempDir();
    const store = await loadDesktopTelemetryStore(dir, vi.fn());
    await store.ensurePersisted();
    vi.useFakeTimers();
    let seenSignal: AbortSignal | undefined;
    const hungFetch = vi.fn(
      (_url: URL | RequestInfo, init?: RequestInit) =>
        new Promise<Response>(() => {
          seenSignal = init?.signal ?? undefined;
        }),
    );

    const service = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      fetch: hungFetch,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store,
    });

    service.record({ name: "feature_used", properties: { feature: "browser" } });
    const stopping = service.stop(undefined, 250);
    await vi.advanceTimersByTimeAsync(250);
    await expect(stopping).resolves.toBeUndefined();
    expect(seenSignal?.aborted).toBe(true);
    expect(service.hasActiveSender()).toBe(false);
  });

  it("emits app_active once per UTC day rollover and resets daily feature deduplication", async () => {
    vi.useFakeTimers();
    let currentTime = new Date("2026-12-02T23:55:00.000Z");
    const dir = await tempDir();
    const store = await loadDesktopTelemetryStore(dir, vi.fn());
    const sent: TelemetryBatchRequest[] = [];

    const service = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      dailyCheckIntervalMs: 60 * 60_000,
      environment: {},
      fetch: async (_url, init) => {
        sent.push(
          JSON.parse(typeof init?.body === "string" ? init.body : "") as TelemetryBatchRequest,
        );
        return new Response(JSON.stringify({ accepted: 10 }), { status: 202 });
      },
      flushIntervalMs: 0,
      now: () => currentTime,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store,
    });

    service.recordAppStarted({ openedAtLogin: true });
    service.record({ name: "feature_used", properties: { feature: "browser" } });
    service.record({ name: "feature_used", properties: { feature: "browser" } });
    await service.flush();

    expect(sent[0]!.events.map((event) => event.name)).toEqual(["app_started", "feature_used"]);

    // Advance across UTC midnight and trigger the daily check timer.
    currentTime = new Date("2026-12-03T01:00:00.000Z");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    service.record({ name: "feature_used", properties: { feature: "browser" } });
    await service.flush();

    expect(sent[1]!.events.map((event) => event.name)).toEqual(["app_active", "feature_used"]);

    // Another tick on the same UTC day does NOT re-emit app_active.
    currentTime = new Date("2026-12-03T02:00:00.000Z");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await service.flush();
    expect(sent).toHaveLength(2);

    await service.stop();
  });

  it("keeps Step 1 notice gated across restarts after an env-disabled first launch without writing an installSeed", async () => {
    const dir = await tempDir();
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepted: 1 }), { status: 202 }),
    );

    // Launch 1: brand-new install with DO_NOT_TRACK=1 quits on Step 1.
    const store1 = await loadDesktopTelemetryStore(dir, vi.fn(), {
      defaultNoticeAcknowledged: false,
    });
    const launch1 = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: { DO_NOT_TRACK: "1" },
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store: store1,
    });
    launch1.recordAppStarted({ openedAtLogin: false });
    await launch1.stop();
    expect(fetchMock).not.toHaveBeenCalled();

    // Persisted file records pending notice only — no installSeed generated on disk.
    const storedAfterLaunch1 = JSON.parse(await readFile(path.join(dir, "telemetry.json"), "utf8"));
    expect(storedAfterLaunch1).toEqual({
      schemaVersion: 1,
      enabled: true,
      noticeAcknowledged: false,
    });

    // Launch 2: DO_NOT_TRACK removed and personal-deployment.v1.json exists (defaultNoticeAcknowledged: true).
    // Telemetry must still hold packets until Step 1 notice is acknowledged.
    const store2 = await loadDesktopTelemetryStore(dir, vi.fn(), {
      defaultNoticeAcknowledged: true,
    });
    expect(store2.read().noticeAcknowledged).toBe(false);
    expect(store2.isPersisted()).toBe(false);
    const launch2 = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store: store2,
    });
    launch2.recordAppStarted({ openedAtLogin: false });
    await launch2.flush();
    expect(launch2.hasActiveSender()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    await launch2.acknowledgeNotice();
    expect(store2.isPersisted()).toBe(true);
    await launch2.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await launch2.stop();
  });

  it("fails closed and sends zero packets if initial seed persistence fails", async () => {
    const unwritableStore: DesktopTelemetryPreferenceStore = {
      read: () => ({
        schemaVersion: 1,
        enabled: true,
        installSeed: "11111111-1111-4111-8111-111111111111",
        noticeAcknowledged: true,
      }),
      createdThisLaunch: () => true,
      isPersisted: () => false,
      ensurePersisted: async () => {
        throw new Error("EROFS");
      },
      persistPendingNotice: async () => {
        throw new Error("EROFS");
      },
      update: async () => {
        throw new Error("EROFS");
      },
    };
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepted: 1 }), { status: 202 }),
    );

    const service = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.219",
      arch: "arm64",
      environment: {},
      fetch: fetchMock,
      flushIntervalMs: 0,
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store: unwritableStore,
    });

    service.recordAppStarted({ openedAtLogin: false });
    await service.flush();
    expect(service.state().enabled).toBe(false);
    expect(service.hasActiveSender()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    await service.stop();
  });

  it("attributes cross-version crash markers to the crashed release version and original timestamp", async () => {
    const dir = await tempDir();
    const store = await loadDesktopTelemetryStore(dir, vi.fn(), {
      defaultNoticeAcknowledged: true,
    });
    const sent: TelemetryBatchRequest[] = [];
    const fetchMock = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      sent.push(
        JSON.parse(typeof init?.body === "string" ? init.body : "") as TelemetryBatchRequest,
      );
      return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
    });

    const service = new DesktopTelemetryService({
      accountUrl: new URL("https://accounts.opensteer.test"),
      appVersion: "0.1.741-insider",
      arch: "arm64",
      environment: {},
      fetch: fetchMock,
      flushIntervalMs: 0,
      now: () => new Date("2026-12-02T21:00:00.000Z"),
      osVersion: "15.2.1",
      packaged: true,
      platform: "darwin",
      store,
    });

    service.recordAppStarted({ openedAtLogin: false });
    service.record(
      {
        name: "runtime_error",
        properties: { component: "desktop", code: "uncaught_exception" },
      },
      {
        appVersion: "0.1.740-insider",
        occurredAt: "2026-12-02T20:15:00.000Z",
      },
    );
    await service.flush();

    expect(sent).toHaveLength(2);
    expect(sent[0]!.appVersion).toBe("0.1.741-insider");
    expect(sent[0]!.events.map((event) => event.name)).toEqual(["app_started"]);
    expect(sent[1]!.appVersion).toBe("0.1.740-insider");
    expect(sent[1]!.events).toEqual([
      expect.objectContaining({
        name: "runtime_error",
        occurredAt: "2026-12-02T20:15:00.000Z",
        properties: { component: "desktop", code: "uncaught_exception" },
      }),
    ]);
    await service.stop();
  });
});
