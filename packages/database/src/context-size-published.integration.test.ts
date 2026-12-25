import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ThreadId, UserId } from "@opensteer/core";
import { compactionReturnHint } from "./compaction-eligibility.js";
import { readPersonalDetailSnapshot } from "./snapshot-store.js";
import { withLockOrderMode } from "./lock-order-checker.test-support.js";
import { createStoreFixture, pendingEvent } from "./store.integration.test-support.js";

type Fixture = Awaited<ReturnType<typeof createStoreFixture>>;

describe("how full a working agent's conversation is", () => {
  let fixture: Fixture;
  beforeAll(async () => {
    fixture = await createStoreFixture();
  });
  afterAll(() => fixture.close());

  async function workingRun(name: string) {
    const run = await fixture.startRunFixture(name);
    let { nextRunnerOrdinal } = await fixture.database
      .selectFrom("runs")
      .select("nextRunnerOrdinal")
      .where("id", "=", run.run.id)
      .executeTakeFirstOrThrow();
    const report = (type: string, data: unknown) =>
      fixture.store.commitRunnerEvent({
        environmentId: run.environmentId,
        runnerBootId: run.runnerBootId,
        runnerId: run.runnerId,
        event: pendingEvent({
          bindingGeneration: run.bindingGeneration,
          environmentId: run.environmentId,
          runId: run.run.id,
          threadId: run.threadId,
          ordinal: nextRunnerOrdinal++,
          type,
          data,
        } as never),
      });
    const measured = (usedTokens: number) =>
      report("run.context-measured", {
        usedTokens,
        requestStartedAt: 900,
        measuredAt: 1_000,
        promptCacheTtlMs: 300_000,
      });
    return { ...run, report, measured };
  }

  const head = async () =>
    await fixture.database
      .selectFrom("clientSyncState")
      .select(["sequence", "deploymentId", "epoch"])
      .executeTakeFirstOrThrow();

  /** What somebody who had read the task until `after` is told now. */
  async function toldSince(run: { threadId: ThreadId; userId: UserId }, after: string) {
    const { deploymentId, epoch } = await head();
    const cut = await readPersonalDetailSnapshot(fixture.database, {
      viewerId: run.userId,
      scope: { kind: "thread", threadId: run.threadId },
      cursor: {
        deploymentId,
        epoch,
        viewerId: run.userId,
        scopeKey: `thread:${run.threadId}`,
        afterSequence: after,
      },
    });
    if (cut.kind !== "replay") throw new Error(`Expected a replay, not a ${cut.kind}`);
    return cut.commits.flatMap(({ changes }) =>
      changes.flatMap((change) =>
        change.entityKind === "thread"
          ? [
              change.value as {
                readonly context?: { readonly usedTokens: number };
                readonly thread: { readonly returnHint: unknown };
              },
            ]
          : [],
      ),
    );
  }

  it("reaches who has the task open, and nobody pays for it otherwise", async () => {
    const run = await workingRun("context-list");
    const woken: string[] = [];
    const remove = fixture.observePersonalCommits(
      (_head, changedScopes) => void woken.push(...changedScopes),
    );
    try {
      const before = (await head()).sequence;
      await run.measured(12_000);
      expect(woken).toEqual([`thread:${run.threadId}`]);
      const written = await fixture.database
        .selectFrom("clientChanges")
        .select("scopeKey")
        .where("sequence", ">", before)
        .execute();
      expect(written).toEqual([]);
      expect((await toldSince(run, before)).map(({ context }) => context?.usedTokens)).toEqual([
        12_000,
      ]);

      // Whoever knows it already is not told again with the next change of the task.
      const known = (await head()).sequence;
      await run.report("reasoning.completed", { blockId: "later", text: "Hm." });
      expect(await toldSince(run, known)).toEqual([]);
    } finally {
      remove();
    }
  });

  it("asks nothing more to know that a working task is not to be compacted", async () => {
    const run = await workingRun("context-hint");
    await run.measured(12_000);
    const sent: string[] = [];
    let read: Awaited<ReturnType<typeof fixture.store.readTask>> | undefined;
    const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    const trace = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const first = args[0] as string | { readonly text?: string };
      sent.push(typeof first === "string" ? first : (first.text ?? ""));
      return Reflect.apply(query, this, args) as never;
    });
    try {
      await withLockOrderMode("off", async () => {
        await run.measured(250_000);
        // An agent's tools read a task several times in one call.
        read = await fixture.store.readTask({ kind: "connection" }, run.threadId, run.userId);
      });
    } finally {
      trace.mockRestore();
    }
    expect(sent.filter((text) => text.includes("idle_compaction_policy"))).toEqual([]);
    expect(read?.returnHint).toEqual(await compactionReturnHint(fixture.database, run.threadId));
    // The Home says of it what the full question answers.
    const before = (await head()).sequence;
    await run.measured(251_000);
    const [told] = await toldSince(run, before);
    expect(told?.thread.returnHint).toMatchObject({ eligible: false });
    expect(told?.thread.returnHint).toEqual(
      await compactionReturnHint(fixture.database, run.threadId),
    );
  });
});
