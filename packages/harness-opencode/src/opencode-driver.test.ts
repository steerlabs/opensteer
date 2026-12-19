import { createId, ModelSelectionSchema } from "@opensteer/core";
import type {
  HarnessAdapter,
  HarnessEvent,
  HarnessInput,
  HarnessRunInput,
  HarnessSession,
  HarnessSessionContext,
} from "@opensteer/harness";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  opencodeAgentToolsAuthorizationFile,
  opencodeInstructionsFile,
  opencodeSessionConfigHome,
} from "./configuration.js";
import {
  opencodeAuthFile,
  opencodeDataHome,
  readOpencodeAuthKey,
  removeOpencodeAuthEntry,
} from "./credentials.js";
import { OpencodeHarnessDriver, type OpencodeHarnessDependencies } from "./opencode-driver.js";

const adapters: HarnessAdapter[] = [];
const directories: string[] = [];
const fixture = fileURLToPath(new URL("./test-fixtures/fake-opencode-server.mjs", import.meta.url));
const notice = "No other computers are available.";
const terminal = new Set(["run.completed", "run.failed", "run.interrupted"]);

afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

interface Recorded {
  readonly kind: string;
  readonly path?: string;
  readonly method?: string;
  readonly pid?: number;
  readonly body?: unknown;
  readonly config?: unknown;
  readonly env?: Readonly<Record<string, unknown>>;
  readonly query?: Record<string, string>;
}

async function setup(scenario: string, transport?: OpencodeHarnessDependencies["transport"]) {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-opencode-"));
  directories.push(directory);
  const capturePath = join(directory, "capture.jsonl");
  const driver = new OpencodeHarnessDriver({
    executable: process.execPath,
    arguments: [fixture, scenario],
    interruptTimeoutMs: 1_800,
    transport: {
      headerTimeoutMs: 2_000,
      reconnectBaseDelayMs: 20,
      settleMs: 80,
      ...transport,
    },
  });
  const environment = {
    FAKE_OPENCODE_CAPTURE_PATH: capturePath,
    OPENCODE_SERVER_PASSWORD: "inherited",
    OPENSTEER_BROWSER_CDP_WS: "ws://fixture-first",
    PATH: "/fixture-shim:/bin",
  };
  const harnessInstanceId = createId("harnessInstance");
  const context: HarnessSessionContext = {
    accessMode: "approval-required",
    agentTools: {
      tools: ["opensteer_task_read"],
      toolsRevision: "test",
      instructions: "Tool guide",
      skills: [],
      token: "fixture-tool-token",
      url: "http://127.0.0.1:1/agent-tools",
    },
    commandEnvironment: {
      OPENSTEER_BROWSER_CDP_WS: environment.OPENSTEER_BROWSER_CDP_WS,
      OPENSTEER_EXECUTION_SCOPE: "first-scope",
      PATH: environment.PATH,
    },
    environment,
    environmentId: createId("environment"),
    harnessInstanceId,
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: "Fixture instructions",
    machineAccessNotice: notice,
    personalContext: true,
    personLineage: true,
    modelSelection: ModelSelectionSchema.parse({
      modelId: "union-alpha",
      nativeModelId: "union-alpha",
      options: {},
      providerId: "opencode",
    }),
    platformGuide: "Platform guide",
    providerState: {
      continuationKey: directory,
      kind: "isolated",
      privateStateRoot: directory,
      providerHomeDirectory: join(directory, "provider"),
      store: { directory: join(directory, "store"), id: "fixture-store" },
    },
    signal: new AbortController().signal,
    sharedEngine: {
      environment: { PATH: "/bin" },
      workingDirectory: directory,
      wrapProcessLaunch: (launch) => launch,
    },
    skills: undefined,
    threadId: createId("thread"),
    threadStateDirectory: join(directory, "thread"),
    workspacePath: directory,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [directory],
  };
  const adapter = await driver.create({
    config: {},
    instanceId: harnessInstanceId,
    sourceId: "opencode",
  });
  adapters.push(adapter);
  const auth = {
    config: {},
    environment,
    providerState: context.providerState,
    sourceId: "opencode",
    signal: context.signal,
    workingDirectory: directory,
  };
  return {
    adapter,
    context,
    directory,
    async signIn(key: string) {
      const session = await driver.authenticate(auth);
      if (session.status !== "pending") throw new Error("Expected a credential prompt");
      await session.submit?.(key);
      expect(await session.result).toMatchObject({ status: "ready" });
    },
    async capture(): Promise<Recorded[]> {
      return (await readFile(capturePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Recorded);
    },
    async open(overrides: Partial<HarnessSessionContext> = {}) {
      return await adapter.startSession({ ...context, ...overrides });
    },
    turn(text = "Test OpenCode"): HarnessRunInput {
      return {
        context: {
          assignment: null,
          threadState: { previousAssignment: null, previousRun: null },
          startedAt: "2026-12-07T00:00:00.000Z",
        },
        environment,
        inputs: [input(text)],
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal: new AbortController().signal,
      };
    },
  };
}

function input(text: string): HarnessInput {
  return {
    author: { displayName: "Test user", kind: "human", principalId: "fixture" },
    content: [{ type: "text", text }],
    createdAt: "2026-12-07T00:00:00.000Z",
    kind: "input",
    messageId: createId("message"),
  };
}

function observe(session: HarnessSession) {
  const events: HarnessEvent[] = [];
  const done = (async () => {
    try {
      for await (const event of session.events) events.push(event);
    } catch {
      // A fatal follower closes the stream with the same error as the terminal event.
    }
  })();
  return {
    events,
    done,
    async wait(predicate: (event: HarnessEvent) => boolean) {
      await vi.waitFor(() => expect(events.some(predicate)).toBe(true), {
        timeout: 5_000,
        interval: 10,
      });
      return events.find(predicate)!;
    },
  };
}

function textDeltas(events: HarnessEvent[]) {
  return events
    .flatMap((event) => (event.type === "assistant.delta" ? [event.data.text] : []))
    .join("");
}

async function runFixture(scenario: string, settings?: OpencodeHarnessDependencies["transport"]) {
  const fx = await setup(scenario, settings);
  const session = await fx.open();
  const observer = observe(session);
  const run = fx.turn();
  const execution = session
    .execute(run)
    .then(() => observer.wait((event) => terminal.has(event.type)));
  return { ...fx, ...observer, session, run, execution };
}

describe("OpenCode v2 adapter", () => {
  it("publishes text, reasoning, stable tool identities and exactly-once usage", async () => {
    const fx = await runFixture("happy");
    await fx.execution;
    expect(textDeltas(fx.events), JSON.stringify(fx.events)).toBe("Ready");
    expect(fx.events).toContainEqual({
      type: "reasoning.delta",
      data: { blockId: expect.any(String), text: "Think" },
    });
    expect(fx.events).toContainEqual({
      type: "tool.started",
      data: {
        callId: "tool_1",
        nodeId: undefined,
        tool: { namespace: "opencode", name: "bash" },
        arguments: { command: "echo fixture" },
      },
    });
    expect(fx.events.filter((event) => event.type === "run.usage")).toEqual([
      {
        type: "run.usage",
        data: {
          inputTokens: 5,
          outputTokens: 6,
          reasoningTokens: 2,
          cachedInputTokens: 3,
          cacheWriteTokens: 1,
        },
      },
    ]);
    expect(
      fx.events.filter((event) => terminal.has(event.type)).map((event) => event.type),
    ).toEqual(["run.completed"]);
    expect(await fx.capture()).toContainEqual(
      expect.objectContaining({
        method: "PUT",
        path: "/api/experimental/session/ses_root/instructions/entries/opensteer-run",
        body: { value: `## This Run's computers\n${notice}` },
      }),
    );
    expect(await readFile(opencodeInstructionsFile(fx.context), "utf8")).toContain(
      "Fixture instructions",
    );
    expect(
      (await stat(join(opencodeSessionConfigHome(fx.context), "opencode", "opencode.json"))).mode &
        0o777,
    ).toBe(0o600);
  });

  it.each(["drop", "silent"])(
    "recovers %s and backfills each text suffix once",
    async (scenario) => {
      const fx = await runFixture(
        scenario,
        scenario === "silent" ? { silenceTimeoutMs: 1_000 } : {},
      );
      await fx.execution;
      expect(textDeltas(fx.events)).toBe("FIRST SECOND THIRD");
      expect(fx.events.filter((event) => event.type === "assistant.message")).toHaveLength(1);
      expect(fx.events.filter((event) => event.type === "run.completed")).toHaveLength(1);
      expect((await fx.capture()).filter((row) => row.path === "/api/event")).toHaveLength(2);
    },
  );

  it.each([
    ["succeeded", "run.completed"],
    ["failed", "run.failed"],
    ["interrupted", "run.interrupted"],
    ["inactivity", "run.failed"],
  ])("recovers an execution that became %s while disconnected", async (outcome, expected) => {
    const fx = await runFixture(`gap-${outcome}`);
    await fx.execution;
    expect(textDeltas(fx.events)).toBe("FIRST BACKFILLED");
    expect(
      fx.events.filter((event) => terminal.has(event.type)).map((event) => event.type),
    ).toEqual([expected]);
    if (outcome === "failed")
      expect(fx.events.at(-1)).toMatchObject({ data: { code: "harness_usage_limit" } });
    if (outcome === "inactivity")
      expect(fx.events.at(-1)).toMatchObject({
        data: { message: expect.stringContaining("inactivity") },
      });
  });

  it("reconciles a settled permission and an outstanding form without opening either twice", async () => {
    const fx = await runFixture("requests-reconnect");
    const form = await fx.wait(
      (event) => event.type === "request.opened" && event.data.request.kind === "harness.input",
    );
    if (form.type !== "request.opened") throw new Error("Missing form");
    await fx.wait((event) => event.type === "request.cancelled");
    await fx.session.resolveRequest(form.data.request.id, {
      kind: "form",
      answers: { "question-0": ["blue"], "question-1": ["2.5"], "question-2": ["false"] },
    });
    await fx.execution;
    expect(fx.events.filter((event) => event.type === "request.opened")).toHaveLength(2);
    expect(fx.events.filter((event) => event.type === "request.cancelled")).toHaveLength(1);
    expect(await fx.capture()).toContainEqual(
      expect.objectContaining({
        path: "/api/session/ses_root/form/frm_fixture/reply",
        body: { answer: { q0: "blue", quantity: 2.5, confirmed: false } },
      }),
    );
  });

  it("allows five reconnects after the initial stream drop", async () => {
    const fx = await runFixture("broken-reconcile");
    await fx.execution;
    await fx.done;
    expect(fx.events.at(-1)).toMatchObject({
      type: "run.failed",
      data: { message: expect.stringMatching(/6 consecutive times.*503.*RetryableFixtureError/u) },
    });
    expect((await fx.capture()).filter((row) => row.path === "/api/event")).toHaveLength(6);
    expect(fx.session.usable).toBe(false);
  });

  it("fails immediately on a mid-turn process exit", async () => {
    const fx = await runFixture("process-exit", { reconnectBaseDelayMs: 15_000 });
    await fx.execution;
    expect(fx.events.at(-1)).toMatchObject({
      type: "run.failed",
      data: { message: expect.stringContaining("server exited (23)") },
    });
  });

  it.each(["event-401", "event-html"])(
    "rejects permanent %s without retrying",
    async (scenario) => {
      const fx = await setup(scenario);
      await expect(fx.open()).rejects.toThrow(/HTTP 401|text\/html/u);
      expect((await fx.capture()).filter((row) => row.path === "/api/event")).toHaveLength(1);
    },
  );

  it("reconciles an unreadable terminal envelope", async () => {
    const fx = await runFixture("unreadable");
    await fx.execution;
    expect(fx.events.at(-1)).toMatchObject({
      type: "run.failed",
      data: { message: "Model rate limited" },
    });
  });

  it("refuses an oversized SSE line", async () => {
    const fx = await runFixture("oversized", { maxEventLineBytes: 1024 });
    await fx.execution;
    expect(fx.events.at(-1)).toMatchObject({
      type: "run.failed",
      data: { message: expect.stringContaining("line exceeded") },
    });
  });

  it.each(["steer-accepted", "steer-found"])("accepts and observes %s", async (scenario) => {
    const fx = await runFixture(scenario);
    await fx.wait((event) => event.type === "assistant.delta");
    await fx.session.steer!({ input: input("Additional input") });
    await fx.execution;
    expect(textDeltas(fx.events)).toBe("FIRST STEERED");
    expect(fx.events.at(-1)?.type).toBe("run.completed");
  });

  it("delivers both attempts and their steering inputs when they share a Run ID", async () => {
    const fx = await runFixture("steer-accepted");
    await fx.wait((event) => event.type === "assistant.delta");
    await fx.session.steer!({ input: input("First steer") });
    await fx.execution;
    const startIndex = fx.events.length;
    const second = fx.session.execute({ ...fx.turn("Second attempt"), runId: fx.run.runId });
    await vi.waitFor(() => expect(textDeltas(fx.events.slice(startIndex))).toBe("FIRST"));
    await fx.session.steer!({ input: input("Second steer") });
    await second;
    const prompts = (await fx.capture())
      .filter((row) => row.path?.endsWith("/prompt"))
      .map((row) => row.body as { id: string; text: string });
    expect(prompts.map((prompt) => prompt.text.split("\n").at(-1))).toEqual([
      "Test OpenCode",
      "First steer",
      "Second attempt",
      "Second steer",
    ]);
    const [firstPrompt, firstSteer, secondPrompt, secondSteer] = prompts;
    expect(new Set(prompts.map((prompt) => prompt.id)).size).toBe(4);
    expect(secondPrompt!.id).toMatch(new RegExp(`^msg_os_${fx.run.runId}_`, "u"));
    expect(firstSteer!.id).toBe(`${firstPrompt!.id}_1`);
    expect(secondSteer!.id).toBe(`${secondPrompt!.id}_1`);
    expect(textDeltas(fx.events.slice(startIndex))).toBe("FIRST STEERED");
    expect(fx.events.filter((event) => event.type === "run.completed")).toHaveLength(2);
  });

  it("interrupts a stray execution and ignores a terminal event before the next prompt arrives", async () => {
    const fx = await runFixture("stray-execution");
    await fx.execution;
    await vi.waitFor(async () =>
      expect((await fx.capture()).some((row) => row.kind === "stray")).toBe(true),
    );
    expect(await fx.session.releaseForReuse!()).toBe(false);
    const startIndex = fx.events.length;
    await fx.session.execute(fx.turn("Fresh input"));
    await vi.waitFor(() =>
      expect(fx.events.slice(startIndex).some((event) => terminal.has(event.type))).toBe(true),
    );
    const events = fx.events.slice(startIndex);
    expect(events.filter((event) => terminal.has(event.type)).map((event) => event.type)).toEqual([
      "run.completed",
    ]);
    expect(textDeltas(events)).toBe("Ready");
    expect(events.some((event) => event.type === "request.opened")).toBe(false);
    const rows = await fx.capture();
    const interrupt = rows.findIndex((row) => row.path?.endsWith("/interrupt"));
    expect(interrupt).toBeGreaterThanOrEqual(0);
    expect(interrupt).toBeLessThan(rows.findLastIndex((row) => row.path?.endsWith("/prompt")));
  });

  it("settles an admission refusal without waiting for inbox delivery", async () => {
    const fx = await runFixture("prompt-refused");
    await fx.execution;
    expect(fx.events).toEqual([
      expect.objectContaining({
        type: "run.failed",
        data: expect.objectContaining({ message: expect.stringContaining("HTTP 409") }),
      }),
    ]);
  });

  it("keeps a session with an idle root and a running shell job out of the warm pool", async () => {
    const fx = await runFixture("stray-shell");
    await fx.execution;
    expect(await fx.session.releaseForReuse!()).toBe(false);
  });

  it("confirms steering that was processed after the first absent poll", async () => {
    const fx = await runFixture("steer-delayed");
    await fx.wait((event) => event.type === "assistant.delta");
    await fx.session.steer!({ input: input("Delayed input") });
    await fx.execution;
    const rows = await fx.capture();
    const steer = rows.findLastIndex((row) => row.path?.endsWith("/prompt"));
    const delivered = rows.findIndex((row) => row.kind === "delayed-steer");
    expect(rows.slice(steer + 1, delivered).some((row) => row.path?.endsWith("/inbox"))).toBe(true);
    expect(textDeltas(fx.events)).toBe("FIRST STEERED");
  });

  it("proves absence in a long session without scanning the older history pages", async () => {
    const fx = await runFixture("steer-long-absent");
    await fx.wait((event) => event.type === "assistant.delta");
    await expect(fx.session.steer!({ input: input("Absent input") })).rejects.toThrow(
      "rejected steering",
    );
    const rows = await fx.capture();
    const history = rows.filter((row) => row.path?.endsWith("/message"));
    expect(history.map((row) => row.query?.cursor)).toEqual([undefined, "50", undefined, "50"]);
    await fx.session.interrupt();
    await fx.execution;
  });

  it("publishes the tail of a recovered block before finishing an interrupt", async () => {
    const fx = await runFixture("interrupt-recovered-tail");
    await fx.wait(
      (event) => event.type === "assistant.delta" && event.data.text.includes("SNAPSHOT"),
    );
    await fx.session.interrupt();
    await fx.execution;
    expect(textDeltas(fx.events)).toBe("FIRST SNAPSHOT TAIL");
    expect(fx.events.find((event) => event.type === "assistant.message")).toMatchObject({
      data: { content: [{ type: "text", text: "FIRST SNAPSHOT TAIL" }] },
    });
    expect(fx.events.at(-1)?.type).toBe("run.interrupted");
  });

  it.each([
    ["steer-refused", /rejected steering/u],
    ["steer-unknown", /could not confirm delivery/u],
  ])(
    "distinguishes %s and cancels every unknown inbox item on interrupt",
    async (scenario, message) => {
      const fx = await runFixture(scenario);
      await fx.wait((event) => event.type === "assistant.delta");
      const result = fx.session.steer!({ input: input("Additional input") });
      if (scenario === "steer-unknown") {
        await expect(result).rejects.toMatchObject({
          name: "HarnessSteerDeliveryUnknownError",
          message,
        });
      } else await expect(result).rejects.toThrow(message);
      await fx.session.interrupt();
      await fx.execution;
      expect(fx.events.at(-1)?.type).toBe("run.interrupted");
      const deletes = (await fx.capture()).filter(
        (row) => row.method === "DELETE" && row.path?.includes("/inbox/"),
      );
      expect(deletes).toHaveLength(scenario === "steer-unknown" ? 1 : 0);
    },
  );

  it("cancels an accepted stranded steer before interrupting the engine", async () => {
    const fx = await runFixture("steer-stranded");
    await fx.wait((event) => event.type === "assistant.delta");
    await fx.session.steer!({ input: input("Additional input") });
    await fx.session.interrupt();
    await fx.execution;
    const rows = await fx.capture();
    const cancelled = rows.findIndex(
      (row) => row.method === "DELETE" && row.path?.includes("/inbox/"),
    );
    const interrupted = rows.findIndex((row) => row.path === "/api/session/ses_root/interrupt");
    expect(cancelled).toBeGreaterThan(-1);
    expect(interrupted).toBeGreaterThan(cancelled);
  });

  it("reconciles interruption already settled by OpenCode", async () => {
    const fx = await runFixture("interrupt-false");
    await fx.wait((event) => event.type === "assistant.delta");
    await fx.session.interrupt();
    await fx.execution;
    expect(fx.events.at(-1)?.type).toBe("run.interrupted");
  });

  it.each(["child-wake", "child-lost-wake"])(
    "holds parent completion for %s and answers the child route",
    async (scenario) => {
      const fx = await runFixture(scenario);
      const opened = await fx.wait((event) => event.type === "request.opened");
      if (opened.type !== "request.opened") throw new Error("Missing approval");
      expect(opened.data.request.originatingNodeId).toBeDefined();
      expect(fx.events.some((event) => terminal.has(event.type))).toBe(false);
      await fx.session.resolveRequest(opened.data.request.id, {
        kind: "choice",
        optionId: "reject",
        text: "Do something else.",
      });
      await fx.execution;
      expect(
        fx.events.filter((event) => terminal.has(event.type)).map((event) => event.type),
      ).toEqual(["run.completed"]);
      if (scenario === "child-wake") expect(textDeltas(fx.events)).toBe("Child wake");
      expect(await fx.capture()).toContainEqual(
        expect.objectContaining({
          path: "/api/session/ses_child/permission/per_fixture/reply",
          body: { decision: "reject", message: "Do something else." },
        }),
      );
    },
  );

  it("interrupts children and cancels running jobs after a parent is already idle", async () => {
    const fx = await runFixture("child-wake");
    await fx.wait((event) => event.type === "request.opened");
    await fx.session.interrupt();
    await fx.execution;
    expect(fx.events.at(-1)?.type).toBe("run.interrupted");
    expect((await fx.capture()).map((row) => row.path)).toEqual(
      expect.arrayContaining([
        "/api/session/ses_root/interrupt",
        "/api/session/ses_child/interrupt",
        "/api/experimental/job/ses_child/cancel",
      ]),
    );
  });

  it("reconciles stored credentials and waits for the selected model", async () => {
    const fx = await setup("credentials");
    await fx.signIn("new fixture key");
    expect((await stat(opencodeAuthFile(fx.context.providerState).path)).mode & 0o777).toBe(0o600);
    await fx.open();
    const rows = await fx.capture();
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "/api/credential",
          method: "POST",
          body: {
            integrationID: "opencode",
            value: { type: "key", key: "new fixture key" },
          },
        }),
        expect.objectContaining({ path: "/api/credential/old", method: "DELETE" }),
        expect.objectContaining({ path: "/api/credential/stale", method: "DELETE" }),
        expect.objectContaining({ path: "/api/credential/unmanaged", method: "DELETE" }),
        expect.objectContaining({ path: "/api/credential/new/activate", method: "POST" }),
      ]),
    );
    expect(rows.filter((row) => row.path === "/api/model")).toHaveLength(2);
    expect(rows.find((row) => row.kind === "launch")?.env).toMatchObject({
      isolatedHome: expect.any(String),
      legacyPassword: false,
    });
  });

  it("publishes the compatible model after resetting its context override", async () => {
    const fx = await setup("happy");
    const fetchModels = vi.fn(async () => Response.json({ data: [{ id: "local-chat:1" }] }));
    const driver = new OpencodeHarnessDriver({ executable: process.execPath, fetchModels });
    const inspect = (models: Record<string, { contextWindow: number }>) =>
      driver.inspect({
        sourceId: "openai-compatible",
        config: { baseUrl: "http://127.0.0.1:1/v1", models },
        providerState: fx.context.providerState,
        environment: fx.context.environment,
        signal: fx.context.signal,
        workingDirectory: fx.context.workspacePath,
      });
    expect(await inspect({ "local-chat:1": { contextWindow: 8192 } })).toMatchObject({
      status: "ready",
      models: [{ nativeModelId: "local-chat:1", contextWindow: 8192 }],
    });
    const reset = await inspect({});
    expect(reset).toMatchObject({ workerEligibility: { allowed: false } });
    const signIn = await driver.authenticate({
      config: { baseUrl: "http://127.0.0.1:1/v1" },
      sourceId: "openai-compatible",
      workingDirectory: fx.directory,
      signal: fx.context.signal,
      environment: fx.context.environment,
      providerState: fx.context.providerState,
    });
    if (signIn.status !== "pending") throw new Error("Expected a key challenge");
    await signIn.submit?.("fake-server-key");
    expect(await inspect({})).toMatchObject({ workerEligibility: { allowed: true } });
    expect(reset).toMatchObject({
      status: "ready",
      models: [{ nativeModelId: "local-chat:1", needsContextWindow: true }],
    });
    expect(fetchModels).toHaveBeenCalledTimes(3);
  });

  it("migrates the private key once and remembers a logout across the legacy import", async () => {
    const fx = await setup("happy");
    const state = fx.context.providerState;
    const legacy = join(opencodeDataHome(state), "opencode", "auth.json");
    const original = JSON.stringify({ opencode: { type: "api", key: "legacy fixture key" } });
    await mkdir(dirname(legacy), { recursive: true });
    await writeFile(legacy, original, { mode: 0o600 });
    expect(await readOpencodeAuthKey(state, "opencode")).toBe("legacy fixture key");
    expect(opencodeAuthFile(state).path).not.toBe(legacy);
    await removeOpencodeAuthEntry(state, "opencode");
    expect(await readOpencodeAuthKey(state, "opencode")).toBeUndefined();
    await expect(stat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(legacy, original, { mode: 0o600 });
    await removeOpencodeAuthEntry(state, "opencode");
    await expect(stat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("resumes the native session with a fresh process on MCP rotation", async () => {
    const fx = await runFixture("happy");
    await fx.execution;
    expect(await fx.session.releaseForReuse!()).toBe(true);
    const url = "http://127.0.0.1:9/agent-tools";
    await fx.session.rebind!({ ...fx.context, agentTools: { ...fx.context.agentTools, url } });
    await fx.session.execute(fx.turn("Second run"));
    const rows = await fx.capture();
    expect(rows.filter((row) => row.kind === "launch")).toHaveLength(2);
    expect(rows.some((row) => row.path === "/api/mcp")).toBe(true);
    expect(rows).toContainEqual(
      expect.objectContaining({
        path: "/api/experimental/session/ses_root/instructions/entries/opensteer-run",
        method: "DELETE",
      }),
    );
    const launch = rows.filter((row) => row.kind === "launch").at(-1);
    expect(JSON.parse(String(launch?.env?.runConfiguration)).mcp.servers.opensteer.url).toBe(url);
  });

  it("reads the Workspace's own configuration with Opensteer's MCP server layered over it", async () => {
    const fx = await setup("happy");
    const session = await fx.open();
    const authorization = opencodeAgentToolsAuthorizationFile(fx.context);
    const launch = (await fx.capture()).find((row) => row.kind === "launch");
    expect(launch?.env?.projectConfigDisabled).toBeUndefined();
    expect(JSON.parse(String(launch?.env?.runConfiguration))).toEqual({
      mcp: {
        servers: {
          opensteer: {
            type: "remote",
            url: fx.context.agentTools.url,
            headers: { Authorization: `{file:${authorization}}` },
            oauth: false,
            codemode: false,
            timeout: expect.any(Number),
          },
        },
      },
    });
    expect(await readFile(authorization, "utf8")).toBe("Bearer fixture-tool-token");
    expect((await stat(authorization)).mode & 0o777).toBe(0o600);
    const configFile = await readFile(
      join(opencodeSessionConfigHome(fx.context), "opencode", "opencode.json"),
      "utf8",
    );
    expect(configFile).not.toContain("fixture-tool-token");
    expect(JSON.stringify(launch)).not.toContain("fixture-tool-token");
    await session.stop();
    await expect(stat(authorization)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the Workspace's configuration out of an inspection server", async () => {
    const fx = await setup("happy");
    const driver = new OpencodeHarnessDriver({
      executable: process.execPath,
      arguments: [fixture, "happy"],
    });
    await driver.inspect({
      sourceId: "opencode",
      config: {},
      providerState: fx.context.providerState,
      environment: fx.context.environment,
      signal: fx.context.signal,
      workingDirectory: fx.context.workspacePath,
    });
    const launch = (await fx.capture()).find((row) => row.kind === "launch");
    expect(launch?.env?.projectConfigDisabled).toBe("1");
    expect(launch?.env?.runConfiguration).toBeUndefined();
  });

  it("waits for non-MCP config changes and refreshes descendants before the next prompt", async () => {
    const fx = await runFixture("child-lost-wake");
    const request = await fx.wait((event) => event.type === "request.opened");
    if (request.type !== "request.opened") throw new Error("Expected a child approval");
    await fx.session.resolveRequest(request.data.request.id, {
      kind: "choice",
      optionId: "allow-once",
    });
    await fx.execution;
    expect(await fx.session.releaseForReuse!()).toBe(true);
    const newContext = {
      ...fx.context,
      runInstructionsDirectory: join(fx.directory, "next-instructions"),
      machineAccessNotice: "Second Run's computers",
      commandEnvironment: {
        ...fx.context.commandEnvironment,
        OPENSTEER_BROWSER_CDP_WS: "ws://fixture-second",
      },
    };
    await fx.session.rebind!(newContext);
    const rows = await fx.capture();
    expect(rows.filter((row) => row.kind === "launch")).toHaveLength(1);
    expect(rows.find((row) => row.kind === "launch")?.env).toEqual({
      legacyPassword: false,
      isolatedHome: expect.any(String),
      path: "/bin",
      runConfiguration: expect.any(String),
    });
    expect(rows).toContainEqual(
      expect.objectContaining({
        path: "/api/session/ses_child/environment",
        body: {
          variables: expect.objectContaining({
            OPENSTEER_BROWSER_CDP_WS: "ws://fixture-second",
            OPENSTEER_EXECUTION_SCOPE: "first-scope",
            PATH: "/fixture-shim:/bin",
          }),
        },
      }),
    );
    expect(rows).toContainEqual(
      expect.objectContaining({
        path: "/api/experimental/session/ses_child/instructions/entries/opensteer-run",
        body: { value: "## This Run's computers\nSecond Run's computers" },
      }),
    );
  });

  it("polls the full configuration when the MCP settings stay the same", async () => {
    const fx = await runFixture("config-reload");
    await fx.execution;
    await fx.session.rebind!({
      ...fx.context,
      runInstructionsDirectory: join(fx.directory, "reload-instructions"),
      modelSelection: { ...fx.context.modelSelection, nativeModelId: "union-beta" },
    });
    const rows = await fx.capture();
    expect(rows.filter((row) => row.path === "/api/config")).toHaveLength(2);
    expect(rows.filter((row) => row.kind === "launch")).toHaveLength(1);
    expect(rows.findLastIndex((row) => row.path === "/api/model")).toBeGreaterThan(
      rows.findLastIndex((row) => row.path === "/api/config"),
    );
  });

  it("stops the replacement process when a rebind restart fails during startup", async () => {
    const fx = await runFixture("restart-failure");
    await fx.execution;
    await expect(
      fx.session.rebind!({
        ...fx.context,
        runInstructionsDirectory: join(fx.directory, "restart-instructions"),
      }),
    ).rejects.toThrow("FixtureRestartError");
    await fx.done;
    const launches = (await fx.capture()).filter((row) => row.kind === "launch");
    expect(launches).toHaveLength(2);
    expect(() => process.kill(launches[1]!.pid!, 0)).toThrow(/ESRCH/u);
    expect(fx.session.usable).toBe(false);
  });

  it.each([
    ["happy", "A fixture title"],
    ["generate-fallback", "A fallback title"],
  ])("generates text using %s", async (scenario, text) => {
    const fx = await setup(scenario);
    expect(
      await fx.adapter.generateText!({
        context: { ...fx.context, scratchDirectory: fx.directory },
        modelSelection: fx.context.modelSelection,
        prompt: "Name it",
        signal: AbortSignal.timeout(5_000),
      }),
    ).toEqual({ ok: true, text });
    const captured = await fx.capture();
    expect(captured[0]?.config).toMatchObject({
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    });
    if (scenario === "generate-fallback") {
      expect(captured).toContainEqual(
        expect.objectContaining({ path: "/api/session/ses_root", method: "DELETE" }),
      );
      expect(captured).toContainEqual(
        expect.objectContaining({
          path: "/api/session",
          method: "POST",
          body: expect.objectContaining({
            permissions: [{ action: "*", resource: "*", effect: "deny" }],
          }),
        }),
      );
    }
  });
});
