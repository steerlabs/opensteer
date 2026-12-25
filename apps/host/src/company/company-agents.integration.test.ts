import { everythingAgentGrant, ModelSelectionSchema, type RunId } from "@opensteer/core";
import { AgentConnectionStore, companyOf } from "@opensteer/database";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import { SystemFolder, type SystemFolderContent } from "@opensteer/shared/systemFolder";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { startPersonalVertical } from "../runtime/personal-vertical.test-support.js";

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const fakeCodex = fileURLToPath(
  new URL(
    "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
    import.meta.url,
  ),
);
const waitMs = 60_000;
const modelSelection = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {},
  providerId: "openai",
});

/** A Home where an outside agent has a task, on an engine that answers only while `answers` is there. */
async function homeWithAgent() {
  const scratch = await mkdtemp(join(tmpdir(), "opensteer-company-agents-"));
  onTestFinished(() => rm(scratch, { force: true, recursive: true }));
  // The engine answers a turn only while this is here.
  const answers = join(scratch, "answers");
  const stack = await startPersonalVertical({
    catalogTimeoutMs: waitMs,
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
              fakeCodex,
              "--scenario=vertical",
              "--unique-threads",
              "--unique-turns",
              `--hold-turn-start-file=${answers}`,
            ],
            executable: process.execPath,
          },
        }),
      );
      return registry;
    },
    pluginSync: true,
    runTimeoutMs: waitMs,
  });
  onTestFinished(() => stack.close());
  const { store } = stack.host;
  /** The Host's own, also after it started again. */
  const database = () => stack.host.store.database;
  const { ownerId } = await database()
    .selectFrom("personalSettings")
    .select("ownerId")
    .executeTakeFirstOrThrow();
  const connections = new AgentConnectionStore(database());
  const agent = await connections.create({
    userId: ownerId,
    label: "Outside agent",
    clientName: "Outside agent",
    accessMode: "full-access",
    resource: "http://127.0.0.1/mcp",
    expiresAt: new Date(Date.now() + 60 * 60_000),
    grant: everythingAgentGrant,
  });
  await connections.connect(agent.id, { accessHash: "outside" });
  const { thread } = await store.createThread({
    createdBy: ownerId,
    environmentId: stack.environmentId,
    harnessInstanceId: stack.harnessInstanceId,
    idempotencyKey: "the-agents-task",
    modelSelection,
    title: "The outside agent's task",
    authority: {
      kind: "connection",
      connectionId: agent.id,
      userId: ownerId,
      accessMode: "full-access",
    },
  });
  const own = await stack.createThread({ modelSelection });
  const say = async (threadId: typeof own, text: string) =>
    (await stack.queueMessage({ text, threadId })).runId!;
  const run = (id: RunId) =>
    database().selectFrom("runs").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  const until = (id: RunId, ...statuses: string[]) =>
    vi.waitFor(
      async () => {
        const row = await run(id);
        expect(statuses).toContain(row.status);
        return row;
      },
      { interval: 100, timeout: waitMs },
    );
  /** Its computer has it. Until then a start that fails goes back to the queue, and waits there. */
  const handedOver = (id: RunId) =>
    vi.waitFor(
      async () => {
        const { frameSentAt } = await database()
          .selectFrom("commands")
          .select("frameSentAt")
          .where("runId", "=", id)
          .where("type", "=", "run.execute")
          .executeTakeFirstOrThrow();
        expect(frameSentAt).not.toBeNull();
      },
      { interval: 100, timeout: waitMs },
    );
  const ended = (id: RunId) => until(id, "completed", "failed", "interrupted");
  return {
    agent,
    answers,
    connections,
    database,
    ended,
    handedOver,
    own,
    ownerId,
    run,
    say,
    stack,
    thread,
  };
}
const agentsHeld = { name: "Acme", limits: { companyOnly: ["agents"] } };
/** How a task of theirs ends that was under way as the limit came. */
const notAllowed = {
  failure: { code: "agents-not-allowed", message: "Not allowed by Acme." },
  status: "failed",
};

// Without a database there is no Home to run.
(databaseUrl ? describe : describe.skip)("The tasks of another agent under a company", () => {
  it("stop where they are as it allows none, say why, and go on with what waited after", async () => {
    const home = await homeWithAgent();
    const { agent, answers, connections, database, ended, own, ownerId, run, say, stack, thread } =
      home;
    const theirs = await say(thread.id, "Work for the outside agent");
    await home.handedOver(theirs);
    expect((await run(theirs)).connectionId).toBe(agent.id);

    putCompanyInForce(database(), agentsHeld);
    // The engine never answered: it is stopped, and its page says who doesn't allow it.
    expect(await ended(theirs)).toMatchObject(notAllowed);
    // What comes for its task waits and says the same, and the person's own work runs.
    await writeFile(answers, "");
    const next = await stack.queueMessage({ text: "The next step", threadId: thread.id });
    const queue = async (threadId: typeof own) => {
      const read = await stack.api["thread.inputQueue.get"]({ threadId });
      if (!read.ok) throw new Error(read.error.message);
      return read.data.items.map(({ input }) => [input.messageId, input.waitingReason]);
    };
    expect(await queue(thread.id)).toEqual([[next.messageId, "Not allowed by Acme."]]);
    expect(await ended(await say(own, "Work of the person's own"))).toMatchObject({
      status: "completed",
    });
    const started = () =>
      database()
        .selectFrom("runs")
        .select("id")
        .where("seedInputId", "=", next.messageId)
        .where("startedAt", "is not", null)
        .executeTakeFirst();
    expect(await started()).toBeUndefined();
    // Its connection stands: this was no Disconnect.
    expect((await connections.list(ownerId)).map(({ id }) => id)).toEqual([agent.id]);

    putCompanyInForce(database(), null);
    // Nobody has to write again.
    const waited = await vi.waitFor(
      async () => {
        const row = await started();
        expect(row).toBeDefined();
        return row!.id;
      },
      { interval: 100, timeout: waitMs },
    );
    expect(await ended(waited)).toMatchObject({ failure: null, status: "completed" });
    expect(await queue(thread.id)).toEqual([]);
  }, 300_000);

  it("stop too where the limit is there as the Home starts, though the Runner kept them", async () => {
    let folder: SystemFolderContent = { kind: "none" };
    const read = vi.spyOn(SystemFolder.prototype, "read").mockImplementation(async () => folder);
    onTestFinished(() => read.mockRestore());
    const { database, ended, handedOver, run, say, stack, thread } = await homeWithAgent();
    const theirs = await say(thread.id, "Work across a restart");
    await handedOver(theirs);
    // IT's folder gets the limit while the Home is off; the engine works on.
    await stack.restartHost({
      whileDown: async () => {
        folder = {
          kind: "files",
          revision: "r1",
          files: { "settings.json": JSON.stringify(agentsHeld) },
          secrets: {},
        };
      },
    });
    expect(companyOf(database()).policy?.only.has("agents")).toBe(true);
    expect(await ended(theirs)).toMatchObject(notAllowed);
    expect((await run(theirs)).bindingGeneration).toBe(1);
  }, 300_000);
});
