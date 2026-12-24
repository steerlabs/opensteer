import { createId, runBackgroundMaxMs } from "@opensteer/core";
import { sql } from "kysely";
import { expect } from "vitest";
import { withLockOrderMode } from "./lock-order-checker.test-support.js";
import { describeStore, pendingEvent } from "./store.integration.test-support.js";
import { traceStatements } from "./trace-statements.test-support.js";

/**
 * Every durable Runner event is written under the Home's one writer lock, so each round trip here
 * is time all other work waits. personal-write-performance.integration.test.ts measures more paths.
 */
describeStore("Runner event round trips", (it) => {
  it("writes a message and a tool step without reading back what it holds", async ({
    storeFixture,
  }) => {
    const { database, store, startRunFixture } = storeFixture;
    const run = await startRunFixture("round-trips");
    let { ordinal } = await database
      .selectFrom("runs")
      .select(sql<number>`next_runner_ordinal::int`.as("ordinal"))
      .where("id", "=", run.runId)
      .executeTakeFirstOrThrow();
    // Row-lock instrumentation adds its own queries to every statement.
    const commit = (type: string, data: unknown) =>
      withLockOrderMode("off", () =>
        traceStatements(() =>
          store.commitRunnerEvent({
            environmentId: run.environmentId,
            runnerBootId: run.runnerBootId,
            runnerId: run.runnerId,
            event: pendingEvent({
              bindingGeneration: run.bindingGeneration,
              environmentId: run.environmentId,
              runId: run.runId,
              threadId: run.threadId,
              ordinal: ordinal++,
              type,
              data,
            } as never),
          }),
        ),
      );
    const tool = (callId: string) =>
      commit("tool.started", {
        callId,
        tool: { namespace: "native", name: "read" },
        arguments: { path: "/fixture" },
      });
    const messageId = createId("message");
    const message = await commit("assistant.message", {
      content: [{ type: "text", text: "A reply" }],
      messageId,
    });
    const started = await tool("call-1");
    const completed = await commit("tool.completed", {
      callId: "call-1",
      isError: false,
      output: { text: "Work completed" },
    });

    expect(message, message.join("\n")).toHaveLength(14);
    expect(started, started.join("\n")).toHaveLength(13);
    expect(completed, completed.join("\n")).toHaveLength(13);
    const stored = message.find((text) => text.startsWith('insert into "messages"'))!;
    expect(stored.slice(stored.indexOf("returning"))).not.toMatch(/"content"|\*/u);
    for (const statements of [message, started, completed]) {
      const state = statements.find((text) => text.startsWith('update "client_sync_state"'))!;
      expect(state).toContain('"retained_change_bytes"');
      expect(state).not.toContain('"resource_revisions"');
      expect(statements.some((text) => text.includes('"principals"'))).toBe(statements === message);
    }
    expect(
      await database
        .selectFrom("messages")
        .select(["author", "content"])
        .where("id", "=", messageId)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      author: { kind: "agent", displayName: "Opensteer" },
      content: [{ type: "text", text: "A reply" }],
    });

    // In the background the deadline moves with the ordinal, at most once a minute.
    await commit("run.phase", { phase: "background" });
    const deadline = async () =>
      (
        await database
          .selectFrom("runs")
          .select("backgroundDeadlineAt")
          .where("id", "=", run.runId)
          .executeTakeFirstOrThrow()
      ).backgroundDeadlineAt!.getTime();
    const moving = (statements: readonly string[]) =>
      statements.filter(
        (text) => text.startsWith("update") && text.includes("background_deadline"),
      );
    const unmoved = await deadline();
    const recent = await tool("call-2");
    expect(recent).toHaveLength(13);
    expect(moving(recent)).toEqual([]);
    expect(await deadline()).toBe(unmoved);
    await database
      .updateTable("runs")
      .set({ backgroundDeadlineAt: new Date(Date.now() + runBackgroundMaxMs - 61_000) })
      .where("id", "=", run.runId)
      .execute();
    const late = await tool("call-3");
    expect(late).toHaveLength(13);
    expect(moving(late)).toEqual([expect.stringContaining('"next_runner_ordinal"')]);
    expect(await deadline()).toBeGreaterThanOrEqual(unmoved);
  });
});
