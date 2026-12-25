import { readTestResource } from "../server/test-host-api-request.js";
import { parseCaptureJsonl } from "@opensteer/shared/test-support/captureJsonl";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createId,
  ModelSelectionSchema,
  type HarnessInstanceId,
  type ModelSelection,
  type ThreadId,
} from "@opensteer/core";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import { RunnerRegistry } from "@opensteer/orchestration";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomaticModelsView } from "@opensteer/protocol";
import {
  configurePersonalRemoteAccess,
  enrollmentToken,
} from "../runtime/personal-machine.test-support.js";
import { startRunner } from "./recording-runner.test-support.js";
import { startVerticalStack, type VerticalStack } from "./vertical-stack.test-support.js";

/*
 * Naming a task is Host-owned background work: the Host picks a light model,
 * asks the Runner holding that account for text, and applies the answer
 * through its fence. Each journey drives the real Host, Runner and Codex
 * driver against a fake app server whose naming turns a script decides per
 * model, so a candidate can fail, hold, or answer.
 */

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Reason: these journeys need the PostgreSQL that `pnpm test:integration` provides.
const integration = databaseUrl ? describe : describe.skip;
const fakeCodexAppServer = fileURLToPath(
  new URL(
    "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
    import.meta.url,
  ),
);
const taskModel = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {
    effort: "low",
  },
  providerId: "openai",
});
const waitOptions = {
  timeout: 20_000,
  interval: 50,
};
interface Captured {
  readonly method?: string;
  readonly captureProcessId?: number;
  readonly params?: {
    readonly clientInfo?: {
      readonly name?: string;
    };
  };
  readonly fakeTitleTurn?: {
    readonly pid: number;
    readonly model: string;
  };
  readonly fakeOpensteerTokenEnvironment?: {
    readonly agentTools: boolean;
  };
  readonly fakeThreadConfig?: {
    readonly config: Readonly<Record<string, unknown>>;
  };
}
type TitleScript = Record<
  string,
  {
    reply?: string;
    error?: string;
    hold?: string;
  }
>;
integration("Task naming through the Runner", () => {
  let stack: VerticalStack | undefined;
  const scratches: string[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    await stack?.close();
    stack = undefined;
    for (const path of scratches.splice(0))
      await rm(path, {
        force: true,
        recursive: true,
      });
  }, 60_000);
  async function scratchFolder() {
    const scratch = await mkdtemp(join(tmpdir(), "opensteer-naming-"));
    scratches.push(scratch);
    return scratch;
  }
  async function start() {
    const scratch = await scratchFolder();
    const codexHome = join(scratch, "codex-home");
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    await writeFile(
      join(codexHome, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-naming-fixture", auth_mode: "apikey" }),
    );
    vi.stubEnv("CODEX_HOME", codexHome);
    const captureFile = join(scratch, "capture.jsonl");
    const scriptFile = join(scratch, "titles.json");
    stack = await startVerticalStack({
      catalogTimeoutMs: 30_000,
      databaseUrl: databaseUrl!,
      harnessInstance: {
        config: {},
        driverKind: "codex",
        sourceId: "openai",
        stateKind: "ambient",
      },
      harnesses: () => {
        const registry = new HarnessRegistry();
        registry.registerDriver(
          new CodexHarnessDriver({
            launch: {
              arguments: [
                fakeCodexAppServer,
                "--scenario=vertical",
                `--capture=${captureFile}`,
                "--capture-process-id",
                "--unique-threads",
                "--background-models",
                `--title-script=${scriptFile}`,
              ],
              executable: process.execPath,
            },
          }),
        );
        return registry;
      },
      runTimeoutMs: 60_000,
    });
    const active = stack;
    const captured = async (): Promise<Captured[]> =>
      parseCaptureJsonl<Captured>(await readFile(captureFile, "utf8").catch(() => ""));
    return {
      active,
      captured,
      script: (script: TitleScript) => writeFile(scriptFile, JSON.stringify(script)),
      hold: (name: string) => join(scratch, name),
      release: (file: string) => writeFile(file, ""),
      /** The models naming turns ran on, in order. */
      turns: async () =>
        (await captured()).flatMap((line) => (line.fakeTitleTurn ? [line.fakeTitleTurn] : [])),
      task: async (text: string, modelSelection: ModelSelection = taskModel) => {
        const threadId = await active.createThread({
          generateTitle: true,
          modelSelection,
          title: text.slice(0, 40),
          idempotencyKey: `naming-${randomUUID()}`,
        });
        return threadId;
      },
      send: (threadId: ThreadId, text: string) =>
        active.sendMessage({
          text,
          threadId,
        }),
      thread: (threadId: ThreadId) =>
        active.host.store.database
          .selectFrom("threads")
          .select(["title", "titleSource", "icon", "iconSource"])
          .where("id", "=", threadId)
          .executeTakeFirstOrThrow(),
      preview: async () => {
        const read = await active.api["automaticModels.get"]({});
        if (!read.ok) throw new Error(read.error.message);
        return read.data;
      },
      /**
       * The Runner watches Agent home's settings.json once a Run has used Agent home.
       * That first task names its icon; this returns once it has, so later turns are the test's.
       */
      watchSettings: async () => {
        const threadId = await active.createThread({ modelSelection: taskModel, title: "First" });
        await active.sendMessage({ text: "Hello", threadId });
        await vi.waitFor(async () => {
          const thread = await active.host.store.database
            .selectFrom("threads")
            .select("iconSource")
            .where("id", "=", threadId)
            .executeTakeFirstOrThrow();
          expect(thread.iconSource, "the first task's icon was never named").toBe("generated");
        }, waitOptions);
        return (
          await parseCaptureJsonl<Captured>(await readFile(captureFile, "utf8").catch(() => ""))
        ).filter((line) => line.fakeTitleTurn).length;
      },
      /** Writes settings.json as an agent would, then waits until the Host has the Runner's read. */
      writeSettings: async (text: string, settled: (view: AutomaticModelsView) => boolean) => {
        await writeFile(join(active.agentHome.path, "settings.json"), text);
        await vi.waitFor(async () => {
          const read = await active.api["automaticModels.get"]({});
          if (!read.ok) throw new Error(read.error.message);
          expect(settled(read.data), "the Host never saw the new settings.json").toBe(true);
        }, waitOptions);
      },
    };
  }
  it("names a new task through its account's Runner without holding up the Run", async () => {
    const f = await start();
    const held = f.hold("first");
    await f.script({
      "gpt-6-luna": {
        reply: "Help desk migration\nplane",
        hold: held,
      },
    });
    const threadId = await f.task("Plan moving our support team to a new help desk");
    const turn = await f.send(threadId, "Plan moving our support team to a new help desk");
    // The Run completed while its task's naming was still held open.
    expect(turn.status).toBe("completed");
    await vi.waitFor(async () => expect(await f.turns()).toHaveLength(1), waitOptions);
    expect(await f.thread(threadId)).toMatchObject({
      titleSource: "provisional",
      iconSource: "provisional",
    });
    await f.release(held);
    await vi.waitFor(
      async () =>
        expect(await f.thread(threadId)).toEqual({
          title: "Help desk migration",
          titleSource: "generated",
          icon: "plane",
          iconSource: "generated",
        }),
      waitOptions,
    );
    const capture = await f.captured();
    const [naming] = await f.turns();
    expect(naming!.model).toBe("gpt-6-luna");
    // One engine process answered, and it listed no models.
    const namingProcess = capture.filter((line) => line.captureProcessId === naming!.pid);
    expect(namingProcess.filter((line) => line.method === "initialize")).toHaveLength(1);
    expect(namingProcess.some((line) => line.method === "model/list")).toBe(false);
    // Naming holds no agent-tools token, unlike the Run's own conversation;
    // no engine process holds one, since a shared engine serves many Runs.
    const processTokens = capture.flatMap(
      (line) => line.fakeOpensteerTokenEnvironment?.agentTools ?? [],
    );
    expect(processTokens.length).toBeGreaterThan(1);
    expect(processTokens).not.toContain(true);
    const conversationTokens = (lines: readonly Captured[]) =>
      lines.flatMap((line) => {
        const headers = line.fakeThreadConfig?.config["mcp_servers.opensteer.http_headers"];
        if (!line.fakeThreadConfig) return [];
        const authorization = (headers as { readonly Authorization?: unknown } | undefined)
          ?.Authorization;
        return [typeof authorization === "string" && authorization.startsWith("Bearer ")];
      });
    expect(conversationTokens(namingProcess)).toEqual([false]);
    expect(conversationTokens(capture)).toContain(true);
    expect(
      namingProcess.filter(
        (line) => line.method === "initialize" && line.params?.clientInfo?.name === "Opensteer",
      ),
    ).toHaveLength(1);
  });
  it("moves past a usage-limited model after refreshing its catalog, falls back to the task model, and asks again on the next Run", async () => {
    const f = await start();
    const named = async (threadId: ThreadId, title: string) =>
      vi.waitFor(
        async () =>
          expect(await f.thread(threadId)).toMatchObject({
            title,
            titleSource: "generated",
          }),
        waitOptions,
      );
    const models = async () => (await f.turns()).map((turn) => turn.model);
    await f.script({
      "gpt-6-luna": {
        error: "You've hit your usage limit. Try again later.",
      },
      "gpt-5.6-luna": {
        reply: "Quarterly plan\ncalendar",
      },
    });
    const limited = await f.task("Draft the quarterly plan");
    await f.send(limited, "Draft the quarterly plan");
    await named(limited, "Quarterly plan");
    expect(await models()).toEqual(["gpt-6-luna", "gpt-5.6-luna"]);
    // The failed account's catalog was asked for afresh before the next attempt.
    const capture = await f.captured();
    const failed = capture.findIndex((line) => line.fakeTitleTurn?.model === "gpt-6-luna");
    const next = capture.findIndex((line) => line.fakeTitleTurn?.model === "gpt-5.6-luna");
    expect(capture.slice(failed, next).some((line) => line.method === "model/list")).toBe(true);
    await f.script({
      "gpt-6-luna": {
        error: "You've hit your usage limit.",
      },
      "gpt-5.6-luna": {
        error: "Model unavailable.",
      },
      "gpt-5.6-sol": {
        reply: "Fallback name\nmap",
      },
    });
    const fallback = await f.task("Book the venue for the offsite");
    await f.send(fallback, "Book the venue for the offsite");
    await named(fallback, "Fallback name");
    expect((await models()).slice(2)).toEqual(["gpt-6-luna", "gpt-5.6-luna", "gpt-5.6-sol"]);
    await f.script({
      "gpt-6-luna": {
        error: "You've hit your usage limit.",
      },
      "gpt-5.6-luna": {
        error: "Model unavailable.",
      },
      "gpt-5.6-sol": {
        error: "You've hit your usage limit.",
      },
    });
    const unnamed = await f.task("Sort the receipts from March");
    await f.send(unnamed, "Sort the receipts from March");
    // Every attempt failed and the last one's catalog refresh has been asked for.
    await vi.waitFor(async () => {
      const lines = await f.captured();
      const last = lines.findLastIndex((line) => line.fakeTitleTurn !== undefined);
      expect((await models()).slice(5)).toEqual(["gpt-6-luna", "gpt-5.6-luna", "gpt-5.6-sol"]);
      expect(lines.slice(last).some((line) => line.method === "model/list")).toBe(true);
    }, waitOptions);
    expect(await f.thread(unnamed)).toMatchObject({
      titleSource: "provisional",
      iconSource: "provisional",
    });
    await f.script({
      "gpt-6-luna": {
        reply: "March receipts\nmail",
      },
    });
    await f.send(unnamed, "Start with the hotel ones");
    await named(unnamed, "March receipts");
    expect((await models()).slice(8)).toEqual(["gpt-6-luna"]);
  });
  it("names a task whose next Run asked while its failing naming was still running", async () => {
    // The next Run's request came while the last attempt was out (on workbench-1, during its
    // catalog refresh): it joined that job, which ended unnamed, and nothing asked again.
    const f = await start();
    const last = f.hold("last-attempt");
    await f.script({
      "gpt-6-luna": { error: "You've hit your usage limit." },
      "gpt-5.6-luna": { error: "Model unavailable." },
      "gpt-5.6-sol": { error: "You've hit your usage limit.", hold: last },
    });
    const threadId = await f.task("Sort the receipts from March");
    await f.send(threadId, "Sort the receipts from March");
    await vi.waitFor(
      async () =>
        expect((await f.turns()).map((turn) => turn.model)).toEqual([
          "gpt-6-luna",
          "gpt-5.6-luna",
          "gpt-5.6-sol",
        ]),
      waitOptions,
    );
    // The last attempt is out; the task's next Run asks for its name meanwhile.
    await f.script({ "gpt-6-luna": { reply: "March receipts\nmail" } });
    await f.send(threadId, "Start with the hotel ones");
    expect(await f.thread(threadId)).toMatchObject({ titleSource: "provisional" });
    await f.release(last);
    await vi.waitFor(
      async () =>
        expect(await f.thread(threadId)).toMatchObject({
          title: "March receipts",
          titleSource: "generated",
        }),
      waitOptions,
    );
    expect((await f.turns()).map((turn) => turn.model).slice(3)).toEqual(["gpt-6-luna"]);
  });
  it("keeps a person's rename made while naming is in flight", async () => {
    const f = await start();
    const held = f.hold("rename");
    await f.script({
      "gpt-6-luna": {
        reply: "Generated name\nplane",
        hold: held,
      },
    });
    const threadId = await f.task("Find a dentist near the office");
    await f.send(threadId, "Find a dentist near the office");
    await vi.waitFor(async () => expect(await f.turns()).toHaveLength(1), waitOptions);
    const renamed = await f.active.api["commands.dispatch"]({
      type: "thread.rename",
      threadId,
      title: "Dentist",
      idempotencyKey: `rename-${randomUUID()}`,
    });
    if (!renamed.ok) throw new Error(renamed.error.message);
    await f.release(held);
    // The icon was still provisional, so it settles; the person's title stays.
    await vi.waitFor(
      async () =>
        expect(await f.thread(threadId)).toEqual({
          title: "Dentist",
          titleSource: "chosen",
          icon: "plane",
          iconSource: "generated",
        }),
      waitOptions,
    );
  });
  it("rejects a disconnected attempt's late answer and names through the reconnected Runner", async () => {
    const f = await start();
    const stale = f.hold("stale");
    const fresh = f.hold("fresh");
    await f.script({
      "gpt-6-luna": {
        reply: "Stale name\nplane",
        hold: stale,
      },
    });
    const threadId = await f.task("Renew the car insurance");
    await f.send(threadId, "Renew the car insurance");
    await vi.waitFor(async () => expect(await f.turns()).toHaveLength(1), waitOptions);
    const [held] = await f.turns();
    // Later attempts, on any candidate, answer freshly once released.
    const answer = {
      reply: "Fresh name\nmail",
      hold: fresh,
    };
    await f.script({
      "gpt-6-luna": answer,
      "gpt-5.6-luna": answer,
      "gpt-5.6-sol": answer,
    });
    f.active.network.drop();
    // The Host gave up the dropped attempt at once and asked the reconnected Runner.
    await vi.waitFor(async () => expect(await f.turns()).toHaveLength(2), waitOptions);
    await f.release(stale);
    await vi.waitFor(() => expect(alive(held!.pid)).toBe(false), waitOptions);
    expect(await f.thread(threadId)).toMatchObject({
      titleSource: "provisional",
    });
    await f.release(fresh);
    await vi.waitFor(
      async () =>
        expect(await f.thread(threadId)).toEqual({
          title: "Fresh name",
          titleSource: "generated",
          icon: "mail",
          iconSource: "generated",
        }),
      waitOptions,
    );
  });
  it("looks for nameless tasks when the main computer connects, not when another one does", async () => {
    const f = await start();
    const held = f.hold("away");
    await f.script({ "gpt-6-luna": { reply: "Late name\nplane", hold: held } });
    const threadId = await f.task("Book the ferry to the island");
    await f.send(threadId, "Book the ferry to the island");
    await vi.waitFor(async () => expect(await f.turns()).toHaveLength(1), waitOptions);
    const { host } = f.active;
    const home = {
      api: f.active.api,
      runtime: host,
      ownerHeaders: { cookie: f.active.sessionCookie, origin: f.active.hostOrigin.origin },
    };
    await configurePersonalRemoteAccess(home, {
      schemaVersion: 1,
      mode: "private",
      routeOrigin: "https://personal.naming.test",
    });
    const token = await enrollmentToken(home, {
      allowedModules: ["agents"],
      idempotencyKey: "naming-laptop",
      name: "Laptop",
    });
    // The main computer goes away while it names the task, which stays nameless.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    f.active.network.block();
    await vi.waitFor(
      () =>
        expect(warn).toHaveBeenCalledWith(
          "Thread naming found no name",
          expect.objectContaining({ threadId }),
        ),
      waitOptions,
    );
    warn.mockRestore();
    const passes = vi.spyOn(host.store, "listThreadNamingCandidates");
    const registered = vi.spyOn(RunnerRegistry.prototype, "register");
    const environmentId = createId("environment");
    const laptop = await startRunner(
      { origin: f.active.hostOrigin },
      {
        dataDirectory: join(await scratchFolder(), "laptop"),
        environmentId,
        kind: "local",
        name: "Laptop",
        runnerId: createId("runner"),
        token,
      },
    );
    try {
      // A pass starts once the laptop is attached and its catalogs are synced, in either order.
      await vi.waitFor(async () => {
        const runners = registered.mock.contexts[0] as RunnerRegistry | undefined;
        expect(runners?.isAttached(environmentId)).toBe(true);
        const [account] = await host.store.listHarnessInstances({
          environmentIds: [environmentId],
        });
        const catalog = account && (await host.store.getHarnessCatalog(environmentId, account.id));
        expect(catalog?.status).toBe("ready");
      }, waitOptions);
      expect(passes).not.toHaveBeenCalled();
      await f.script({ "gpt-6-luna": { reply: "Island ferry\nplane" } });
      f.active.network.unblock();
      await vi.waitFor(
        async () =>
          expect(await f.thread(threadId)).toMatchObject({
            title: "Island ferry",
            titleSource: "generated",
            iconSource: "generated",
          }),
        waitOptions,
      );
      // Both computers have connected by now: only the main one's connection looked.
      expect(passes).toHaveBeenCalledTimes(1);
    } finally {
      passes.mockRestore();
      registered.mockRestore();
      await laptop.stop();
    }
  });
  it("names with the person's naming list from settings.json, and keeps it while the file is broken", async () => {
    const f = await start();
    await f.script({
      "gpt-5.6-luna": { reply: "Lease offers\nmail" },
      "gpt-6-luna": { reply: "Recommended\nmail" },
    });
    const warmed = await f.watchSettings();
    expect((await f.preview()).file).toEqual({ status: "missing" });
    await f.writeSettings(
      JSON.stringify({
        backgroundModels: { naming: [{ engine: "codex", model: "gpt-5.6-luna" }] },
      }),
      (view) => view.file.status === "valid",
    );
    const named = await f.task("Compare the two lease offers");
    await f.send(named, "Compare the two lease offers");
    await vi.waitFor(
      async () => expect(await f.thread(named)).toMatchObject({ title: "Lease offers" }),
      waitOptions,
    );
    await f.writeSettings(
      '{\n  "backgroundModels": {,\n}',
      (view) => view.file.status === "invalid",
    );
    expect((await f.preview()).file.error).toMatchObject({
      path: join(f.active.agentHome.path, "settings.json"),
      line: 2,
      column: 24,
    });
    const kept = await f.task("Compare the two lease offers again");
    await f.send(kept, "Compare the two lease offers again");
    await vi.waitFor(
      async () => expect(await f.thread(kept)).toMatchObject({ title: "Lease offers" }),
      waitOptions,
    );
    expect((await f.turns()).slice(warmed).map((turn) => turn.model)).toEqual([
      "gpt-5.6-luna",
      "gpt-5.6-luna",
    ]);
  });
  it("never names on an account the person excluded, its own task's included, and uses it once allowed", async () => {
    const f = await start();
    await f.script({
      "gpt-6-luna": {
        reply: "Lease offers\nmail",
      },
    });
    const warmed = await f.watchSettings();
    const before = { ok: true as const, data: await readTestResource(f.active.api, "harness") };
    const account = before.data.harnesses[0]!.id;
    await f.writeSettings(
      JSON.stringify({ backgroundModels: { excludedAccounts: [account] } }),
      (view) => view.excludedAccounts.includes(account as HarnessInstanceId),
    );
    expect((await f.preview()).naming).toBeNull();
    const bootstrap = { ok: true as const, data: await readTestResource(f.active.api, "harness") };
    expect(bootstrap.data.harnesses).toMatchObject([
      {
        automaticEligible: false,
      },
    ]);
    const warn = vi.spyOn(console, "warn");
    try {
      const threadId = await f.task("Compare the two lease offers");
      await f.send(threadId, "Compare the two lease offers");
      // The task's own model is excluded too, so the job ends without asking anyone.
      await vi.waitFor(
        () =>
          expect(warn).toHaveBeenCalledWith(
            "Thread naming found no name",
            expect.objectContaining({
              threadId,
              candidates: 0,
            }),
          ),
        waitOptions,
      );
      expect((await f.turns()).slice(warmed)).toEqual([]);
      expect(await f.thread(threadId)).toMatchObject({
        titleSource: "provisional",
      });
      await f.writeSettings("{}", (view) => view.excludedAccounts.length === 0);
      await f.send(threadId, "Start with the cheaper one");
      await vi.waitFor(
        async () =>
          expect(await f.thread(threadId)).toMatchObject({
            title: "Lease offers",
          }),
        waitOptions,
      );
      expect((await f.turns()).slice(warmed).map((turn) => turn.model)).toEqual(["gpt-6-luna"]);
    } finally {
      warn.mockRestore();
    }
  });
  it("won't fall back to a task's own arbitrary endpoint, which may not be the one its first Run used", async () => {
    const f = await start();
    await f.script({
      "gpt-6-luna": {
        reply: "Lease offers\nmail",
      },
    });
    const threadId = await f.task("Compare the two lease offers");
    const source = (sourceId: string) =>
      f.active.host.store.database
        .updateTable("harnessInstances")
        .set({
          sourceId,
        })
        .execute();
    const warn = vi.spyOn(console, "warn");
    try {
      await source("openai-compatible");
      await f.active.queueMessage({
        text: "Compare the two lease offers",
        threadId,
      });
      await vi.waitFor(
        () =>
          expect(warn).toHaveBeenCalledWith(
            "Thread naming found no name",
            expect.objectContaining({
              threadId,
              candidates: 0,
            }),
          ),
        waitOptions,
      );
      expect(await f.turns()).toEqual([]);
    } finally {
      warn.mockRestore();
      await source("openai");
    }
  });
});
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
