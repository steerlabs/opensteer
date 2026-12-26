import pg from "pg";
import { ModelSelectionSchema, type MessageExecution } from "@opensteer/core";
import { expect, onTestFinished } from "vitest";
import { withLockOrderMode } from "./lock-order-checker.test-support.js";
import { detailThreadValue } from "./personal-snapshot-store.js";
import { withPersonalReadTransaction } from "./personal-transaction.js";
import { describeStore, testModelSelection } from "./store.integration.test-support.js";
import { jsonValue } from "./store-primitives.js";
import { republishThreads } from "./thread-status.js";
import { traceStatements } from "./trace-statements.test-support.js";

describeStore("waiting queue projection", (it) => {
  it("builds a task's waiting queue once when a dispatch claims several reports", async ({
    storeFixture,
  }) => {
    const { createRunFixture, enqueueHumanTrigger, store, database } = storeFixture;
    const task = await createRunFixture("queue-projection");
    // Reports wait passively until a Run takes them along.
    for (const text of ["Second", "Third", "Fourth"])
      await store.enqueueThreadInput({
        requestedBy: task.userId,
        threadId: task.threadId,
        content: [{ type: "text", text }],
        source: { kind: "human" },
        policy: "report",
        idempotencyKey: `queue-projection-${text}`,
      });
    const first = await enqueueHumanTrigger({
      requestedBy: task.userId,
      threadId: task.threadId,
      content: [{ type: "text", text: "First" }],
      idempotencyKey: "queue-projection-first",
    });

    // Each full queue read selects the task's waiting queue inputs.
    let queueReads = 0;
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const first = args[0] as string | { text?: string };
      const text = typeof first === "string" ? first : (first.text ?? "");
      if (
        /from "thread_inputs" where "thread_id" = \$1 and "policy" = \$2 and "state" = \$3/u.test(
          text,
        )
      )
        queueReads++;
      return (original as (...values: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    onTestFinished(() => {
      pg.Client.prototype.query = original;
    });
    expect(await store.claimCommand(first.command.id, "queue-projection")).not.toBeNull();
    pg.Client.prototype.query = original;

    const claimed = await database
      .selectFrom("threadInputs")
      .select("messageId")
      .where("threadId", "=", task.threadId)
      .where("state", "=", "claimed")
      .execute();
    expect(claimed.length).toBe(4);
    expect(queueReads).toBe(1);
  });

  it("reads the queued choices of every task a commit publishes at once, each in queue order", async ({
    storeFixture,
  }) => {
    const { startRunFixture, store, database } = storeFixture;
    const task = async (suffix: string, choices: readonly Partial<MessageExecution>[]) => {
      const run = await startRunFixture(`queued-choice-${suffix}`);
      const { harnessInstanceId } = run.run;
      // Written last to first: the queue's rank orders them, not when they were stored.
      for (const [index, choice] of [...choices.entries()].reverse()) {
        const { message } = await store.enqueueThreadInput({
          requestedBy: run.userId,
          threadId: run.threadId,
          content: [{ type: "text", text: `Waiting ${index}` }],
          source: { kind: "human" },
          policy: "queue",
          idempotencyKey: `queued-choice-${suffix}-${index}`,
        });
        await database
          .updateTable("threadInputs")
          .set({
            queueRank: 1_000 + index,
            execution: jsonValue({
              harnessInstanceId,
              modelSelection: testModelSelection,
              ...choice,
            }),
          })
          .where("messageId", "=", message.id)
          .execute();
      }
      return { threadId: run.threadId, userId: run.userId, harnessInstanceId };
    };
    const model = (modelId: string) => ({
      modelSelection: ModelSelectionSchema.parse({ ...testModelSelection, modelId }),
    });
    const tasks = [
      // A later choice that names no access mode keeps the one chosen before it.
      await task("both", [{ ...model("first"), accessMode: "approval-required" }, model("second")]),
      await task("last-wins", [model("second"), model("first")]),
      await task("none", []),
    ];
    const publish = (published: typeof tasks) =>
      withLockOrderMode("off", () =>
        traceStatements(() =>
          republishThreads(
            database,
            published.map(({ threadId }) => ({ kind: "thread", threadId })),
          ),
        ),
      );
    const one = await publish(tasks.slice(0, 1));
    const all = await publish(tasks);
    // Each further task costs only the write of its own revision.
    expect(all.length - one.length, all.join("\n")).toBe(tasks.length - 1);

    const shown = [];
    for (const { threadId, userId } of tasks) {
      const { payload } = await database
        .selectFrom("clientChanges")
        .select("payload")
        .where("scopeKey", "=", `thread:${threadId}`)
        .where("entityKind", "=", "thread")
        .orderBy("sequence", "desc")
        .limit(1)
        .executeTakeFirstOrThrow();
      const detail = await withPersonalReadTransaction(database, (tx) =>
        detailThreadValue(tx, userId, threadId),
      );
      expect(detail!.nextExecution).toEqual(payload.nextExecution);
      shown.push(payload.nextExecution);
    }
    const { accessMode } = await database
      .selectFrom("threads")
      .select("accessMode")
      .where("id", "=", tasks[1]!.threadId)
      .executeTakeFirstOrThrow();
    expect(accessMode).not.toBe("approval-required");
    expect(shown).toEqual([
      {
        harnessInstanceId: tasks[0]!.harnessInstanceId,
        ...model("second"),
        accessMode: "approval-required",
      },
      { harnessInstanceId: tasks[1]!.harnessInstanceId, ...model("first"), accessMode },
      undefined,
    ]);
  });
});
