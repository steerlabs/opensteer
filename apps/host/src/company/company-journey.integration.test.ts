import type { HostApiCommandInput, HostApiCommandOutput } from "@opensteer/protocol";
import { ModelSelectionSchema, type HarnessInstanceId, type RunId } from "@opensteer/core";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import { RunnerRegistry } from "@opensteer/orchestration";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { startPersonalVertical } from "../runtime/personal-vertical.test-support.js";
import { startGateway } from "./company-gateway.test-support.js";

/*
 * What a person of a company lives through, on the real Host, Runner and Codex driver with a
 * scripted app server, and a gateway that answers only to the company's key.
 */

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const fakeCodex = fileURLToPath(
  new URL(
    "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
    import.meta.url,
  ),
);
const waitMs = 60_000;

// Without a database there is no Home to run.
(databaseUrl ? describe : describe.skip)("A person of a company", () => {
  it("works on what it gives, within what it allows, from its first rules to its last", async ({
    onTestFinished,
  }) => {
    const scratch = await mkdtemp(join(tmpdir(), "opensteer-company-"));
    onTestFinished(() => rm(scratch, { force: true, recursive: true }));
    const capture = join(scratch, "capture.jsonl");
    // The engine answers a turn only while this is here.
    const answers = join(scratch, "answers");
    await writeFile(answers, "");
    const gateway = await startGateway("sk-company-first", "gpt-5.6-sol", "gpt-6-luna");
    onTestFinished(() => gateway.close());
    const hostLog: string[] = [];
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
                `--capture=${capture}`,
                `--hold-turn-start-file=${answers}`,
              ],
              executable: process.execPath,
            },
          }),
        );
        return registry;
      },
      hostLog: (line) => hostLog.push(line),
      pluginSync: true,
      runTimeoutMs: waitMs,
    });
    onTestFinished(() => stack.close());
    const { database } = stack.host.store;
    const texts = vi.spyOn(RunnerRegistry.prototype, "backgroundText");

    const account = {
      name: "Acme AI",
      engine: "codex",
      source: "openai-compatible",
      baseUrl: gateway.baseUrl,
      secret: "acme-ai",
      default: true,
    };
    const rules = (models: readonly string[], more: object = {}) => ({
      name: "Acme",
      accounts: {
        ai: { ...account, models: Object.fromEntries(models.map((model) => [model, {}])) },
      },
      ...more,
    });
    const files = {
      "AGENTS.md": "ACME_RULES: call every customer by name.",
      "skills/expenses/SKILL.md":
        "---\nname: expenses\ndescription: File an expense.\n---\nUse the form.",
    };
    const apply = (settings: object | null, key: string | null = "sk-company-first") =>
      putCompanyInForce(database, settings, {
        files,
        secrets: key === null ? {} : { "acme-ai": key },
      });
    const send = async (command: HostApiCommandInput): Promise<HostApiCommandOutput> => {
      const result = await stack.api["commands.dispatch"](command);
      if (!result.ok) throw new Error(result.error.message);
      return result.data;
    };
    const eventually = <T>(read: () => Promise<T>) =>
      vi.waitFor(read, { interval: 100, timeout: waitMs });
    const companyAccounts = async () =>
      (await stack.host.store.listHarnessInstances()).filter((row) => row.providedBy !== null);
    const offered = async (id: HarnessInstanceId) => {
      const catalog = await stack.host.store.getHarnessCatalog(stack.environmentId, id);
      return (catalog?.models ?? []).flatMap((model) =>
        model.unavailableReason ? [] : [model.modelId as string],
      );
    };
    const run = (id: RunId) =>
      database.selectFrom("runs").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    const ended = (id: RunId) =>
      eventually(async () => {
        const row = await run(id);
        expect(["completed", "failed", "interrupted"]).toContain(row.status);
        return row;
      });
    /** A new task, with the account and model an app names; without them the Home chooses. */
    const start = async (
      text: string,
      on?: HarnessInstanceId,
      modelId = "gpt-5.6-sol",
      picked?: boolean,
    ) => {
      const modelSelection = ModelSelectionSchema.parse({
        modelId,
        options: {},
        providerId: "openai",
      });
      const started = await send({
        type: "thread.start",
        idempotencyKey: crypto.randomUUID(),
        content: [{ type: "text", text }],
        ...(on ? { execution: { harnessInstanceId: on, modelSelection } } : {}),
        ...(picked === undefined ? {} : { picked }),
      });
      if (started.type !== "thread.start" || !started.run) throw new Error("No Run started");
      return { runId: started.run.id, threadId: started.thread.id };
    };
    const say = async (threadId: Awaited<ReturnType<typeof start>>["threadId"], text: string) => {
      const { runId } = await stack.queueMessage({ text, threadId });
      if (!runId) throw new Error("No Run started");
      return ended(runId);
    };

    // A task of the person's own, from before.
    const own = await stack.createThread({
      modelSelection: ModelSelectionSchema.parse({
        modelId: "gpt-5.6-sol",
        options: {},
        providerId: "openai",
      }),
    });
    expect(await say(own, "Before the company")).toMatchObject({ status: "completed" });
    const mine = stack.harnessInstanceId;
    /** The account a new task runs on. */
    const runsOn = async (...task: Parameters<typeof start>) => {
      const row = await ended((await start(...task)).runId);
      expect(row).toMatchObject({ failure: null, status: "completed" });
      return row.harnessInstanceId;
    };
    const lastChoice = async () => {
      const { ownerId } = await database
        .selectFrom("personalSettings")
        .select("ownerId")
        .executeTakeFirstOrThrow();
      const { history } = await stack.host.store.getExecutionPreferences(ownerId);
      return history[0]?.harnessInstanceId;
    };
    expect(await runsOn("Chosen before the company", mine)).toBe(mine);

    // The rules arrive. The first task names nothing and runs on what the company gave.
    apply(rules(["gpt-5.6-sol", "gpt-6-luna"]));
    const given = await eventually(async () => {
      const [row] = await companyAccounts();
      expect(row && (await offered(row.id))).toEqual(["gpt-5.6-sol", "gpt-6-luna"]);
      return row!;
    });
    // Also for a person who worked before: it is their last choice now, once.
    await eventually(async () => expect(await lastChoice()).toBe(given.id));
    const first = await start("The first task");
    expect(await ended(first.runId)).toMatchObject({
      failure: null,
      harnessInstanceId: given.id,
      status: "completed",
    });
    const captured = await readFile(capture, "utf8");
    expect(captured).toContain("ACME_RULES: call every customer by name.");
    expect(captured).toContain("company_skills:expenses");

    // Their own pick counts as always. While it may not run, tasks start elsewhere, and that is no
    // pick: afterwards theirs is back.
    const both = ["gpt-5.6-sol", "gpt-6-luna"];
    expect(await runsOn("Mine again", mine)).toBe(mine);
    expect(await runsOn("And on")).toBe(mine);
    apply(rules(both, { limits: { companyOnly: ["accounts"] } }));
    expect(await runsOn("While only theirs may work", given.id, both[0], false)).toBe(given.id);
    apply(rules(both));
    expect(await runsOn("When mine may work again")).toBe(mine);
    // Picking what the Home would have started on by itself is one.
    apply(rules(both, { limits: { companyOnly: ["accounts"] } }));
    expect(await runsOn("Theirs, by choice", given.id, both[0], true)).toBe(given.id);
    apply(rules(both));
    expect(await runsOn("And on with theirs")).toBe(given.id);

    // A title is asked of an account of the chat's own owner, both ways round, and the person can
    // read the same: only names of their chats with the company ever go to its account.
    const named = (text: string) =>
      eventually(async () => {
        const jobs = texts.mock.calls.filter(([job]) => job.prompt.includes(text));
        expect(jobs).not.toEqual([]);
        return new Set(jobs.map(([job]) => job.harnessInstanceId));
      });
    for (const text of ["Mine again", "When mine may work again"])
      expect(await named(text)).toEqual(new Set([mine]));
    for (const text of ["The first task", "Theirs, by choice"])
      expect(await named(text)).toEqual(new Set([given.id]));
    const background = await stack.api["automaticModels.get"]({});
    if (!background.ok) throw new Error(background.error.message);
    expect(background.data.naming?.harnessInstanceId).toBe(given.id);
    for (const job of [background.data.light, background.data.deep])
      expect(job?.harnessInstanceId).not.toBe(given.id);

    // A message brings a choice of its own and waits behind other work. What the rules say as it
    // starts counts, not what they said as it was taken in.
    for (const [text, on, modelId, then] of [
      ["Mine, too late", mine, both[0]!, rules(both, { limits: { companyOnly: ["accounts"] } })],
      ["This model, too late", given.id, both[1]!, rules([both[0]!])],
    ] as const) {
      await rm(answers);
      const ahead = await start(`Ahead of: ${text}`, given.id, both[0]);
      await eventually(async () =>
        expect(await readFile(capture, "utf8")).toContain(`Ahead of: ${text}`),
      );
      const taken = await send({
        type: "thread.sendMessage",
        delivery: "queue",
        threadId: ahead.threadId,
        idempotencyKey: crypto.randomUUID(),
        content: [{ type: "text", text }],
        execution: {
          harnessInstanceId: on,
          modelSelection: ModelSelectionSchema.parse({
            modelId,
            options: {},
            providerId: "openai",
          }),
        },
      });
      expect(taken).toMatchObject({ type: "thread.sendMessage" });
      apply(then);
      await writeFile(answers, "");
      expect(await ended(ahead.runId)).toMatchObject({ status: "completed" });
      const late = await eventually(async () => {
        const [row] = await database
          .selectFrom("runs")
          .select("id")
          .where("threadId", "=", ahead.threadId)
          .where("id", "!=", ahead.runId)
          .execute();
        expect(row).toBeDefined();
        return row!.id;
      });
      expect(await ended(late)).toMatchObject({
        failure: { message: "Not allowed by Acme." },
        harnessInstanceId: on,
        status: "failed",
      });
      expect(await readFile(capture, "utf8")).not.toMatch(
        new RegExp(`(?<!Ahead of: )${text}`, "u"),
      );
      apply(rules(both));
      await eventually(async () => expect(await offered(given.id)).toEqual(both));
    }

    // Its key is replaced: the same account goes on, with the new one.
    gateway.keys.clear();
    gateway.keys.add("sk-company-second");
    apply(rules(["gpt-5.6-sol", "gpt-6-luna"]), "sk-company-second");
    await eventually(async () => expect(gateway.asked).toContain("sk-company-second"));
    await eventually(async () => expect(await offered(given.id)).toHaveLength(2));
    expect((await companyAccounts()).map(({ id }) => id)).toEqual([given.id]);
    expect(await say(first.threadId, "With the new key")).toMatchObject({ status: "completed" });

    // Its rules cannot be read for a moment: nothing of it runs, says so, and is still there after.
    putCompanyInForce(database, null, { suspended: true });
    const [paused] =
      (await stack.host.store.getHarnessCatalog(stack.environmentId, given.id))?.models ?? [];
    expect(paused?.unavailableReason).toMatch(
      /^Your company's settings on this computer can't be used/u,
    );
    const { runId: waiting } = await stack.queueMessage({
      text: "While it is suspended",
      threadId: first.threadId,
    });
    apply(rules(["gpt-5.6-sol", "gpt-6-luna"]), "sk-company-second");
    expect(await ended(waiting!)).toMatchObject({
      harnessInstanceId: given.id,
      status: "completed",
    });
    expect((await companyAccounts()).map(({ id }) => id)).toEqual([given.id]);

    // The gateway moves while the account works. That work ends where it began, and a Run that is
    // due just then waits for the account. A model that is not there any more says so.
    const other = await start("Another task", given.id, "gpt-6-luna");
    expect(await ended(other.runId)).toMatchObject({ status: "completed" });
    await rm(answers);
    const before = await stack.queueMessage({ text: "Before the move", threadId: first.threadId });
    await eventually(async () =>
      expect(await readFile(capture, "utf8")).toContain("Before the move"),
    );
    const next = await startGateway("sk-company-second", "gpt-6.1-terra", "gpt-6-luna");
    onTestFinished(() => next.close());
    const old = account.baseUrl;
    account.baseUrl = next.baseUrl;
    apply(rules(["gpt-6.1-terra", "gpt-6-luna"]), "sk-company-second");
    // It moves the moment that work ended, so this is looked at before.
    expect(await companyAccounts()).toMatchObject([{ config: { baseUrl: old }, id: given.id }]);
    await writeFile(answers, "");
    expect(await ended(before.runId!)).toMatchObject({ status: "completed" });
    const onIt = { failure: null, harnessInstanceId: given.id, status: "completed" };
    expect(await say(other.threadId, "While it moves")).toMatchObject(onIt);
    await eventually(async () =>
      expect(await companyAccounts()).toMatchObject([
        { config: { baseUrl: next.baseUrl }, id: given.id },
      ]),
    );
    await eventually(async () => expect(await offered(given.id)).toHaveLength(2));
    expect(next.asked).toContain("sk-company-second");
    expect(await say(other.threadId, "At the new address")).toMatchObject(onIt);
    expect(await say(first.threadId, "On a model that stayed behind")).toMatchObject({
      failure: { message: "Not allowed by Acme." },
      status: "failed",
    });

    // IT deletes its key: nothing runs on it from then on, and its tasks are there when a key is.
    apply(rules(["gpt-6.1-terra", "gpt-6-luna"]), null);
    expect(await say(other.threadId, "Without a key")).toMatchObject({
      failure: { message: "There is no key from Acme for this AI account." },
      status: "failed",
    });
    await eventually(async () => {
      const row = await database
        .selectFrom("harnessInstances")
        .select("providedDigest")
        .where("id", "=", given.id)
        .executeTakeFirstOrThrow();
      expect(row.providedDigest).toBeNull();
    });
    apply(rules(["gpt-6.1-terra", "gpt-6-luna"]), "sk-company-second");
    expect(await say(other.threadId, "With a key again")).toMatchObject({
      harnessInstanceId: given.id,
      status: "completed",
    });

    // A model is taken out: the task that has it is refused.
    apply(rules(["gpt-6.1-terra"]), "sk-company-second");
    expect(await offered(given.id)).toEqual(["gpt-6.1-terra"]);
    expect(await say(other.threadId, "On a model that is gone")).toMatchObject({
      failure: { message: "Not allowed by Acme." },
      status: "failed",
    });

    // The account is taken back while it works.
    await rm(answers);
    const working = await start("Work that is cut short", given.id, "gpt-6.1-terra");
    await eventually(async () =>
      expect(await readFile(capture, "utf8")).toContain("Work that is cut short"),
    );
    apply({ name: "Acme" });
    expect(await ended(working.runId)).toMatchObject({
      failure: {
        code: "account-withdrawn",
        message: "Acme took this AI account back while the task was running.",
      },
      harnessInstanceId: given.id,
      status: "failed",
    });
    await writeFile(answers, "");
    await eventually(async () => expect(await companyAccounts()).toEqual([]));
    // It is out of what the person remembers, so the choice before it is back.
    expect(await lastChoice()).toBe(mine);
    await eventually(async () => {
      const row = await database
        .selectFrom("harnessInstances")
        .select("providedDigest")
        .where("id", "=", given.id)
        .executeTakeFirstOrThrow();
      expect(row.providedDigest).toBeNull();
    });

    // It comes back on another engine: a task that was on it says so, and what to do.
    const { baseUrl: _address, ...elsewhere } = account;
    apply({
      name: "Acme",
      accounts: { ai: { ...elsewhere, engine: "claude", source: "anthropic" } },
    });
    expect(await say(first.threadId, "On another engine")).toMatchObject({
      failure: {
        message:
          "Acme AI now uses Claude Code instead of Codex. Choose a model for this task to go on.",
      },
      status: "failed",
    });

    // Only the company's accounts may work, and none at full access. The person's own stays,
    // says so, and comes back with the limit.
    apply({ name: "Acme", limits: { access: "auto", companyOnly: ["accounts"] } });
    expect(await offered(stack.harnessInstanceId)).toEqual([]);
    expect(await say(own, "While it is not allowed")).toMatchObject({
      failure: { message: "Not allowed by Acme." },
      status: "failed",
    });
    apply({ name: "Acme", limits: { access: "auto" } });
    expect(await say(own, "Allowed again, but held back")).toMatchObject({
      accessMode: "auto",
      status: "completed",
    });
    apply(null);
    expect(await say(own, "As before")).toMatchObject({
      accessMode: "full-access",
      status: "completed",
    });

    // The key went to the engine and the gateway, and nowhere else.
    const messages = await database.selectFrom("messages").select("content").execute();
    const catalogs = await database.selectFrom("harnessCatalogs").select("catalog").execute();
    const commands = await database.selectFrom("commands").select("payload").execute();
    expect(
      [
        JSON.stringify([messages, catalogs, commands]),
        await readFile(capture, "utf8"),
        ...hostLog,
      ].filter((text) => text.includes("sk-company")),
    ).toEqual([]);
  }, 900_000);
});
