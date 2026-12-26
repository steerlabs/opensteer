import { ModelSelectionSchema, type ThreadId } from "@opensteer/core";
import { expect } from "vitest";
import { commitPersonalMutation } from "./personal-mutation.js";
import { describeStore, testModelSelection } from "./store.integration.test-support.js";

/**
 * What waits in a task can choose the model and access its next Run uses, and every app shows that
 * choice on the task. Many tasks are published in one commit: each must carry its own choice, with
 * what one waiting message leaves out taken from the one before it in the same task.
 */
describeStore("the choice a task's waiting messages make", (it) => {
  it("is each task's own when many are published together, and goes as they are taken", async ({
    storeFixture,
  }) => {
    const { createRunFixture, database, store } = storeFixture;
    const model = (modelId: string) =>
      ModelSelectionSchema.parse({ ...testModelSelection, modelId });
    type Pick = { readonly model: string; readonly access?: "full-access" | "approval-required" };
    const plans: Record<string, readonly (Pick | null)[]> = {
      nothing: [],
      plain: [null, null],
      model: [{ model: "opus" }],
      access: [{ model: testModelSelection.modelId, access: "approval-required" }],
      // The second leaves access out, so the first one's stands; the third picks no execution.
      inherited: [{ model: "opus", access: "approval-required" }, { model: "sonnet" }, null],
      last: [{ model: "opus" }, null, { model: "sonnet", access: "approval-required" }],
      // Back to what the task has already: nothing to show.
      back: [{ model: "opus" }, { model: testModelSelection.modelId, access: "full-access" }],
    };
    const tasks = new Map<string, Awaited<ReturnType<typeof createRunFixture>>>();
    for (const name of Object.keys(plans)) {
      const task = await createRunFixture(`choice-${name}`);
      tasks.set(name, task);
      await database
        .updateTable("threads")
        .set({ accessMode: "full-access" })
        .where("id", "=", task.threadId)
        .execute();
      const queue = (index: number, pick: Pick | null) =>
        store.enqueueThreadInput({
          content: [{ type: "text", text: `${name} ${index}` }],
          ...(pick
            ? {
                execution: {
                  harnessInstanceId: task.harnessInstance.id,
                  modelSelection: model(pick.model),
                  ...(pick.access ? { accessMode: pick.access } : {}),
                },
              }
            : {}),
          idempotencyKey: `choice-${name}-${index}`,
          policy: "queue",
          requestedBy: task.userId,
          source: { kind: "human" },
          threadId: task.threadId,
        });
      // The first message starts a Run; what follows waits behind it.
      await queue(0, null);
      for (const [index, pick] of plans[name]!.entries()) await queue(index + 1, pick);
    }
    const ids = [...tasks.values()].map((task) => task.threadId);
    const publish = () =>
      commitPersonalMutation(database, async (_tx, mutation) => {
        for (const id of ids) mutation.deferSummary(id);
        return mutation.sequence;
      });
    const shown = async (sequence: string) => {
      const rows = await database
        .selectFrom("clientChanges")
        .select(["entityId", "payload"])
        .where("sequence", "=", sequence)
        .where("entityKind", "=", "thread")
        .execute();
      const byId = new Map(rows.map((row) => [row.entityId as ThreadId, row.payload]));
      return Object.fromEntries(
        [...tasks].map(([name, task]) => {
          const next = byId.get(task.threadId)?.nextExecution as
            | { readonly modelSelection: { readonly modelId: string }; readonly accessMode: string }
            | null
            | undefined;
          return [name, next ? `${next.modelSelection.modelId} ${next.accessMode}` : null];
        }),
      );
    };
    const sequence = await publish();
    const published = await database
      .selectFrom("clientChanges")
      .select("entityId")
      .where("sequence", "=", sequence)
      .where("entityKind", "=", "thread")
      .execute();
    expect(new Set(published.map((row) => row.entityId))).toEqual(new Set(ids));
    expect(await shown(sequence)).toEqual({
      nothing: null,
      plain: null,
      model: "opus full-access",
      access: `${testModelSelection.modelId} approval-required`,
      inherited: "sonnet approval-required",
      last: "sonnet approval-required",
      back: null,
    });

    // One task's messages are taken: its choice goes, and no other's.
    await database
      .updateTable("threadInputs")
      .set({ state: "cancelled", cancelReason: "assignment-cancelled" })
      .where("threadId", "=", tasks.get("last")!.threadId)
      .where("state", "=", "pending")
      .execute();
    expect(await shown(await publish())).toMatchObject({
      last: null,
      model: "opus full-access",
      inherited: "sonnet approval-required",
    });
  });
});
