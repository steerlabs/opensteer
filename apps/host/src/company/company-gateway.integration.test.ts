import type { HostApiCommandInput } from "@opensteer/protocol";
import { ModelSelectionSchema, type RunId, type ThreadId } from "@opensteer/core";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { startPersonalVertical } from "../runtime/personal-vertical.test-support.js";
import { startGateway } from "./company-gateway.test-support.js";

/*
 * A gateway that takes its time, on the real Host, Runner and Codex driver. Being slow is a moment
 * and no answer: work on the account waits, says why, and goes on.
 */

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const fakeCodex = fileURLToPath(
  new URL(
    "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
    import.meta.url,
  ),
);
const waitMs = 240_000;
const slow = "Acme AI takes long to answer. Work on it waits.";
const unreachable = "Acme AI can't be reached from this computer right now.";

async function startCompany(gateway: { readonly baseUrl: string }, ...engineArguments: string[]) {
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
              ...engineArguments,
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
  const run = (id: RunId) =>
    store.database.selectFrom("runs").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  /** What the person sees of the account: whether it can run, and why not. */
  const account = async () => {
    const row = (await store.listHarnessInstances()).find(({ providedBy }) => providedBy);
    const catalog = row && (await store.getHarnessCatalog(stack.environmentId, row.id));
    return { id: row?.id, status: catalog?.status, detail: catalog?.detail };
  };
  const eventually = <T>(read: () => Promise<T>) =>
    vi.waitFor(read, { interval: 100, timeout: waitMs });
  return {
    account,
    database: store.database,
    restartRunner: () => stack.restartRunner(),
    eventually,
    apply: (key: string, { baseUrl } = gateway) =>
      putCompanyInForce(
        store.database,
        {
          name: "Acme",
          accounts: {
            ai: {
              name: "Acme AI",
              engine: "codex",
              source: "openai-compatible",
              baseUrl,
              secret: "acme-ai",
              default: true,
            },
          },
        },
        { secrets: { "acme-ai": key } },
      ),
    says: (detail: string) =>
      eventually(async () => expect(await account()).toMatchObject({ detail })),
    ready: () => eventually(async () => expect(await account()).toMatchObject({ status: "ready" })),
    start: async (text: string) => {
      const { id } = await account();
      const result = await stack.api["commands.dispatch"]({
        type: "thread.start",
        idempotencyKey: crypto.randomUUID(),
        content: [{ type: "text", text }],
        execution: {
          harnessInstanceId: id!,
          modelSelection: ModelSelectionSchema.parse({
            modelId: "gpt-5.6-sol",
            options: {},
            providerId: "openai",
          }),
        },
      } satisfies HostApiCommandInput);
      if (!result.ok || result.data.type !== "thread.start" || !result.data.run)
        throw new Error(`Not started: ${JSON.stringify(result)}`);
      return { runId: result.data.run.id, threadId: result.data.thread.id };
    },
    say: async (threadId: ThreadId, text: string) =>
      (await stack.queueMessage({ text, threadId })).runId!,
    run,
    ended: (id: RunId) =>
      eventually(async () => {
        const row = await run(id);
        expect(["completed", "failed", "interrupted"]).toContain(row.status);
        return row;
      }),
  };
}
const completed = { failure: null, status: "completed" };

// Without a database there is no Home to run.
(databaseUrl ? describe : describe.skip)("A company's gateway that takes its time", () => {
  it("records a company key refused during a Run without asking the person to sign in", async () => {
    const gateway = await startGateway("sk-first", "gpt-5.6-sol");
    onTestFinished(() => gateway.close());
    const company = await startCompany(gateway, "--refuse-key");
    company.apply("sk-first");
    await company.ready();
    const { runId, threadId } = await company.start("Start the task");
    const run = await company.ended(runId);
    expect(run.failure).toMatchObject({ code: "invalid_api_key" });
    await vi.waitFor(
      async () => {
        const row = await company.database
          .selectFrom("harnessInstances")
          .select("authRefusedRunId")
          .where("id", "=", run.harnessInstanceId)
          .executeTakeFirstOrThrow();
        expect(row.authRefusedRunId).toBe(runId);
      },
      { timeout: 5000 },
    );
    expect(
      await company.database
        .selectFrom("requests")
        .select("id")
        .where("originatingThreadId", "=", threadId)
        .execute(),
    ).toEqual([]);
  }, 60_000);

  it("keeps work waiting for a new key, after a new start and at a new address", async () => {
    const gateway = await startGateway("sk-first", "gpt-5.6-sol");
    onTestFinished(() => gateway.close());
    const company = await startCompany(gateway);
    company.apply("sk-first");
    await company.ready();
    const task = await company.start("The first task");
    expect(await company.ended(task.runId)).toMatchObject(completed);

    gateway.takesMs = 8_000;
    gateway.keys.clear();
    gateway.keys.add("sk-second");
    company.apply("sk-second");
    const renewed = await company.say(task.threadId, "With a new key");
    await company.says(slow);
    expect(await company.ended(renewed)).toMatchObject(completed);

    await company.restartRunner();
    const restarted = await company.say(task.threadId, "After a new start");
    expect(await company.ended(restarted)).toMatchObject(completed);

    const next = await startGateway("sk-second", "gpt-5.6-sol");
    onTestFinished(() => next.close());
    next.takesMs = 8_000;
    company.apply("sk-second", next);
    const moved = await company.say(task.threadId, "At a new address");
    expect(await company.ended(moved)).toMatchObject(completed);
    expect(next.asked).toContain("sk-second");

    // No is an answer, however long it took.
    company.apply("sk-wrong", next);
    const refused = await company.say(task.threadId, "With a key it does not know");
    expect(await company.ended(refused)).toMatchObject({
      failure: { message: "The key for Acme AI was refused." },
      status: "failed",
    });
  }, 900_000);

  it("sets an account up at one that takes 40 seconds, and waits for one that never answers", async () => {
    const gateway = await startGateway("sk-first", "gpt-5.6-sol");
    onTestFinished(() => gateway.close());
    gateway.takesMs = 40_000;
    const company = await startCompany(gateway);
    company.apply("sk-first");
    await company.says(slow);
    await company.ready();
    const task = await company.start("The first task");
    expect(await company.ended(task.runId)).toMatchObject(completed);

    const silent = await startGateway("sk-first", "gpt-5.6-sol");
    onTestFinished(() => silent.close());
    silent.takesMs = Infinity;
    company.apply("sk-first", silent);
    const waiting = await company.say(task.threadId, "Where nobody answers");
    await company.says(slow);
    await company.says(unreachable);
    // While it is asked again it stays that, and the Run stays in line.
    const asked = silent.asked.length;
    const seen = new Set<string | undefined>();
    await company.eventually(async () => {
      seen.add((await company.account()).detail);
      expect(silent.asked.length).toBeGreaterThan(asked);
    });
    expect([...seen]).toEqual([unreachable]);
    expect(["queued", "starting"]).toContain((await company.run(waiting)).status);
    silent.takesMs = 0;
    expect(await company.ended(waiting)).toMatchObject(completed);
  }, 900_000);
});
