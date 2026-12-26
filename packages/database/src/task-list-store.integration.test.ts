import { createId } from "@opensteer/core";
import { sql } from "kysely";
import { expect } from "vitest";
import { commitPersonalMutation } from "./personal-mutation.js";
import { detailThreadValue } from "./personal-snapshot-store.js";
import { jsonValue } from "./store-primitives.js";
import { describeStore, pendingEvent } from "./store.integration.test-support.js";

describeStore("a task's to-do list and context", (it) => {
  it("stores text a cut left half an emoji in, and keeps written-out escapes as they are", async ({
    storeFixture: { database },
  }) => {
    const text = 'cut \ud83d, whole 😀, nul \u0000, written \\ud83d \\\\u0000 \u001f "\n';
    const stored = await sql<{
      value: unknown;
    }>`select ${jsonValue({ [text]: [text] })} as value`.execute(database);
    const shown = 'cut �, whole 😀, nul �, written \\ud83d \\\\u0000 \u001f "\n';
    expect(stored.rows).toEqual([{ value: { [shown]: [shown] } }]);
  });

  it("keeps one list as the agent plans, and how full its conversation is", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const f = await storeFixture.startRunFixture("task-list");
    let ordinal = 0;
    const emit = (type: string, data: Record<string, unknown>) =>
      store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        event: pendingEvent({
          bindingGeneration: f.bindingGeneration,
          environmentId: f.environmentId,
          runId: f.run.id,
          threadId: f.thread.id,
          ordinal: (ordinal += 1),
          type: type as never,
          data: data as never,
        }),
      });
    const call = async (
      name: string,
      args: unknown,
      output: string,
      over: { readonly isError?: boolean; readonly namespace?: string } = {},
    ) => {
      const callId = createId("message");
      await emit("tool.started", {
        callId,
        arguments: args,
        tool: { name, namespace: over.namespace ?? "claude" },
      });
      await emit("tool.completed", {
        callId,
        isError: over.isError ?? false,
        output: { text: output },
      });
    };
    const shown = async () => {
      const value = await commitPersonalMutation(database, (tx) =>
        detailThreadValue(tx, f.userId, f.thread.id),
      );
      return {
        context: value?.context,
        steps: value?.taskList?.steps.map(({ status, text }) => `${status}: ${text}`),
      };
    };

    expect(await shown()).toEqual({ context: undefined, steps: undefined });
    await call("TaskCreate", { subject: "Read" }, "Task #1 created successfully: Read");
    await call("TaskCreate", { subject: "Write" }, "Task #2 created successfully: Write");
    await call("TaskUpdate", { taskId: "1", status: "in_progress" }, "Updated task #1 status");
    expect((await shown()).steps).toEqual(["running: Read", "pending: Write"]);

    // A refused call and one that is no plan leave it alone; a whole list replaces it.
    await call("TaskUpdate", { taskId: "1", status: "deleted" }, "No such task", { isError: true });
    await call("Bash", { command: "ls" }, "a.ts");
    expect((await shown()).steps).toEqual(["running: Read", "pending: Write"]);
    await call(
      "update_plan",
      {
        plan: [
          { step: "Only this", status: "completed" },
          { step: "And this", status: "inProgress" },
        ],
      },
      "",
      { namespace: "codex" },
    );
    expect((await shown()).steps).toEqual(["completed: Only this", "running: And this"]);

    await emit("run.context-measured", {
      measuredAt: Date.now(),
      promptCacheTtlMs: null,
      requestStartedAt: null,
      usedTokens: 84_000,
      windowTokens: 200_000,
    });
    // An agent that stopped is not on its current step any more; the list stays.
    await emit("run.completed", { status: "completed" });
    expect(await shown()).toEqual({
      context: { usedTokens: 84_000, windowTokens: 200_000 },
      steps: ["completed: Only this", "pending: And this"],
    });
  });
});
