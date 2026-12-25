import { createId } from "@opensteer/core";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { commitPersonalMutation, installPersonalMutationHooks } from "./personal-mutation.js";
import {
  createPersonalStateFixture,
  expectExactRetainedTotals,
} from "./personal-state.test-support.js";
import {
  authorizedSyncState,
  readPersonalScopeCut,
  withPersonalSyncRead,
} from "./personal-sync-store.js";
import { traceStatements } from "./trace-statements.test-support.js";

test("a replay cut either sees its whole commit or the new retention floor", async () => {
  const fixture = await createPersonalStateFixture("retention-cut");
  const { database, run } = fixture;
  const cutCaptured = Promise.withResolvers<void>();
  const pruneFinished = Promise.withResolvers<void>();
  try {
    const state = await database
      .selectFrom("clientSyncState")
      .selectAll()
      .executeTakeFirstOrThrow();
    const cursor = {
      afterSequence: state.sequence,
      viewerId: run.userId,
      epoch: state.epoch,
      scopeKey: "shell" as const,
      deploymentId: state.deploymentId,
    };
    const head = await commitPersonalMutation(database, async (_tx, mutation) => {
      for (const entityId of ["one", "two"])
        mutation.change({
          scopeKey: "shell",
          entityKind: "task",
          entityId,
          operation: "remove",
        });
      return mutation.sequence;
    });
    // Later commits in another scope fill the feed to its row cap, one row each.
    const fill = 4096 - (state.retainedChangeCount + 2);
    await sql`insert into client_changes(deployment_id,sequence,scope_key,ordinal,entity_kind,entity_id,operation,payload,created_at)
      select ${run.deploymentId}, n+${head}::bigint, 'node:retention-fill', 0, 'item', 'fill-'||n, 'remove', '{}', clock_timestamp()
      from generate_series(1,${fill}) n`.execute(database);
    const filled = (BigInt(head) + BigInt(fill)).toString();
    await database
      .updateTable("clientSyncState")
      .set({ sequence: filled, retainedChangeCount: 4096, retainedChangeBytes: 4096 * 2 })
      .execute();
    const read = {
      viewerId: run.userId,
      scope: { kind: "shell" as const },
      cursor,
      snapshot: async () => {
        throw new Error("Expected replay");
      },
    };
    const oldReplay = withPersonalSyncRead(database, async (tx) => {
      await authorizedSyncState(tx, run.userId);
      cutCaptured.resolve();
      await withTimeout(pruneFinished.promise, 2000, {
        timeoutError: () => new Error("Retention commit did not finish"),
      });
      return readPersonalScopeCut(tx, read);
    });
    await withTimeout(cutCaptured.promise, 2000, {
      timeoutError: () => new Error("Old replay did not capture its cut"),
    });
    await commitPersonalMutation(database, async (_tx, mutation) => {
      mutation.change({
        scopeKey: "node:retention-fill",
        entityKind: "item",
        entityId: "tail",
        operation: "remove",
      });
    });
    pruneFinished.resolve();
    expect(await oldReplay).toMatchObject({
      kind: "replay",
      commits: [
        {
          fromSequence: state.sequence,
          throughSequence: head,
          changes: [{ entityId: "one" }, { entityId: "two" }],
        },
        { fromSequence: head, throughSequence: filled, changes: [] },
      ],
    });
    // One prune frees a whole chunk: 513 rows, rounded up to whole commits.
    const floor = (BigInt(head) + BigInt(511 - state.retainedChangeCount)).toString();
    expect(
      await readPersonalScopeCut(database, { ...read, snapshot: async () => "repaired" }),
    ).toMatchObject({
      kind: "snapshot",
      snapshot: "repaired",
      state: { prunedThroughSequence: floor, retainedChangeCount: 4096 + 1 - 513 },
    });
    const resourceHead = await commitPersonalMutation(database, async (_tx, mutation) => {
      mutation.bumpResource("settings");
      return mutation.sequence;
    });
    expect(
      await readPersonalScopeCut(database, {
        ...read,
        cursor: { ...cursor, afterSequence: floor },
      }),
    ).toMatchObject({
      kind: "replay",
      state: {
        sequence: resourceHead,
        prunedThroughSequence: floor,
        retainedChangeCount: 4096 + 1 - 513,
        resourceRevisions: { settings: resourceHead },
      },
      commits: [{ fromSequence: floor, throughSequence: resourceHead, changes: [] }],
    });
  } finally {
    pruneFinished.resolve();
    await fixture.close();
  }
});

test("a scope that exceeds its commit budget is reset and repaired by snapshot", async () => {
  const fixture = await createPersonalStateFixture("oversize-scope");
  const { database, run } = fixture;
  try {
    const state = await database
      .selectFrom("clientSyncState")
      .selectAll()
      .executeTakeFirstOrThrow();
    const cursor = {
      afterSequence: state.sequence,
      viewerId: run.userId,
      epoch: state.epoch,
      scopeKey: "shell" as const,
      deploymentId: state.deploymentId,
    };
    let built = 0;
    await commitPersonalMutation(database, async (_tx, mutation) => {
      for (let i = 0; i < 100; i++) {
        const id = createId("thread");
        mutation.change(
          {
            scopeKey: "shell",
            entityKind: "task",
            entityId: id,
            operation: "upsert",
          },
          () => {
            built++;
            return {
              id,
              title: "•",
              revision: mutation.sequence,
              status: "idle",
              purpose: "task",
              askedAt: mutation.state.now.toISOString(),
              doneAt: null,
              doneReason: null,
              pendingRequestCount: 0,
              lastReplyPreview: "\u0001".repeat(1050),
              failurePreview: null,
              latestRunCompletedAt: null,
            };
          },
        );
      }
    });
    expect(built).toBeLessThan(12);
    expect(
      await database.selectFrom("clientChanges").select(["entityId", "operation"]).execute(),
    ).toEqual([{ entityId: "scope", operation: "reset" }]);
    expect(
      await readPersonalScopeCut(database, {
        viewerId: run.userId,
        scope: { kind: "shell" },
        cursor,
        snapshot: async () => "repaired",
      }),
    ).toMatchObject({ kind: "snapshot", snapshot: "repaired" });
  } finally {
    await fixture.close();
  }
});

test("retention rounds up to a complete commit, and an erase keeps only its own commit", async () => {
  const fixture = await createPersonalStateFixture("retention-rounded");
  const { database, run } = fixture;
  const removeHooks = installPersonalMutationHooks(database, {
    wake() {},
    onFailure(error) {
      throw error;
    },
  });
  try {
    const initial = await database
      .selectFrom("clientSyncState")
      .selectAll()
      .executeTakeFirstOrThrow();
    await sql`insert into client_changes(deployment_id,sequence,scope_key,ordinal,entity_kind,entity_id,operation,payload,created_at)
      select ${run.deploymentId}, n+${initial.sequence}::bigint, 'shell', i, 'task', 'fixture-'||i, 'remove', '{}', clock_timestamp()
      from generate_series(1,32) n cross join generate_series(0,127) i`.execute(database);
    await database
      .updateTable("clientSyncState")
      .set({
        sequence: (BigInt(initial.sequence) + 32n).toString(),
        retainedChangeCount: 4096,
        retainedChangeBytes: 4096 * 2,
      })
      .execute();
    await commitPersonalMutation(database, async (_tx, mutation) => {
      mutation.change({
        scopeKey: "shell",
        operation: "remove",
        entityKind: "task",
        entityId: "tail",
      });
    });
    const point = await database
      .selectFrom("clientSyncState")
      .selectAll()
      .executeTakeFirstOrThrow();
    // The cut frees a 512-row chunk and rounds up to the fifth whole commit.
    expect(point.prunedThroughSequence).toBe((BigInt(initial.sequence) + 5n).toString());
    expect(point.retainedChangeCount).toBe(4096 - 5 * 128 + 1);
    await expectExactRetainedTotals(database);
    const erased = { entityKind: "task", entityId: "erased", operation: "remove" } as const;
    const erase = await commitPersonalMutation(database, async (_tx, mutation) => {
      mutation.change({ scopeKey: "shell", ...erased });
      mutation.forgetHistory();
      return mutation.sequence;
    });
    const read = (afterSequence: string) =>
      readPersonalScopeCut(database, {
        viewerId: run.userId,
        scope: { kind: "shell" },
        cursor: {
          deploymentId: point.deploymentId,
          viewerId: run.userId,
          epoch: point.epoch,
          scopeKey: "shell",
          afterSequence,
        },
        snapshot: async () => "repaired",
      });
    // A device that was up to date gets the erase as an ordinary change; one behind, a snapshot.
    expect(await read(point.sequence)).toMatchObject({
      kind: "replay",
      state: { retainedChangeCount: 1 },
      commits: [{ throughSequence: erase, changes: [erased] }],
    });
    await expectExactRetainedTotals(database);
    expect(await read((BigInt(point.sequence) - 1n).toString())).toMatchObject({
      kind: "snapshot",
      snapshot: "repaired",
    });
    expect(
      await database.selectFrom("clientChanges").select(["sequence", "entityId"]).execute(),
    ).toEqual([{ sequence: erase, entityId: "erased" }]);
  } finally {
    removeHooks();
    await fixture.close();
  }
});

test("counts the feed's bytes as it changes, and reads the feed only to free some", async () => {
  const fixture = await createPersonalStateFixture("retention-bytes");
  const { database, run } = fixture;
  const scopeKey = `thread:${run.threadId}` as const;
  const message = (text: string) =>
    traceStatements(() =>
      commitPersonalMutation(database, async (_tx, mutation) => {
        const id = createId("message");
        mutation.change(
          { scopeKey, entityKind: "item", entityId: id, operation: "upsert" },
          () => ({
            id,
            kind: "message",
            revision: mutation.sequence,
            position: mutation.sequence,
            runId: run.runId,
            attemptId: null,
            nodeId: null,
            isTurnStart: false,
            createdAt: mutation.state.now.toISOString(),
            messageId: id,
            messageKind: "assistant",
            author: {
              kind: "agent",
              displayName: "Opensteer",
              threadId: run.threadId,
              runId: run.runId,
            },
            view: { preview: "" },
            text,
          }),
        );
      }),
    );
  const feedReads = (statements: readonly string[]) =>
    statements.filter((text) => /over \(order by|delete from "client_changes"/u.test(text)).length;
  try {
    // Small commits past a 64-row boundary, and large ones, only add to the total.
    for (let index = 0; index < 70; index++) expect(feedReads(await message("Short"))).toBe(0);
    // Escapes and multi-byte text are longer stored than sent.
    for (const text of ["\u0001é".repeat(8_000), "m".repeat(300 * 1024)])
      expect(feedReads(await message(text))).toBe(0);
    const kept = await expectExactRetainedTotals(database);
    expect(kept).toMatchObject({ retainedChangeCount: 72 });
    expect(kept.retainedChangeBytes).toBeGreaterThan(300 * 1024);

    // A commit that fails after it wrote its totals leaves them as they were.
    await expect(
      commitPersonalMutation(database, async (_tx, mutation) => {
        mutation.change({ scopeKey, entityKind: "thread", entityId: "gone", operation: "remove" });
        mutation.afterProjectionWrites(async () => {
          throw new Error("rolled back");
        });
      }),
    ).rejects.toThrow("rolled back");
    expect(await expectExactRetainedTotals(database)).toEqual(kept);

    // A reset of every scope empties the feed.
    await commitPersonalMutation(database, async (_tx, mutation) => {
      for (let index = 0; index < 129; index++) mutation.resetScope(`node:reset-${index}`);
    });
    const reset = await expectExactRetainedTotals(database);
    expect(reset).toMatchObject({
      prunedThroughSequence: reset.sequence,
      retainedChangeCount: 0,
      retainedChangeBytes: 0,
    });

    // 34 commits of two large rows each, about 1 MiB short of the feed's size.
    await sql`insert into client_changes(deployment_id,sequence,scope_key,ordinal,entity_kind,entity_id,operation,payload,created_at)
      select ${run.deploymentId}, n+${reset.sequence}::bigint, 'node:retention-fill', i, 'item', 'fill-'||n||'-'||i, 'upsert',
        jsonb_build_object('text', repeat('x', 480000)), clock_timestamp()
      from generate_series(1,34) n cross join generate_series(0,1) i`.execute(database);
    await sql`update client_sync_state set sequence = sequence + 34,
      (retained_change_count, retained_change_bytes) =
        (select count(*), sum(byte_count) from client_changes)`.execute(database);
    const large = "p".repeat(400 * 1024);
    for (let index = 0; index < 2; index++) expect(feedReads(await message(large))).toBe(0);
    const full = await expectExactRetainedTotals(database);
    expect(full.retainedChangeCount).toBe(70);

    // The one that passes 32 MiB frees 4 MiB more, in whole commits, with one statement.
    expect(feedReads(await message(large))).toBe(1);
    const pruned = await expectExactRetainedTotals(database);
    expect(pruned).toMatchObject({
      prunedThroughSequence: (BigInt(reset.sequence) + 5n).toString(),
      retainedChangeCount: 71 - 5 * 2,
    });
    expect(pruned.retainedChangeBytes).toBeLessThanOrEqual(28 * 1024 * 1024);
    expect(feedReads(await message(large))).toBe(0);
    await expectExactRetainedTotals(database);
  } finally {
    await fixture.close();
  }
});
