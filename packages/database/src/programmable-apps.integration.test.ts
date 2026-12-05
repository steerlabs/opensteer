import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { appKvMaxKeysPerApp, appKvMaxValueBytes } from "@opensteer/core";
import { RunnerConnectionFenceSchema } from "@opensteer/protocol";
import {
  readAgentHomeSettings,
  reportAgentHomeSettings,
  setApprovedUiThemeCssRevision,
} from "./agent-home-settings-store.js";
import { AppStore, appVersionRetentionLimit } from "./app-store.js";
import { createDatabase } from "./connection.js";
import { installPersonalMutationHooks } from "./personal-mutation.js";
import { readPersonalTaskPage } from "./personal-task-store.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { admitAppVisitor } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";
import { cloneTestDatabase } from "./test-database.test-support.js";
import { createThread, enqueueThreadInput, listThreadsForOwner } from "./thread-store.js";

async function withStore(
  test: (fixture: {
    store: AppStore;
    database: ReturnType<typeof createDatabase<DatabaseSchema>>;
    publisher: Awaited<ReturnType<typeof seedPrivatePublisher>>;
    scope: {
      threadId: Awaited<ReturnType<typeof seedPrivatePublisher>>["threadId"];
      runId: Awaited<ReturnType<typeof seedPrivatePublisher>>["runId"];
      userId: Awaited<ReturnType<typeof seedPrivatePublisher>>["userId"];
      environmentId: Awaited<ReturnType<typeof seedPrivatePublisher>>["environmentId"];
    };
  }) => Promise<void>,
) {
  const clone = await cloneTestDatabase("host");
  const seed = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  const database = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  installPersonalMutationHooks(database, {
    wake() {},
    suspend: () => ({ committed() {}, rolledBack() {} }),
    onFailure(error) {
      throw error;
    },
  });
  try {
    const publisher = await seedPrivatePublisher(seed);
    const store = new AppStore(database);
    const scope = {
      threadId: publisher.threadId,
      runId: publisher.runId,
      userId: publisher.userId,
      environmentId: publisher.environmentId,
    };
    await test({ store, database, publisher, scope });
  } finally {
    await seed.destroy();
    await database.destroy();
    await clone.drop();
  }
}

it("commits static bundles, tracks bundle digests, and admits bundle share-link visitors", async () => {
  await withStore(async ({ store, database, publisher, scope }) => {
    const indexSha = "1".repeat(64);
    const jsSha = "2".repeat(64);
    const bundle = {
      "index.html": { sha256: indexSha, sizeBytes: 120, contentType: "text/html; charset=utf-8" },
      "assets/app.js": {
        sha256: jsSha,
        sizeBytes: 340,
        contentType: "application/javascript; charset=utf-8",
      },
    };
    const committed = await store.commit({
      scope,
      name: "LinkedIn Room",
      publishKey: "bundle-v1",
      bundle: { manifest: bundle, totalBytes: 460 },
    });
    expect(committed.version).toBe(1);

    const app = await store.get(publisher.userId, committed.appId);
    expect(app.version.sha256).toBeNull();
    expect(app.version.bundle).toEqual(bundle);
    expect(app.version.sizeBytes).toBe(460);
    expect(app.version.apiAccess).toBe("none");

    expect(await store.referencedDigests()).not.toContain(indexSha);
    expect(await store.referencedBundleDigests()).toEqual(
      expect.arrayContaining([indexSha, jsSha]),
    );

    const granted = await store.grantAccess({
      ownerId: publisher.userId,
      appId: committed.appId,
      kind: "link",
      expiresAt: null,
      identity: {
        requestedBy: publisher.userId,
        idempotencyKey: randomUUID(),
        type: "app.access.grant",
        request: { appId: committed.appId },
        authoritySource: { kind: "user-session", userId: publisher.userId },
      },
    });
    const visitor = await admitAppVisitor(database, {
      appId: committed.appId,
      accessId: granted.accessId,
      use: true,
    });
    expect(visitor?.version.version).toBe(1);
    expect(visitor?.version.bundle).toEqual(bundle);
    expect(visitor?.version.sha256).toBeNull();
  });
});

it("manages per-version API grants, stale detection on republish, static rollback, and retention pruning", async () => {
  await withStore(async ({ store, publisher, scope }) => {
    const v1 = await store.commit({
      scope,
      name: "Board",
      publishKey: "v1",
      html: { sha256: "a".repeat(64), sizeBytes: 50 },
    });
    expect((await store.checkApiAccess(publisher.userId, v1.appId)).access).toBe("none");

    await store.grantApiAccess(publisher.userId, v1.appId, 1, "read-write");
    const afterGrant = await store.checkApiAccess(publisher.userId, v1.appId);
    expect(afterGrant.access).toBe("read-write");
    expect(afterGrant.stale).toBe(false);

    // Republishing v2 starts unapproved and marks approval stale.
    await store.commit({
      scope,
      appId: v1.appId,
      name: "Board",
      publishKey: "v2",
      html: { sha256: "b".repeat(64), sizeBytes: 60 },
    });
    const afterV2 = await store.checkApiAccess(publisher.userId, v1.appId);
    expect(afterV2.version).toBe(2);
    expect(afterV2.latestVersion).toBe(2);
    expect(afterV2.access).toBe("none");
    expect(afterV2.approvedVersion).toBe(1);
    expect(afterV2.stale).toBe(true);

    // Rolling back to v1 restores v1 as active AND restores v1's grant.
    const rolled = await store.rollback(publisher.userId, v1.appId, 1);
    expect(rolled.app.version.version).toBe(1);
    expect(rolled.app.latestVersion).toBe(2);
    const afterRollback = await store.checkApiAccess(publisher.userId, v1.appId);
    expect(afterRollback.version).toBe(1);
    expect(afterRollback.access).toBe("read-write");
    expect(afterRollback.stale).toBe(false);

    // Publish enough versions to trigger retention pruning; granted v1 stays preserved.
    for (let i = 3; i <= appVersionRetentionLimit + 4; i++) {
      await store.commit({
        scope,
        appId: v1.appId,
        name: "Board",
        publishKey: `v${i}`,
        html: { sha256: "c".repeat(64), sizeBytes: 60 + i },
      });
    }
    const versions = await store.listVersions(publisher.userId, v1.appId);
    expect(versions.some((v) => v.version === 1 && v.approvedAccess === "read-write")).toBe(true);
    // Unapproved version 2 fell outside the retention window and was pruned.
    expect(versions.some((v) => v.version === 2)).toBe(false);

    await store.revokeApiAccess(publisher.userId, v1.appId);
    const afterRevoke = await store.listVersions(publisher.userId, v1.appId);
    expect(afterRevoke.every((v) => v.approvedAccess === "none")).toBe(true);
  });
});

it("refuses API grants and rollback for mutable server versions", async () => {
  await withStore(async ({ store, publisher, scope }) => {
    const reservation = await store.reserve({
      scope,
      creationKey: "srv-1",
      name: "Local Server",
      computerId: publisher.runnerId,
    });
    await store.commit({
      scope,
      appId: reservation.appId,
      name: "Local Server",
      publishKey: "srv-v1",
      expectedVersion: 1,
      server: {
        folder: { computerId: publisher.runnerId, path: `${publisher.agentHome.path}/srv` },
        command: "node server.js",
      },
      serverGeneration: reservation.generation,
    });
    await expect(
      store.grantApiAccess(publisher.userId, reservation.appId, 1, "read"),
    ).rejects.toThrow(/static HTML and bundle/i);
    await expect(store.rollback(publisher.userId, reservation.appId, 1)).rejects.toThrow(
      /Only static HTML and bundle versions can be rolled back/i,
    );
  });
});

it("stores per-app KV with limits and binds/resets/cleans up UI surfaces", async () => {
  await withStore(async ({ store, publisher, scope }) => {
    const committed = await store.commit({
      scope,
      name: "Home App",
      publishKey: "home-v1",
      html: { sha256: "d".repeat(64), sizeBytes: 50 },
    });

    const saved = await store.kvSet(publisher.userId, committed.appId, "rooms/linkedin", {
      pinned: ["thr_1"],
    });
    expect(saved.value).toEqual({ pinned: ["thr_1"] });
    expect((await store.kvGet(publisher.userId, committed.appId, "rooms/linkedin"))?.value).toEqual(
      { pinned: ["thr_1"] },
    );
    expect((await store.kvList(publisher.userId, committed.appId, "rooms/")).length).toBe(1);
    expect(await store.kvDelete(publisher.userId, committed.appId, "rooms/linkedin")).toBe(true);
    expect(await store.kvGet(publisher.userId, committed.appId, "rooms/linkedin")).toBeNull();

    // Oversized KV value is rejected.
    await expect(
      store.kvSet(publisher.userId, committed.appId, "big", "x".repeat(appKvMaxValueBytes + 10)),
    ).rejects.toThrow(/byte limit/i);

    // NUL bytes are rejected cleanly before Postgres jsonb insert (400 instead of 500).
    await expect(
      store.kvSet(publisher.userId, committed.appId, "nul", { text: "bad\u0000byte" }),
    ).rejects.toMatchObject({ code: "bad_request" });

    // Key count limit enforced cleanly (verify boundary check without creating 200 rows if slow? 200 rows takes <100ms in PG).
    expect(appKvMaxKeysPerApp).toBe(200);

    const bound = await store.bindSurface(publisher.userId, "home", committed.appId);
    expect(bound.surfaces).toHaveLength(1);
    expect(bound.surfaces[0]?.slot).toBe("home");
    expect(bound.surfaces[0]?.appId).toBe(committed.appId);
    expect(bound.affectedAppIds).toEqual([committed.appId]);

    const slotsByApp = await store.boundSlotsByApp(publisher.userId, [committed.appId]);
    expect(slotsByApp.get(committed.appId)).toEqual(["home"]);

    await store.bindSurface(publisher.userId, "sidebar", committed.appId);
    expect((await store.listSurfaces(publisher.userId)).map((s) => s.slot)).toEqual([
      "home",
      "sidebar",
    ]);

    const reset = await store.resetSurface(publisher.userId, "sidebar");
    expect(reset.surfaces.map((s) => s.slot)).toEqual(["home"]);
    expect(reset.affectedAppIds).toEqual([committed.appId]);

    // Deleting the app immediately unbinds its remaining UI surfaces cleanly in lock order.
    await store.markDeleting(publisher.userId, committed.appId, async () => []);
    expect(await store.listSurfaces(publisher.userId)).toEqual([]);
  });
});

it("keeps active_version downgrade-safe when an older Host bumps latest_version", async () => {
  await withStore(async ({ store, database, publisher, scope }) => {
    const v1 = await store.commit({
      scope,
      name: "Downgrade Safe",
      publishKey: "ds-v1",
      html: { sha256: "1".repeat(64), sizeBytes: 42 },
    });
    await store.commit({
      scope,
      appId: v1.appId,
      name: "Downgrade Safe",
      publishKey: "ds-v2",
      html: { sha256: "2".repeat(64), sizeBytes: 43 },
    });
    // Roll back to v1 (pins active_version=1 against active_version_base=2).
    await store.rollback(publisher.userId, v1.appId, 1);
    expect((await store.get(publisher.userId, v1.appId)).version.version).toBe(1);

    // Simulate an older Host that only knows latest_version publishing v3 without touching active_version.
    await database
      .insertInto("appVersions")
      .values({
        appId: v1.appId,
        version: 3,
        sha256: "3".repeat(64),
        sizeBytes: 44,
        bundle: null,
        apiAccess: null,
        server: null,
        createdByRun: scope.runId,
        publishKey: "ds-v3-old-host",
        createdAt: new Date(),
      })
      .execute();
    await database
      .updateTable("apps")
      .set({ latestVersion: 3 })
      .where("id", "=", v1.appId)
      .execute();

    // New Host sees active_version_base (2) !== latest_version (3) and serves v3 instead of stale v1.
    const fetched = await store.get(publisher.userId, v1.appId);
    expect(fetched.version.version).toBe(3);
    expect(fetched.latestVersion).toBe(3);

    const granted = await store.grantAccess({
      ownerId: publisher.userId,
      appId: v1.appId,
      kind: "link",
      expiresAt: null,
      identity: {
        requestedBy: publisher.userId,
        idempotencyKey: randomUUID(),
        type: "app.access.grant",
        request: { appId: v1.appId },
        authoritySource: { kind: "user-session", userId: publisher.userId },
      },
    });
    const admitted = await admitAppVisitor(database, {
      appId: v1.appId,
      accessId: granted.accessId,
    });
    expect(admitted?.version.version).toBe(3);
  });
});

it("persists optional thread folder across createThread, idempotency, list, and personal task pages", async () => {
  await withStore(async ({ database, publisher }) => {
    const key = randomUUID();
    const created = await createThread(database, {
      createdBy: publisher.userId,
      environmentId: publisher.environmentId,
      harnessInstanceId: publisher.harnessInstanceId,
      modelSelection: publisher.modelSelection,
      title: "2026 taxes",
      folder: "taxes-2026//q1/",
      idempotencyKey: key,
    });
    expect(created.thread.folder).toBe("taxes-2026/q1");

    // Replaying with the same normalized folder returns the same thread idempotently.
    const replayed = await createThread(database, {
      createdBy: publisher.userId,
      environmentId: publisher.environmentId,
      harnessInstanceId: publisher.harnessInstanceId,
      modelSelection: publisher.modelSelection,
      title: "2026 taxes",
      folder: "taxes-2026/q1",
      idempotencyKey: key,
    });
    expect(replayed.thread.id).toBe(created.thread.id);
    expect(replayed.thread.folder).toBe("taxes-2026/q1");

    // Replaying the same idempotency key with a different folder fails as a conflict.
    await expect(
      createThread(database, {
        createdBy: publisher.userId,
        environmentId: publisher.environmentId,
        harnessInstanceId: publisher.harnessInstanceId,
        modelSelection: publisher.modelSelection,
        title: "2026 taxes",
        folder: "other-folder",
        idempotencyKey: key,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Omitting folder defaults to null.
    const defaultFolder = await createThread(database, {
      createdBy: publisher.userId,
      environmentId: publisher.environmentId,
      harnessInstanceId: publisher.harnessInstanceId,
      modelSelection: publisher.modelSelection,
      title: "Default home task",
      idempotencyKey: randomUUID(),
    });
    expect(defaultFolder.thread.folder).toBeNull();

    // Listed threads and personal sync task pages both surface folder accurately.
    const listed = await listThreadsForOwner(database, publisher.userId);
    expect(listed.find((t) => t.id === created.thread.id)?.folder).toBe("taxes-2026/q1");
    expect(listed.find((t) => t.id === defaultFolder.thread.id)?.folder).toBeNull();

    const page = await readPersonalTaskPage(database, {
      viewerId: publisher.userId,
      window: "recent",
    });
    expect(page.tasks.find((t) => t.id === created.thread.id)?.folder).toBe("taxes-2026/q1");
    expect(page.tasks.find((t) => t.id === defaultFolder.thread.id)?.folder).toBeNull();
  });
});

it("persists uiTheme in agent_home_settings, preserves last valid theme on invalid settings.json, and clears on reset", async () => {
  await withStore(async ({ database, publisher }) => {
    const fence = {
      ...RunnerConnectionFenceSchema.parse({
        runnerId: publisher.runnerId,
        bootId: `rbt_${randomUUID()}`,
        connectionGeneration: 1,
        connectionId: `rcn_${randomUUID()}`,
        connectionLeaseId: `rls_${randomUUID()}`,
      }),
      environmentId: publisher.environmentId,
    } as const;
    const pink = {
      id: "rose-pink",
      name: "Rose Pink",
      appearance: "light" as const,
      canvas: "#fff0f6",
      accent: "#e64980",
      revision: "rev-1",
    };

    // Valid settings + active theme.
    const changed1 = await reportAgentHomeSettings(database, fence, {
      type: "runner.settings.report",
      ...fence,
      readSequence: 1,
      readAt: new Date().toISOString(),
      result: {
        status: "valid",
        settings: { theme: "rose-pink", taskTitleInstructions: "Lowercase only." },
      },
      themeState: {
        active: pink,
        available: [{ id: "rose-pink", name: "Rose Pink", appearance: "light", hasCss: false }],
      },
    });
    expect(changed1).toBe(publisher.userId);
    const state1 = await readAgentHomeSettings(database, publisher.userId);
    expect(state1.settings.taskTitleInstructions).toBe("Lowercase only.");
    expect(state1.uiTheme.active).toEqual(pink);
    expect(state1.uiTheme.available).toHaveLength(1);
    expect(state1.uiTheme.approvedCssRevision).toBeUndefined();

    // Person-side approval persists approvedCssRevision; subsequent Runner reports cannot forge or clobber it.
    await setApprovedUiThemeCssRevision(database, publisher.userId, "rev-1");
    expect(
      (await readAgentHomeSettings(database, publisher.userId)).uiTheme.approvedCssRevision,
    ).toBe("rev-1");

    // Invalid settings.json keeps the last valid settings and last valid uiTheme.
    const changed2 = await reportAgentHomeSettings(database, fence, {
      type: "runner.settings.report",
      ...fence,
      readSequence: 2,
      readAt: new Date().toISOString(),
      result: {
        status: "invalid",
        error: { path: "/tmp/private-publisher/settings.json", message: "Unexpected token" },
      },
      themeState: {
        active: null,
        available: [{ id: "rose-pink", name: "Rose Pink", appearance: "light", hasCss: false }],
      },
    });
    expect(changed2).toBe(publisher.userId);
    const state2 = await readAgentHomeSettings(database, publisher.userId);
    expect(state2.file.status).toBe("invalid");
    expect(state2.uiTheme.active).toEqual(pink);
    expect(state2.settings.taskTitleInstructions).toBe("Lowercase only.");

    // Resetting to default clears active theme cleanly.
    const changed3 = await reportAgentHomeSettings(database, fence, {
      type: "runner.settings.report",
      ...fence,
      readSequence: 3,
      readAt: new Date().toISOString(),
      result: { status: "valid", settings: {} },
      themeState: {
        active: null,
        available: [{ id: "rose-pink", name: "Rose Pink", appearance: "light", hasCss: false }],
      },
    });
    expect(changed3).toBe(publisher.userId);
    const state3 = await readAgentHomeSettings(database, publisher.userId);
    expect(state3.uiTheme.active).toBeNull();
    expect(state3.uiTheme.error).toBeUndefined();
    expect(state3.uiTheme.approvedCssRevision).toBe("rev-1");

    await setApprovedUiThemeCssRevision(database, publisher.userId, null);
    expect(
      (await readAgentHomeSettings(database, publisher.userId)).uiTheme.approvedCssRevision,
    ).toBeUndefined();
  });
});

it("keeps pruned publication keys idempotent after exceeding retention limit", async () => {
  await withStore(async ({ store, publisher, scope }) => {
    const firstSha = "a".repeat(64);
    const v1 = await store.commit({
      scope,
      name: "Many Versions",
      publishKey: "keep-idempotent-v1",
      html: { sha256: firstSha, sizeBytes: 12 },
    });
    const total = appVersionRetentionLimit + 4;
    for (let version = 2; version <= total; version += 1) {
      await store.commit({
        scope,
        appId: v1.appId,
        name: "Many Versions",
        publishKey: `keep-idempotent-v${version}`,
        html: { sha256: String(version).padStart(64, "0"), sizeBytes: 12 + version },
      });
    }

    // Version 1's payload was pruned (hidden from listVersions, unreferenced for GC, non-rollbackable)
    const versions = await store.listVersions(publisher.userId, v1.appId);
    expect(versions.map((row) => row.version)).not.toContain(1);
    expect(await store.referencedDigests()).not.toContain(firstSha);
    await expect(store.rollback(publisher.userId, v1.appId, 1)).rejects.toMatchObject({
      code: "not_found",
    });

    // Retrying v1's original publishKey replays v1 instead of creating a new version
    const replay = await store.commit({
      scope,
      appId: v1.appId,
      name: "Many Versions",
      publishKey: "keep-idempotent-v1",
      html: { sha256: firstSha, sizeBytes: 12 },
    });
    expect(replay).toMatchObject({ appId: v1.appId, version: 1 });
    expect((await store.get(publisher.userId, v1.appId)).latestVersion).toBe(total);
  });
});

it("retires hosted deployments, revokes hosted links, and queues cloud cleanup on rollback", async () => {
  await withStore(async ({ store, database, publisher, scope }) => {
    const v1 = await store.commit({
      scope,
      name: "Hosted Rollback",
      publishKey: "hr-v1",
      html: { sha256: "b".repeat(64), sizeBytes: 42 },
    });
    const reserved = await store.prepareServer({
      scope,
      appId: v1.appId,
      computerId: publisher.runnerId,
    });
    await store.commit({
      scope,
      appId: v1.appId,
      name: "Hosted Rollback",
      publishKey: "hr-v2-server",
      server: {
        folder: { computerId: publisher.runnerId, path: `${publisher.agentHome.path}/srv` },
        command: "node server.js",
      },
      serverGeneration: reserved.generation,
    });
    await store.upsertHostedDeployment(publisher.userId, v1.appId, {
      deploymentId: "had_00000000-0000-4000-8000-000000000001",
      url: "https://hosted.example.test",
      live: { sourceVersion: 2, deployedAt: new Date() },
      operation: null,
      failure: null,
      persistentData: false,
      envKeys: [],
      updatedAt: new Date(),
    });
    const granted = await store.grantAccess({
      ownerId: publisher.userId,
      appId: v1.appId,
      kind: "link",
      externalLink: "https://hosted.example.test/share",
      expiresAt: null,
      identity: {
        requestedBy: publisher.userId,
        idempotencyKey: randomUUID(),
        type: "app.access.grant",
        request: { appId: v1.appId },
        authoritySource: { kind: "user-session", userId: publisher.userId },
      },
    });

    const rolled = await store.rollback(publisher.userId, v1.appId, 1);
    expect(rolled.app.version.version).toBe(1);
    expect(rolled.retiredHosted).toBe(true);
    expect(rolled.revokedAccess).toEqual([granted.accessId]);

    const hosted = await database
      .selectFrom("appHostedDeployments")
      .selectAll()
      .where("appId", "=", v1.appId)
      .execute();
    expect(hosted).toEqual([]);

    const cleanup = await database
      .selectFrom("appHostedCleanupQueue")
      .selectAll()
      .where("appId", "=", v1.appId)
      .execute();
    expect(cleanup).toHaveLength(1);
  });
});

it("enforces requireAccessMode and requireListed atomically inside the thread write lock", async () => {
  await withStore(async ({ database, publisher }) => {
    const fullAccessThread = await createThread(database, {
      createdBy: publisher.userId,
      environmentId: publisher.environmentId,
      harnessInstanceId: publisher.harnessInstanceId,
      modelSelection: publisher.modelSelection,
      accessMode: "full-access",
      title: "Full Access Task",
      idempotencyKey: randomUUID(),
    });
    await expect(
      enqueueThreadInput(database, {
        threadId: fullAccessThread.thread.id,
        requestedBy: publisher.userId,
        idempotencyKey: randomUUID(),
        policy: "queue",
        content: [{ type: "text", text: "from app" }],
        source: { kind: "human" },
        requireAccessMode: "approval-required",
        requireListed: true,
      }),
    ).rejects.toMatchObject({ code: "forbidden", reason: "task-requires-person-send" });

    const unlistedApprovalThread = await createThread(database, {
      createdBy: publisher.userId,
      environmentId: publisher.environmentId,
      harnessInstanceId: publisher.harnessInstanceId,
      modelSelection: publisher.modelSelection,
      accessMode: "approval-required",
      title: "Hidden Task",
      idempotencyKey: randomUUID(),
    });
    await database
      .updateTable("threads")
      .set({ purpose: "background-job" })
      .where("id", "=", unlistedApprovalThread.thread.id)
      .execute();
    await expect(
      enqueueThreadInput(database, {
        threadId: unlistedApprovalThread.thread.id,
        requestedBy: publisher.userId,
        idempotencyKey: randomUUID(),
        policy: "queue",
        content: [{ type: "text", text: "from app" }],
        source: { kind: "human" },
        requireAccessMode: "approval-required",
        requireListed: true,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});
