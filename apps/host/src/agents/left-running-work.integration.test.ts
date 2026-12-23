import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  backgroundEndedCause,
  backgroundWakeCause,
  ContentPartSchema,
  ModelSelectionSchema,
  type ThreadId,
} from "@opensteer/core";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import { afterEach, describe, expect, it } from "vitest";
import { startPersonalVertical } from "../runtime/personal-vertical.test-support.js";
import { waitForBackgroundWork as waitFor } from "./background-work.test-support.js";
import type { VerticalStack } from "./vertical-stack.test-support.js";

/*
 * A command an agent left running outlives the reply: the Run ends, the task shows the command,
 * and its end starts a turn. Each journey drives the real Host, Runner and Codex driver against a
 * fake app server whose first turn leaves `sleep 60` until the test releases it.
 */

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Without a database there is no Home to run.
const integration = databaseUrl ? describe : describe.skip;
const fakeCodexAppServer = fileURLToPath(
  new URL(
    "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
    import.meta.url,
  ),
);

integration("Work left running", () => {
  let stack: VerticalStack | undefined;
  afterEach(async () => {
    await stack?.close();
    stack = undefined;
  });

  async function start() {
    const releaseFile = join(await mkdtemp(join(tmpdir(), "opensteer-left-running-")), "release");
    stack = await startPersonalVertical({
      catalogTimeoutMs: 30_000,
      databaseUrl: databaseUrl!,
      harnessInstance: {
        config: {},
        driverKind: "codex",
        sourceId: "openai",
        stateKind: "isolated",
      },
      harnesses: () => {
        const registry = new HarnessRegistry();
        registry.registerDriver(
          new CodexHarnessDriver({
            launch: {
              arguments: [
                fakeCodexAppServer,
                "--scenario=live-background-command",
                "--late-exit",
                "--unique-threads",
                "--unique-turns",
                `--release-file=${releaseFile}`,
              ],
              executable: process.execPath,
            },
          }),
        );
        return registry;
      },
      runTimeoutMs: 60_000,
      runnerWire: {},
    });
    const active = stack;
    const threadId = await active.createThread({
      modelSelection: ModelSelectionSchema.parse({
        modelId: "gpt-5.6-sol",
        options: { effort: "low" },
        providerId: "openai",
      }),
      title: "Left running",
    });
    const turn = await active.sendMessage({ text: "Start the server", threadId });
    expect(turn.status).toBe("completed");
    await waitFor(async () => (await shown(active, threadId)).length === 1, "the listed command");
    return { active, threadId, release: () => writeFile(releaseFile, "") };
  }

  async function shown(active: VerticalStack, threadId: ThreadId) {
    const detail = await active.api["thread.snapshot.get"]({ threadId });
    if (!detail.ok) throw new Error(detail.error.message);
    return detail.data.thread.backgroundWork?.items ?? [];
  }

  /** Runs of the task, and what the Home told it about the command. */
  async function outcome(active: VerticalStack, threadId: ThreadId) {
    const { database } = active.host.store;
    const runs = await database
      .selectFrom("runs")
      .select("status")
      .where("threadId", "=", threadId)
      .orderBy("runOrdinal")
      .execute();
    const told = await database
      .selectFrom("messages")
      .innerJoin("threadInputs", "threadInputs.messageId", "messages.id")
      .select(["messages.author", "messages.content", "threadInputs.state"])
      .where("messages.threadId", "=", threadId)
      .where("messages.kind", "=", "continuation")
      .orderBy("messages.sequence")
      .execute();
    return {
      runs: runs.map(({ status }) => status),
      told: told.map(({ author, content, state }) => ({
        cause: author.kind === "platform" ? author.cause : null,
        state,
        text: ContentPartSchema.array()
          .parse(content)
          .map((part) => (part.type === "text" ? part.text : ""))
          .join(""),
      })),
    };
  }

  it(
    "shows it through a Home restart, and its end starts one turn",
    { timeout: 180_000 },
    async () => {
      const { active, threadId, release } = await start();
      expect(await shown(active, threadId)).toMatchObject([{ kind: "command", label: "sleep 60" }]);
      await active.restartHost();
      expect(await shown(active, threadId)).toHaveLength(1);
      await release();
      await waitFor(
        async () => (await outcome(active, threadId)).runs.join() === "completed,completed",
        "the turn its end starts",
      );
      expect(await outcome(active, threadId)).toMatchObject({
        told: [
          {
            cause: backgroundWakeCause,
            state: "delivered",
            text: expect.stringContaining("later"),
          },
        ],
      });
      expect(await shown(active, threadId)).toEqual([]);
    },
  );

  it("ends it on Stop, and says so with the next message", { timeout: 180_000 }, async () => {
    const { active, threadId, release } = await start();
    const output = await active.api["thread.backgroundWork.get"]({ threadId });
    expect(output).toMatchObject({ ok: true, data: { output: [{ text: expect.any(String) }] } });
    const stopped = await active.api["commands.dispatch"]({
      idempotencyKey: "stop-left-running",
      threadId,
      type: "thread.backgroundWork.stop",
    });
    expect(stopped.ok).toBe(true);
    await waitFor(async () => (await shown(active, threadId)).length === 0, "the ended command");
    await release();
    await waitFor(
      async () => (await outcome(active, threadId)).told.length === 1,
      "the note of what ended",
    );
    // The next message carries the note; nothing woke the task meanwhile.
    expect(await outcome(active, threadId)).toEqual({
      runs: ["completed"],
      told: [
        {
          cause: backgroundEndedCause,
          state: "pending",
          text: "Stopped with the task.\n- sleep 60",
        },
      ],
    });
    const next = await active.sendMessage({ text: "Is it still up?", threadId });
    expect(next.status).toBe("completed");
    expect((await outcome(active, threadId)).told).toMatchObject([{ state: "delivered" }]);
  });

  it("tells the task once when its computer restarts", { timeout: 180_000 }, async () => {
    const { active, threadId } = await start();
    await active.restartRunner();
    await waitFor(
      async () => (await shown(active, threadId)).length === 0,
      "the forgotten command",
    );
    const { runs, told } = await outcome(active, threadId);
    expect(runs).toEqual(["completed"]);
    expect(told).toMatchObject([
      { cause: backgroundEndedCause, text: expect.stringMatching(/^Stopped .*\n- sleep 60$/u) },
    ]);
  });
});
