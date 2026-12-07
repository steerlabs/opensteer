import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { RunnerRegistry } from "@opensteer/orchestration";
import { expect, it, vi } from "vitest";
import { runnerHome, startRunner } from "./parts/server-runner.test-support.js";

/**
 * Review of the Runner sync fix (a9077ff55): the sync is queued only from `pluginsChanged`.
 * `settings.plugin.enabled.set` changes what `PluginStore.packages` returns (the Runner
 * inventory) and bumps the `plugin` resource in its transaction, but nothing calls
 * `pluginsChanged` after it, so a connected Runner keeps the inventory it had.
 */
it.for([false, true] as const)(
  "pushes the Runner inventory after Settings turns a skill package's plugin on=%s",
  { timeout: 120_000 },
  async (enabled, test) => {
    const { host, db, work } = await runnerHome(test);
    const pluginId = `app_${randomUUID()}`;
    const now = new Date();
    // A skill package a migrated Home retains (`seedRetainedPackage` in the database tests).
    await db.transaction().execute(async (tx) => {
      await tx
        .insertInto("plugins")
        .values({
          id: pluginId,
          ownerId: host.ownerId,
          name: "Retained skills",
          namespace: null,
          description: null,
          source: { origin: "package", directory: "/private/plugin" },
          originConnectionId: null,
          creationKey: null,
          runId: null,
          threadId: null,
          activeVersion: 1,
          activeVersionBase: 1,
          latestVersion: 1,
          createdAt: now,
          updatedAt: now,
        })
        .execute();
      await tx
        .insertInto("pluginVersions")
        .values({
          pluginId,
          version: 1,
          createdAt: now,
          prunedAt: null,
          createdByRun: null,
          publishCallerKey: null,
          publishKey: null,
          packageDigest: "a".repeat(64),
          packageFormat: "test",
          packageManifest: JSON.stringify({ name: "Retained skills" }) as never,
          sandbox: null,
          server: null,
          pages: null,
          pageSource: null,
        })
        .execute();
    });
    const set = async (value: boolean, expectedRevision: number) => {
      const result = await host.api["commands.dispatch"]({
        type: "settings.plugin.enabled.set",
        target: { kind: "plugin", pluginId },
        enabled: value,
        expectedRevision,
        idempotencyKey: randomUUID(),
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    };
    // Turning it on is tried from off, so both directions start from an inventory a Runner holds.
    if (enabled) await set(false, 0);
    const sync = vi.spyOn(RunnerRegistry.prototype, "sendPluginsSync");
    test.onTestFinished(() => {
      sync.mockRestore();
    });
    const device = await startRunner(test, host, join(work, "second"), "Inventory Runner");
    const manifests = () =>
      sync.mock.calls
        .filter(([runnerId]) => runnerId === device.runnerId)
        .map(([, manifest]) => manifest);
    const listed = (manifest: ReturnType<typeof manifests>[number] | undefined) =>
      manifest?.versions.some((entry) => entry.pluginId === pluginId);
    // Enrollment sends the inventory as it stands.
    await vi.waitFor(() => expect(listed(manifests().at(-1))).toBe(!enabled), { timeout: 15_000 });
    const prior = manifests().length;
    await set(enabled, enabled ? 1 : 0);
    await vi.waitFor(
      () => {
        const sent = manifests().slice(prior).at(-1);
        expect(sent, "no inventory was sent after the change").toBeDefined();
        expect(listed(sent)).toBe(enabled);
      },
      { timeout: 5_000 },
    );
  },
);
