import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { commitPersonalMutation, installPersonalMutationHooks } from "./personal-mutation.js";
import { createDatabase } from "./connection.js";
import { PluginStore } from "./plugin-store.js";
import { publishTestPlugin } from "./plugin-publication.test-support.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { cloneTestDatabase } from "./test-database.test-support.js";
import { createThread } from "./thread-store.js";

async function withStore(
  test: (fixture: {
    store: PluginStore;
    database: ReturnType<typeof createDatabase<DatabaseSchema>>;
    publisher: Awaited<ReturnType<typeof seedPrivatePublisher>>;
    assertInvariant: () => Promise<void>;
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
  const assertInvariant = async () => {
    const violations = await database
      .selectFrom("transcriptItems as item")
      .innerJoin("plugins as plugin", "plugin.id", "item.pluginId")
      .leftJoin("pluginVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .select(["item.id", "plugin.id as pluginId", "plugin.deleting", "version.pageSource"])
      .where("item.kind", "=", "plugin")
      .where("item.visible", "=", true)
      .where((eb) =>
        eb.or([
          eb("plugin.deleting", "=", true),
          eb("plugin.activeVersion", "is", null),
          eb("version.pageSource", "is", null),
        ]),
      )
      .execute();
    expect(violations).toEqual([]);
  };
  try {
    const publisher = await seedPrivatePublisher(seed);
    const store = new PluginStore(database);
    await test({ store, database, publisher, assertInvariant });
  } finally {
    await seed.destroy();
    await database.destroy();
    await clone.drop();
  }
}

const staticPage = (hex: string) => ({
  pageSource: "pages" as const,
  pages: { sha256: hex.repeat(64), sizeBytes: 42 },
});

const pagelessSandbox = (deploymentId: string) => ({
  pageSource: null,
  sandbox: {
    deploymentId,
    buildId: `build-${deploymentId}`,
    sourceCommit: "0".repeat(40),
    sourceRef: `deployments/${deploymentId}/source.json`,
    hasPage: false,
  },
});

const pagedSandbox = (deploymentId: string) => ({
  pageSource: "sandbox" as const,
  sandbox: {
    deploymentId,
    buildId: `build-${deploymentId}`,
    sourceCommit: "0".repeat(40),
    sourceRef: `deployments/${deploymentId}/source.json`,
    hasPage: true,
  },
});

it("enforces the plugin-card page invariant across publish, rollback, rename, and deletion", async () => {
  await withStore(async ({ store, database, publisher, assertInvariant }) => {
    const threadA = publisher.threadId;
    const threadB = (
      await createThread(database, {
        createdBy: publisher.userId,
        environmentId: publisher.environmentId,
        harnessInstanceId: publisher.harnessInstanceId,
        modelSelection: publisher.modelSelection,
        title: "Second thread",
        idempotencyKey: randomUUID(),
      })
    ).thread.id;
    const cardsOf = (pluginId: string) =>
      database
        .selectFrom("transcriptItems")
        .select(["id", "threadId", "visible", "position", "view"])
        .where("pluginId", "=", pluginId)
        .orderBy("id")
        .execute();
    const changesOf = (entityId: string) =>
      database
        .selectFrom("clientChanges")
        .select(["scopeKey", "operation"])
        .where("entityKind", "=", "item")
        .where("entityId", "=", entityId)
        .orderBy("sequence")
        .execute();

    // 1. Publishing a pageless sandbox plugin creates no transcript card at all.
    const dataOnly = await publishTestPlugin(database, {
      ownerId: publisher.userId,
      threadId: threadA,
      runId: publisher.runId,
      name: "Employees",
      publishKey: "emp-v1",
      ...pagelessSandbox("dep-emp-1"),
    });
    expect(await cardsOf(dataOnly.pluginId)).toEqual([]);
    await assertInvariant();

    // 2. Adding a page from a non-thread publish (e.g. Settings) never retroactively injects into thread A.
    await publishTestPlugin(database, {
      ownerId: publisher.userId,
      pluginId: dataOnly.pluginId,
      threadId: null,
      runId: null,
      name: "Employees",
      publishKey: "emp-v2",
      ...pagedSandbox("dep-emp-2"),
    });
    expect(await cardsOf(dataOnly.pluginId)).toEqual([]);
    await assertInvariant();

    // 3. Publishing a page from thread B creates a card keyed by (threadB, pluginId) only.
    await publishTestPlugin(database, {
      ownerId: publisher.userId,
      pluginId: dataOnly.pluginId,
      threadId: threadB,
      runId: null,
      name: "Employees",
      publishKey: "emp-v3",
      ...pagedSandbox("dep-emp-3"),
    });
    const [cardB] = await cardsOf(dataOnly.pluginId);
    expect(cardB).toMatchObject({
      id: `app:${threadB}:${dataOnly.pluginId}`,
      threadId: threadB,
      visible: true,
      view: { title: "Employees", version: 3 },
    });
    const originalPosB = cardB!.position;
    expect(originalPosB).not.toBeNull();
    await assertInvariant();

    // 4. Rename updates visible card title AND preserves version in view.
    await store.rename(publisher.userId, dataOnly.pluginId, "Team Roster");
    expect(await cardsOf(dataOnly.pluginId)).toEqual([
      expect.objectContaining({
        id: cardB!.id,
        visible: true,
        position: originalPosB,
        view: { title: "Team Roster", version: 3 },
      }),
    ]);

    // 5. Publishing a pageless version hides the card with a sync `remove` while keeping position.
    await publishTestPlugin(database, {
      ownerId: publisher.userId,
      pluginId: dataOnly.pluginId,
      threadId: threadB,
      runId: null,
      name: "Team Roster",
      publishKey: "emp-v4",
      ...pagelessSandbox("dep-emp-4"),
    });
    expect(await cardsOf(dataOnly.pluginId)).toEqual([
      expect.objectContaining({
        id: cardB!.id,
        visible: false,
        position: originalPosB,
      }),
    ]);
    expect((await changesOf(cardB!.id)).at(-1)).toEqual({
      scopeKey: `thread:${threadB}`,
      operation: "remove",
    });
    await assertInvariant();

    // 6. Renaming while pageless does not resurface hidden cards.
    await store.rename(publisher.userId, dataOnly.pluginId, "Renamed While Pageless");
    expect(await cardsOf(dataOnly.pluginId)).toEqual([
      expect.objectContaining({ id: cardB!.id, visible: false, position: originalPosB }),
    ]);
    await assertInvariant();

    // 7. Rolling back to v3 (paged) restores the hidden card at its exact original position.
    await commitPersonalMutation(database, (tx) =>
      store.activateVersion(tx, {
        ownerId: publisher.userId,
        pluginId: dataOnly.pluginId,
        version: 3,
        expectedVersion: 4,
      }),
    );
    expect(await cardsOf(dataOnly.pluginId)).toEqual([
      expect.objectContaining({
        id: cardB!.id,
        visible: true,
        position: originalPosB,
        view: { title: "Renamed While Pageless", version: 3 },
      }),
    ]);
    expect((await changesOf(cardB!.id)).at(-1)).toEqual({
      scopeKey: `thread:${threadB}`,
      operation: "upsert",
    });
    await assertInvariant();

    // 8. Rolling back to v1 (pageless) hides the card again cleanly.
    await commitPersonalMutation(database, (tx) =>
      store.activateVersion(tx, {
        ownerId: publisher.userId,
        pluginId: dataOnly.pluginId,
        version: 1,
        expectedVersion: 3,
      }),
    );
    expect(await cardsOf(dataOnly.pluginId)).toEqual([
      expect.objectContaining({ id: cardB!.id, visible: false, position: originalPosB }),
    ]);
    await assertInvariant();

    // 9. Restoring to v3 then markDeleting hides the card via the same reconciler.
    await commitPersonalMutation(database, (tx) =>
      store.activateVersion(tx, {
        ownerId: publisher.userId,
        pluginId: dataOnly.pluginId,
        version: 3,
        expectedVersion: 1,
      }),
    );
    await store.markDeleting(publisher.userId, dataOnly.pluginId);
    expect(await cardsOf(dataOnly.pluginId)).toEqual([
      expect.objectContaining({ id: cardB!.id, visible: false }),
    ]);
    expect((await changesOf(cardB!.id)).at(-1)).toEqual({
      scopeKey: `thread:${threadB}`,
      operation: "remove",
    });
    await assertInvariant();
  });
});

it("avoids legacy app:<pluginId> ID collisions across threads after a hide/restore cycle", async () => {
  await withStore(async ({ database, publisher, assertInvariant }) => {
    const threadA = publisher.threadId;
    const threadB = (
      await createThread(database, {
        createdBy: publisher.userId,
        environmentId: publisher.environmentId,
        harnessInstanceId: publisher.harnessInstanceId,
        modelSelection: publisher.modelSelection,
        title: "Thread B",
        idempotencyKey: randomUUID(),
      })
    ).thread.id;
    const v1 = await publishTestPlugin(database, {
      ownerId: publisher.userId,
      threadId: threadA,
      runId: publisher.runId,
      name: "Legacy",
      publishKey: "legacy-v1",
      ...staticPage("1"),
    });
    // Rewrite thread A's card ID to the legacy `app:<pluginId>` format as upgraded DBs have.
    await database
      .updateTable("transcriptItems")
      .set({ id: `app:${v1.pluginId}` })
      .where("pluginId", "=", v1.pluginId)
      .execute();

    // Hide thread A's legacy card by publishing a pageless version.
    await publishTestPlugin(database, {
      ownerId: publisher.userId,
      pluginId: v1.pluginId,
      threadId: threadA,
      runId: publisher.runId,
      name: "Legacy",
      publishKey: "legacy-v2",
      ...pagelessSandbox("dep-legacy-2"),
    });
    await assertInvariant();

    // Publish a paged version from thread B: thread B gets `app:<threadB>:<pluginId>`,
    // and thread A's legacy `app:<pluginId>` restores in thread A without colliding.
    await publishTestPlugin(database, {
      ownerId: publisher.userId,
      pluginId: v1.pluginId,
      threadId: threadB,
      runId: null,
      name: "Legacy",
      publishKey: "legacy-v3",
      ...pagedSandbox("dep-legacy-3"),
    });
    const cards = await database
      .selectFrom("transcriptItems")
      .select(["id", "threadId", "visible"])
      .where("pluginId", "=", v1.pluginId)
      .orderBy("threadId")
      .execute();
    expect(cards).toHaveLength(2);
    expect(cards).toContainEqual({
      id: `app:${v1.pluginId}`,
      threadId: threadA,
      visible: true,
    });
    expect(cards).toContainEqual({
      id: `app:${threadB}:${v1.pluginId}`,
      threadId: threadB,
      visible: true,
    });
    await assertInvariant();
  });
});

it("cleans up stale pageless cards on startup reconcileCards and restores legacy cards on settlePageDeclaration", async () => {
  await withStore(async ({ store, database, publisher, assertInvariant }) => {
    const stale = await publishTestPlugin(database, {
      ownerId: publisher.userId,
      threadId: publisher.threadId,
      runId: publisher.runId,
      name: "Stale Data Plugin",
      publishKey: "stale-v1",
      ...pagelessSandbox("dep-stale-1"),
    });
    const legacyUnknown = await publishTestPlugin(database, {
      ownerId: publisher.userId,
      threadId: publisher.threadId,
      runId: publisher.runId,
      name: "Legacy Sandbox",
      publishKey: "legacy-unknown-v1",
      ...pagelessSandbox("dep-unknown-1"),
    });
    // Simulate a pre-fix DB where a pageless plugin AND a legacy `hasPage: null` plugin both had visible cards.
    await database
      .updateTable("pluginVersions")
      .set({
        sandbox: {
          deploymentId: "dep-unknown-1",
          buildId: "build-dep-unknown-1",
          sourceCommit: "0".repeat(40),
          sourceRef: "deployments/dep-unknown-1/source.json",
          hasPage: null,
        } as never,
      })
      .where("pluginId", "=", legacyUnknown.pluginId)
      .where("version", "=", 1)
      .execute();
    const staleCardId = `app:${stale.pluginId}`;
    const legacyCardId = `app:${legacyUnknown.pluginId}`;
    const now = new Date();
    await database
      .insertInto("transcriptItems")
      .values([
        {
          id: staleCardId,
          threadId: publisher.threadId,
          runId: publisher.runId,
          attemptId: null,
          nodeId: null,
          kind: "plugin",
          position: "900",
          revision: "1",
          visible: true,
          isTurnStart: false,
          createdAt: now,
          pluginId: stale.pluginId,
          view: { title: "Stale Data Plugin", version: 1 },
        },
        {
          id: legacyCardId,
          threadId: publisher.threadId,
          runId: publisher.runId,
          attemptId: null,
          nodeId: null,
          kind: "plugin",
          position: "901",
          revision: "1",
          visible: true,
          isTurnStart: false,
          createdAt: now,
          pluginId: legacyUnknown.pluginId,
          view: { title: "Legacy Sandbox", version: 1 },
        },
      ])
      .execute();

    // Startup reconciliation hides ONLY definitively pageless cards, leaving legacy `hasPage: null`
    // cards untouched for `settlePageDeclaration` so they never flicker off on boot.
    expect(await store.reconcileCards(publisher.userId)).toBe(1);
    // Idempotent on second run.
    expect(await store.reconcileCards(publisher.userId)).toBe(0);

    const staleRemoved = await database
      .selectFrom("clientChanges")
      .select("operation")
      .where("entityKind", "=", "item")
      .where("entityId", "=", staleCardId)
      .orderBy("sequence", "desc")
      .executeTakeFirst();
    expect(staleRemoved).toEqual({ operation: "remove" });
    expect(
      await database
        .selectFrom("transcriptItems")
        .select(["visible", "position"])
        .where("id", "=", legacyCardId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ visible: true, position: "901" });

    // Settling the legacy sandbox declaration to `hasPage: false` hides its card with a `remove` delta.
    expect(await store.settlePageDeclaration(legacyUnknown.pluginId, "dep-unknown-1", false)).toBe(
      true,
    );
    // Re-settling is a no-op.
    expect(await store.settlePageDeclaration(legacyUnknown.pluginId, "dep-unknown-1", false)).toBe(
      false,
    );
    expect(
      await database
        .selectFrom("transcriptItems")
        .select(["visible", "position"])
        .where("id", "=", legacyCardId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ visible: false, position: "901" });
    expect(
      await database
        .selectFrom("clientChanges")
        .select("operation")
        .where("entityKind", "=", "item")
        .where("entityId", "=", legacyCardId)
        .orderBy("sequence", "desc")
        .executeTakeFirst(),
    ).toEqual({ operation: "remove" });

    // Settling a hidden legacy card to `hasPage: true` restores it at its original position,
    // while settling a non-active version changes no cards.
    const legacyPaged = await publishTestPlugin(database, {
      ownerId: publisher.userId,
      threadId: publisher.threadId,
      runId: publisher.runId,
      name: "Legacy Paged",
      publishKey: "legacy-paged-v1",
      ...pagelessSandbox("dep-legacy-paged-1"),
    });
    await publishTestPlugin(database, {
      ownerId: publisher.userId,
      pluginId: legacyPaged.pluginId,
      threadId: publisher.threadId,
      runId: publisher.runId,
      name: "Legacy Paged",
      publishKey: "legacy-paged-v2",
      ...pagelessSandbox("dep-legacy-paged-2"),
    });
    await database
      .updateTable("pluginVersions")
      .set({
        sandbox: {
          deploymentId: "dep-legacy-paged-1",
          buildId: "build-1",
          sourceCommit: "0".repeat(40),
          sourceRef: "deployments/dep-legacy-paged-1/source.json",
          hasPage: null,
        } as never,
      })
      .where("pluginId", "=", legacyPaged.pluginId)
      .where("version", "=", 1)
      .execute();
    // Settling inactive v1 updates its metadata but does not create or show a card while v2 is active.
    expect(
      await store.settlePageDeclaration(legacyPaged.pluginId, "dep-legacy-paged-1", true),
    ).toBe(true);
    expect(
      await database
        .selectFrom("transcriptItems")
        .select("id")
        .where("pluginId", "=", legacyPaged.pluginId)
        .execute(),
    ).toEqual([]);

    // Startup `reconcileCards` restore arm: a hidden card on a paged plugin is restored,
    // and a visible card on a deleting plugin is hidden.
    const paged = await publishTestPlugin(database, {
      ownerId: publisher.userId,
      threadId: publisher.threadId,
      runId: publisher.runId,
      name: "Paged Restore",
      publishKey: "paged-restore-v1",
      ...staticPage("3"),
    });
    const pagedCardId = `app:${publisher.threadId}:${paged.pluginId}`;
    await database
      .updateTable("transcriptItems")
      .set({ visible: false })
      .where("id", "=", pagedCardId)
      .execute();
    expect(await store.reconcileCards(publisher.userId)).toBe(1);
    expect(
      await database
        .selectFrom("transcriptItems")
        .select("visible")
        .where("id", "=", pagedCardId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ visible: true });

    await database
      .updateTable("plugins")
      .set({ deleting: true })
      .where("id", "=", paged.pluginId)
      .execute();
    expect(await store.reconcileCards(publisher.userId)).toBe(1);
    expect(
      await database
        .selectFrom("transcriptItems")
        .select("visible")
        .where("id", "=", pagedCardId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ visible: false });

    // Stale pageless plugin's card remains hidden; settling a non-existent deployment returns false.
    expect(
      await store.settlePageDeclaration(stale.pluginId, `missing-${randomUUID()}`, false),
    ).toBe(false);
    await assertInvariant();
  });
});

it("stages show-then-hide cleanly within a single Personal mutation and moves a hidden card to tail on same-thread republish", async () => {
  await withStore(async ({ store, database, publisher, assertInvariant }) => {
    const v1 = await publishTestPlugin(database, {
      ownerId: publisher.userId,
      threadId: publisher.threadId,
      runId: publisher.runId,
      name: "Staged",
      publishKey: "staged-v1",
      ...pagedSandbox("dep-staged-1"),
    });
    await publishTestPlugin(database, {
      ownerId: publisher.userId,
      pluginId: v1.pluginId,
      threadId: publisher.threadId,
      runId: publisher.runId,
      name: "Staged",
      publishKey: "staged-v2",
      ...pagelessSandbox("dep-staged-2"),
    });
    const cardId = `app:${publisher.threadId}:${v1.pluginId}`;
    const hiddenBefore = await database
      .selectFrom("transcriptItems")
      .select(["visible", "position"])
      .where("id", "=", cardId)
      .executeTakeFirstOrThrow();
    expect(hiddenBefore.visible).toBe(false);

    // Show (activate v1) then hide (activate v2) inside ONE Personal mutation: final state is hidden with a `remove` delta.
    await commitPersonalMutation(database, async (tx) => {
      await store.activateVersion(tx, {
        ownerId: publisher.userId,
        pluginId: v1.pluginId,
        version: 1,
        expectedVersion: 2,
      });
      await store.activateVersion(tx, {
        ownerId: publisher.userId,
        pluginId: v1.pluginId,
        version: 2,
        expectedVersion: 1,
      });
    });
    expect(
      await database
        .selectFrom("transcriptItems")
        .select(["visible", "position"])
        .where("id", "=", cardId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ visible: false, position: hiddenBefore.position });
    expect(
      await database
        .selectFrom("clientChanges")
        .select("operation")
        .where("entityKind", "=", "item")
        .where("entityId", "=", cardId)
        .orderBy("sequence", "desc")
        .executeTakeFirst(),
    ).toEqual({ operation: "remove" });
    await assertInvariant();

    // Republishing with a page from the same thread that holds the hidden card moves it to the tail.
    await publishTestPlugin(database, {
      ownerId: publisher.userId,
      pluginId: v1.pluginId,
      threadId: publisher.threadId,
      runId: publisher.runId,
      name: "Staged v3",
      publishKey: "staged-v3",
      ...pagedSandbox("dep-staged-3"),
    });
    const moved = await database
      .selectFrom("transcriptItems")
      .select(["visible", "position", "view"])
      .where("id", "=", cardId)
      .executeTakeFirstOrThrow();
    expect(moved.visible).toBe(true);
    expect(BigInt(moved.position!)).toBeGreaterThan(BigInt(hiddenBefore.position!));
    expect(moved.view).toEqual({ title: "Staged v3", version: 3 });
    await assertInvariant();
  });
});

it("hides a newly created card staged earlier in the same Personal mutation", async () => {
  await withStore(async ({ store, database, publisher, assertInvariant }) => {
    // Start with a pageless v1 plugin that has NO stored card row at all.
    const v1 = await publishTestPlugin(database, {
      ownerId: publisher.userId,
      threadId: publisher.threadId,
      runId: publisher.runId,
      name: "Ephemeral Page",
      publishKey: "ephemeral-v1",
      ...pagelessSandbox("dep-ephemeral-1"),
    });
    const reservation = await store.reserve({
      ownerId: publisher.userId,
      pluginId: v1.pluginId,
      name: "Ephemeral Page",
      callerKey: publisher.runId,
      publishKey: "ephemeral-v2",
      source: { origin: "files" },
      threadId: publisher.threadId,
      runId: publisher.runId,
    });
    if (reservation.kind !== "reserved") throw new Error("Expected fresh reservation");

    // In ONE Personal mutation: commit paged v2 (staging a brand-new card insert) then activate pageless v1.
    await commitPersonalMutation(database, async (tx) => {
      await store.commitVersion(tx, {
        ownerId: publisher.userId,
        pluginId: v1.pluginId,
        nextVersion: reservation.nextVersion,
        callerKey: publisher.runId,
        publishKey: "ephemeral-v2",
        name: "Ephemeral Page",
        threadId: publisher.threadId,
        runId: publisher.runId,
        ...pagedSandbox("dep-ephemeral-2"),
      });
      await store.activateVersion(tx, {
        ownerId: publisher.userId,
        pluginId: v1.pluginId,
        version: 1,
        expectedVersion: 2,
      });
    });

    const cardId = `app:${publisher.threadId}:${v1.pluginId}`;
    const card = await database
      .selectFrom("transcriptItems")
      .select("visible")
      .where("id", "=", cardId)
      .executeTakeFirstOrThrow();
    expect(card).toEqual({ visible: false });
    expect(
      await database
        .selectFrom("clientChanges")
        .select("operation")
        .where("entityKind", "=", "item")
        .where("entityId", "=", cardId)
        .orderBy("sequence", "desc")
        .executeTakeFirst(),
    ).toEqual({ operation: "remove" });
    await assertInvariant();
  });
});
