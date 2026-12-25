import { createId, ModelIdSchema } from "@opensteer/core";
import { expect } from "vitest";
import { jsonValue } from "./store-primitives.js";
import { describeStore } from "./store.integration.test-support.js";
import { personTaskReader, type TaskListReader } from "./task-reader.js";
import { readTaskUsage } from "./task-usage.js";
import { TriggerStore } from "./trigger-store.js";

const hour = 60 * 60_000;
const person: TaskListReader = { reader: personTaskReader };

describeStore("what tasks consumed", (it) => {
  it("adds up what engines stated, by task and model, over a day and a week", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture } = storeFixture;
    const nothing = {
      turns: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      costUsd: null,
    };
    expect(await readTaskUsage(database, person)).toEqual({
      lastDay: nothing,
      lastWeek: nothing,
      tasks: [],
      more: false,
    });
    const lead = await startRunFixture("usage-lead");
    const now = new Date();
    const { modelId } = lead.thread.modelSelection;
    const otherModel = ModelIdSchema.parse("other/model");
    let ordinal = 100;
    const spend = async (hoursAgo: number, usage: Record<string, number>, model = modelId) =>
      database
        .insertInto("runAttempts")
        .values({
          id: createId("runAttempt"),
          runId: lead.run.id,
          ordinal: ordinal++,
          reason: "steer_restart",
          status: "superseded",
          endedAt: new Date(now.getTime() - hoursAgo * hour),
          modelSelection: jsonValue({ ...lead.thread.modelSelection, modelId: model }),
          inputTokens: 0,
          outputTokens: 0,
          ...usage,
        })
        .execute();
    await spend(1, { inputTokens: 10, cachedInputTokens: 900, outputTokens: 5, costUsd: 0.25 });
    await spend(30, { inputTokens: 20, cacheWriteTokens: 40, outputTokens: 7 });
    await spend(2, { inputTokens: 1, outputTokens: 100 }, otherModel);
    // Older than the week.
    await spend(200, { inputTokens: 5_000, outputTokens: 5_000, costUsd: 9 });
    const usage = await readTaskUsage(database, person, now);
    const task = {
      taskId: lead.thread.id,
      title: lead.thread.title,
      parentTaskId: null,
    };
    // The attempt still at work has stated nothing yet, so it counts nowhere.
    expect(usage).toEqual({
      lastDay: {
        ...nothing,
        turns: 2,
        inputTokens: 11,
        cachedInputTokens: 900,
        outputTokens: 105,
        costUsd: 0.25,
      },
      lastWeek: {
        turns: 3,
        inputTokens: 31,
        cachedInputTokens: 900,
        cacheWriteTokens: 40,
        outputTokens: 112,
        costUsd: 0.25,
      },
      tasks: [
        {
          ...task,
          modelId: otherModel,
          lastDay: { ...nothing, turns: 1, inputTokens: 1, outputTokens: 100 },
          lastWeek: { ...nothing, turns: 1, inputTokens: 1, outputTokens: 100 },
        },
        {
          ...task,
          modelId,
          lastDay: {
            ...nothing,
            turns: 1,
            inputTokens: 10,
            cachedInputTokens: 900,
            outputTokens: 5,
            costUsd: 0.25,
          },
          lastWeek: {
            turns: 2,
            inputTokens: 30,
            cachedInputTokens: 900,
            cacheWriteTokens: 40,
            outputTokens: 12,
            costUsd: 0.25,
          },
        },
      ],
      more: false,
    });
  });

  it("names exactly the tasks the reader's own list names, and totals no others", async ({
    storeFixture,
  }) => {
    const { createBridgeFixture, database, startRunFixture, store } = storeFixture;
    const { environmentId, harnessInstance, thread, userId } =
      await startRunFixture("usage-readers");
    const task = async (title: string, set: Record<string, unknown> = {}) => {
      const made = await store.createThread({
        createdBy: userId,
        environmentId,
        harnessInstanceId: harnessInstance.id,
        idempotencyKey: `usage-${title}`,
        modelSelection: thread.modelSelection,
        title,
      });
      await store.enqueueThreadInput({
        content: [{ type: "text", text: "Work" }],
        idempotencyKey: `usage-work-${title}`,
        policy: "queue",
        requestedBy: userId,
        source: { kind: "human" },
        threadId: made.thread.id,
      });
      await database
        .updateTable("threads")
        .set({ updatedAt: new Date(), ...set })
        .where("id", "=", made.thread.id)
        .execute();
      return made.thread.id;
    };
    // A chat anyone may speak in: a memory pass does not read it as the person's.
    const chat = await createBridgeFixture("usage-readers-chat", {
      senders: "anyone",
      conversation: { id: "C-usage-readers", name: "Open room" },
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    await task("Nested", { parentThreadId: thread.id, lineageRootThreadId: thread.id });
    await task("Open room", { originConnectionId: chat.bridge.id });
    await task("Removed", { removedAt: new Date() });
    // What is said on an account a company gave is none of a memory pass's sources either.
    const { id: _own, ...account } = await database
      .selectFrom("harnessInstances")
      .selectAll()
      .where("id", "=", harnessInstance.id)
      .executeTakeFirstOrThrow();
    const given = createId("harnessInstance");
    await database
      .insertInto("harnessInstances")
      .values({
        ...account,
        config: jsonValue(account.config),
        extraModels: jsonValue(account.extraModels),
        id: given,
        isDefault: false,
        name: "Acme AI",
        providedBy: "ai",
      })
      .execute();
    await task("For Acme", { harnessInstanceId: given });
    const memory = await task("Memory pass");
    const { trigger } = await new TriggerStore(database).create({
      actorThreadId: null,
      anchorThreadId: memory,
      createdBy: userId,
      idempotencyKey: "usage-memory-pass",
      name: "Light pass",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { kind: "cron", expression: "*/30 * * * *", timezone: "UTC" },
      },
    });
    await database
      .updateTable("triggers")
      .set({ systemRole: "memory-light" })
      .where("id", "=", trigger.id)
      .execute();
    await database
      .updateTable("threads")
      .set({ purpose: "background-job" })
      .where("id", "=", memory)
      .execute();
    // Every task's Run used the same, so the totals say how many are counted.
    await database.updateTable("runAttempts").set({ endedAt: null }).execute();
    const runs = await database.selectFrom("runs").select(["id", "threadId"]).execute();
    for (const { id: runId } of runs)
      await database
        .insertInto("runAttempts")
        .values({
          id: createId("runAttempt"),
          runId,
          ordinal: 50,
          reason: "steer_restart",
          status: "superseded",
          endedAt: new Date(),
          inputTokens: 1,
          outputTokens: 1,
        })
        .execute();
    const worked = new Set(runs.map(({ threadId }) => threadId));
    const seen = async (reader: TaskListReader) => {
      const listed = await store.agentThreadPageForOwner({
        ownerId: userId,
        scope: { kind: "personal" },
        scopeId: "usage-readers",
        ...reader,
      });
      const usage = await readTaskUsage(database, reader);
      const names = usage.tasks.map(({ title }) => title).sort();
      expect(names).toEqual(
        listed.threads
          .filter(({ id }) => worked.has(id))
          .map(({ title }) => title)
          .sort(),
      );
      expect(usage.lastDay.turns).toBe(names.length);
      return names;
    };
    const everything = await seen(person);
    expect(everything).toEqual(
      expect.arrayContaining(["For Acme", "Memory pass", "Nested", "Open room"]),
    );
    expect(everything).not.toContain("Removed");
    const plugin = await seen({ reader: { kind: "connection" }, listedOnly: true });
    expect(plugin).toContain("Open room");
    expect(plugin).not.toContain("Nested");
    expect(plugin).not.toContain("Memory pass");
    const pass = await seen({ reader: { kind: "work", threadId: memory } });
    expect(pass).toContain("Nested");
    expect(pass).not.toContain("Open room");
    expect(pass).not.toContain("For Acme");
  });
});
