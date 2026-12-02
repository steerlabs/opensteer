import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveTelemetryInstallId, loadDesktopTelemetryStore } from "./telemetry-store.js";

describe("loadDesktopTelemetryStore", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "opensteer-telemetry-store-"));
    dirs.push(dir);
    return dir;
  }

  it("initializes an unpersisted first-launch seed and persists cleanly when requested", async () => {
    const dir = await tempDir();
    const log = vi.fn();
    const store = await loadDesktopTelemetryStore(dir, log, { defaultNoticeAcknowledged: false });

    expect(store.createdThisLaunch()).toBe(true);
    expect(store.read()).toMatchObject({
      schemaVersion: 1,
      enabled: true,
      noticeAcknowledged: false,
    });
    // Nothing written to disk until ensurePersisted or update runs.
    expect(store.isPersisted()).toBe(false);
    await expect(readFile(path.join(dir, "telemetry.json"), "utf8")).rejects.toThrow();

    // persistPendingNotice records noticeAcknowledged: false without writing an installSeed.
    await store.persistPendingNotice();
    expect(store.isPersisted()).toBe(false);
    const pendingJson = JSON.parse(await readFile(path.join(dir, "telemetry.json"), "utf8"));
    expect(pendingJson).toEqual({
      schemaVersion: 1,
      enabled: true,
      noticeAcknowledged: false,
    });

    await store.ensurePersisted();
    expect(store.isPersisted()).toBe(true);
    const reloaded = await loadDesktopTelemetryStore(dir, log);
    expect(reloaded.isPersisted()).toBe(true);
    expect(reloaded.createdThisLaunch()).toBe(false);
    expect(reloaded.read().installSeed).toBe(store.read().installSeed);

    const updated = await store.update((current) => ({
      ...current,
      enabled: false,
      noticeAcknowledged: true,
    }));
    expect(updated.enabled).toBe(false);
    expect(updated.noticeAcknowledged).toBe(true);

    const reloadedAfterUpdate = await loadDesktopTelemetryStore(dir, log);
    expect(reloadedAfterUpdate.read()).toEqual(updated);
    expect(log).not.toHaveBeenCalled();
  });

  it("fails closed (disabled) on corrupt or invalid preference files so opt-outs can never silently flip on", async () => {
    const dir = await tempDir();
    const log = vi.fn();
    await writeFile(path.join(dir, "telemetry.json"), "{corrupt-json", "utf8");

    const corruptStore = await loadDesktopTelemetryStore(dir, log);
    expect(corruptStore.read().enabled).toBe(false);
    expect(corruptStore.read().noticeAcknowledged).toBe(true);
    expect(corruptStore.createdThisLaunch()).toBe(false);
    expect(log).toHaveBeenCalledWith("desktop.telemetry.preference-disabled", {
      reason: "corrupt",
    });

    log.mockClear();
    await writeFile(path.join(dir, "telemetry.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");
    const invalidStore = await loadDesktopTelemetryStore(dir, log);
    expect(invalidStore.read().enabled).toBe(false);
    expect(log).toHaveBeenCalledWith("desktop.telemetry.preference-disabled", {
      reason: "invalid",
    });
  });

  it("preserves opt-out across future schema fields and migrates legacy firstLaunchSent files", async () => {
    const dir = await tempDir();
    const log = vi.fn();
    const seed = "11111111-1111-4111-8111-111111111111";

    await writeFile(
      path.join(dir, "telemetry.json"),
      JSON.stringify({
        schemaVersion: 2,
        enabled: false,
        installSeed: seed,
        noticeAcknowledged: true,
        futureField: "keep-me-compatible",
      }),
      "utf8",
    );
    const futureStore = await loadDesktopTelemetryStore(dir, log);
    expect(futureStore.read()).toEqual({
      schemaVersion: 1,
      enabled: false,
      installSeed: seed,
      noticeAcknowledged: true,
    });

    await writeFile(
      path.join(dir, "telemetry.json"),
      JSON.stringify({
        schemaVersion: 1,
        enabled: true,
        installSeed: seed,
        firstLaunchSent: true,
      }),
      "utf8",
    );
    const legacyStore = await loadDesktopTelemetryStore(dir, log, {
      defaultNoticeAcknowledged: false,
    });
    expect(legacyStore.read().noticeAcknowledged).toBe(true);
    expect(legacyStore.read().enabled).toBe(true);

    // Valid file missing installSeed persists its generated seed once ensurePersisted runs.
    await writeFile(
      path.join(dir, "telemetry.json"),
      JSON.stringify({ schemaVersion: 1, enabled: true, noticeAcknowledged: true }),
      "utf8",
    );
    const seedlessStore = await loadDesktopTelemetryStore(dir, log);
    const generatedSeed = seedlessStore.read().installSeed;
    await seedlessStore.ensurePersisted();
    const reloadedSeedless = await loadDesktopTelemetryStore(dir, log);
    expect(reloadedSeedless.read().installSeed).toBe(generatedSeed);
  });

  it("serializes concurrent update calls without lost updates", async () => {
    const dir = await tempDir();
    const store = await loadDesktopTelemetryStore(dir, vi.fn(), {
      defaultNoticeAcknowledged: false,
    });

    await Promise.all([
      store.update((current) => ({ ...current, enabled: false })),
      store.update((current) => ({ ...current, noticeAcknowledged: true })),
    ]);

    expect(store.read().enabled).toBe(false);
    expect(store.read().noticeAcknowledged).toBe(true);
    const reloaded = await loadDesktopTelemetryStore(dir, vi.fn());
    expect(reloaded.read().enabled).toBe(false);
    expect(reloaded.read().noticeAcknowledged).toBe(true);
  });

  it("derives deterministic 32-char lowercase hex install IDs from the local seed", () => {
    const first = deriveTelemetryInstallId("11111111-1111-4111-8111-111111111111");
    const second = deriveTelemetryInstallId("11111111-1111-4111-8111-111111111111");
    const other = deriveTelemetryInstallId("22222222-2222-4222-8222-222222222222");

    expect(first).toBe(second);
    expect(first).not.toBe(other);
    expect(first).toMatch(/^[0-9a-f]{32}$/u);
  });
});
