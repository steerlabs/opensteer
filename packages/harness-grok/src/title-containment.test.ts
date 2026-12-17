import { ModelSelectionSchema, createId, type HarnessInstanceId } from "@opensteer/core";
import { type HarnessEvent, type HarnessSessionContext } from "@opensteer/harness";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GrokHarnessDriver,
  assertGrokSessionExists,
  grokProcessEnvironment,
  inspectGrokUsage,
} from "./grok-driver.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.allSettled(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("Grok containment", () => {
  it.each(["signed-out", "transient", "unknown", "failed", "new-banner"] as const)(
    "skips ACP only for a confirmed signed-out listing (%s)",
    async (scenario) => {
      const root = await temporaryDirectory();
      const executable = join(root, "fake-grok");
      const signedOut = await readFile(
        new URL("./test-fixtures/grok-1.0.70-models-signed-out.txt", import.meta.url),
        "utf8",
      );
      await writeFile(
        executable,
        `#!/usr/bin/env node
const fs = require("node:fs");
const command = process.argv[2];
const calls = fs.existsSync("calls") ? fs.readFileSync("calls", "utf8") : "";
fs.appendFileSync("calls", command + "\\n");
const scenario = process.env.SCENARIO;
if (command === "--version") console.log("grok 1.0.70");
else if (command === "models") {
  if (scenario === "signed-out" || (scenario === "transient" && !calls.includes("models")))
    console.log(${JSON.stringify(signedOut)});
  else if (scenario === "failed" && !calls.includes("agent")) process.exit(1);
  else if (scenario === "unknown" && !calls.includes("agent")) console.log("Checking login...");
  else if (scenario === "new-banner") console.log("Signed in as dev@example.test\\nDefault model: grok-4.6\\nAvailable models:\\n  * grok-4.6 (default)");
  else console.log("You are logged in.\\nDefault model: grok-4.6\\nAvailable models:\\n  * grok-4.6 (default)");
} else require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const {id}=JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({jsonrpc:"2.0",id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}}));
});
`,
        { mode: 0o700 },
      );
      const context = sessionContext(root, root, {
        GROK_HOME: root,
        PATH: process.env.PATH ?? "",
        SCENARIO: scenario,
      });
      const result = await new GrokHarnessDriver({ executable }).inspect({
        ...context,
        config: {},
        sourceId: "xai",
        workingDirectory: root,
      });
      const calls = (await readFile(join(root, "calls"), "utf8")).trim().split("\n");
      if (scenario === "signed-out") {
        expect(result).toMatchObject({
          status: "authentication-required",
          connections: [{ authKind: "subscription", status: "authentication-required" }],
          setupMethods: [{ methodId: "grok-device-code" }],
        });
        expect(calls).toEqual(["--version", "models", "models"]);
      } else {
        expect(result.status).toBe("ready");
        expect(calls).toEqual(
          scenario === "transient"
            ? ["--version", "models", "models", "agent"]
            : ["--version", "models", "agent", "models"],
        );
      }
    },
  );
  it("allows a key but not a subscription for the same Grok ACP account", async () => {
    const root = await temporaryDirectory();
    const executable = join(root, "fake-grok");
    await writeFile(
      executable,
      `#!/usr/bin/env node
if(process.argv.includes("--version")) console.log("grok 1.0.70");
else if (process.argv.includes("models")) console.log("You are logged in.\\nDefault model: grok-4.6\\nAvailable models:\\n  * grok-4.6 (default)");
else require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const {id}=JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({jsonrpc:"2.0",id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}}));
});
`,
      { mode: 0o700 },
    );
    const context = sessionContext(root, root, { PATH: process.env.PATH ?? "" });
    const inspection = {
      ...context,
      config: {},
      sourceId: "xai",
      workingDirectory: root,
      providerState: {
        ...context.providerState,
        kind: "isolated" as const,
        providerHomeDirectory: join(root, "profile"),
      },
    };
    const driver = new GrokHarnessDriver({ executable });
    await expect(driver.inspect(inspection)).resolves.toMatchObject({
      status: "ready",
      workerEligibility: { allowed: false, reason: expect.any(String) },
    });
    const start = await driver.authenticate(inspection, { methodId: "xai-api-key" });
    if (start.status !== "pending") throw new Error("Expected a key challenge");
    await start.submit?.("fake-grok-key");
    await expect(driver.inspect(inspection)).resolves.toMatchObject({
      status: "ready",
      workerEligibility: { allowed: true },
    });
  });
  it("names a Thread in a tool-free ephemeral process", async () => {
    const root = await temporaryDirectory();
    const home = join(root, "grok-home");
    const workspace = join(root, "workspace");
    const capture = join(root, "capture.json");
    const executable = join(root, "fake-grok");
    await mkdir(home);
    await mkdir(workspace);
    await writeFile(join(home, "auth.json"), '{"credential":"not-captured"}', { mode: 0o600 });
    await writeFile(
      executable,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const agent = process.argv[process.argv.indexOf("--agent") + 1];
const prompt = process.argv[process.argv.indexOf("--prompt-file") + 1];
fs.writeFileSync(process.env.GROK_TEST_CAPTURE, JSON.stringify({
  args: process.argv.slice(2),
  authExists: fs.existsSync(path.join(process.env.GROK_HOME, "auth.json")),
  cwd: process.cwd(),
  home: process.env.GROK_HOME,
  profile: fs.readFileSync(agent, "utf8"),
  prompt: fs.readFileSync(prompt, "utf8")
}));
process.stdout.write("Contained title\\n");
`,
      { mode: 0o700 },
    );
    await chmod(executable, 0o700);
    const context = sessionContext(root, workspace, {
      GROK_HOME: home,
      GROK_TEST_CAPTURE: capture,
      PATH: process.env.PATH ?? "",
    });

    const adapter = await new GrokHarnessDriver({ executable }).create({
      config: {},
      instanceId: context.harnessInstanceId,
      sourceId: "xai",
    });
    try {
      await expect(
        adapter.generateText!({
          context: { ...context, scratchDirectory: context.threadStateDirectory },
          modelSelection: context.modelSelection,
          prompt: "Implement the parser",
          signal: context.signal,
        }),
      ).resolves.toEqual({ ok: true, text: "Contained title\n" });
    } finally {
      await adapter.close();
    }

    const observed = JSON.parse(await readFile(capture, "utf8")) as {
      readonly args: readonly string[];
      readonly authExists: boolean;
      readonly cwd: string;
      readonly home: string;
      readonly profile: string;
      readonly prompt: string;
    };
    expect(observed.args).toEqual(
      expect.arrayContaining([
        "--no-subagents",
        "--disable-web-search",
        "--permission-mode",
        "dontAsk",
      ]),
    );
    expect(observed.args[observed.args.indexOf("--model") + 1]).toBe(
      context.modelSelection.modelId,
    );
    expect(observed.authExists).toBe(true);
    expect(observed.cwd).not.toBe(workspace);
    expect(observed.profile).toContain("tools: []");
    expect(observed.profile).toContain("  - Agent");
    expect(observed.prompt).toBe("Implement the parser");
    expect(await stat(observed.cwd).catch(() => undefined)).toBeUndefined();
    expect(await stat(observed.home).catch(() => undefined)).toBeUndefined();
  });

  it("refuses a non-personal anyone-chat task before Grok starts", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const context = {
      ...sessionContext(root, workspace, { PATH: process.env.PATH ?? "" }),
      personalContext: false,
      personLineage: false,
    };
    const adapter = await new GrokHarnessDriver({ executable: join(root, "no-grok") }).create({
      config: {},
      instanceId: context.harnessInstanceId,
      sourceId: "xai",
    });
    try {
      await expect(adapter.startSession(context)).rejects.toMatchObject({
        code: "forbidden",
        message: "This engine is not available for this task.",
        ownerMessage:
          "Grok starts with your own Grok settings, so it cannot run in chats where anyone can write.",
      });
    } finally {
      await adapter.close();
    }
  });

  it("keeps the native session reference on a session that can name its Thread", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    const executable = join(root, "fake-grok");
    await mkdir(workspace);
    await writeFile(
      executable,
      `#!/usr/bin/env node
const { createInterface } = require("node:readline");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "grok-native-session", configOptions: [] } });
  } else {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
`,
      { mode: 0o700 },
    );
    const context = sessionContext(root, workspace, {
      GROK_HOME: join(root, "grok-home"),
      PATH: process.env.PATH ?? "",
    });
    const adapter = await new GrokHarnessDriver({ executable }).create({
      config: {},
      instanceId: context.harnessInstanceId,
      sourceId: "xai",
    });
    try {
      const session = await adapter.startSession(context);
      try {
        expect(session.providerSessionReference).toBe("grok-native-session");
        expect(adapter.generateText).toBeTypeOf("function");
      } finally {
        await session.stop();
      }
    } finally {
      await adapter.close();
    }
  });

  it("replays child lifecycle and scoped detail through the production ACP driver", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    const executable = join(root, "fake-grok");
    await mkdir(workspace);
    await writeFile(
      executable,
      `#!/usr/bin/env node
const { createInterface } = require("node:readline");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const child = "11111111-1111-4111-8111-111111111111";
const update = (sessionId, update) => send({ jsonrpc: "2.0", method: "_x.ai/session/update", params: { sessionId, update } });
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  let result = {};
  if (message.method === "initialize") result = { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
  if (message.method === "session/new") result = { sessionId: "root", configOptions: [] };
  if (message.method === "session/prompt") {
    update("foreign", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "UNOWNED" } });
    update("root", { sessionUpdate: "subagent_spawned", subagent_id: "worker", child_session_id: child, subagent_type: "research", description: "Review" });
    update("root", { sessionUpdate: "tool_call", toolCallId: "spawn", title: "spawn_subagent", rawInput: { description: "Review", model: "grok-4.6" } });
    update("root", { sessionUpdate: "tool_call_update", toolCallId: "spawn", status: "completed", rawOutput: "Subagent started in background.\\nsubagent_id: " + child + "\\nget_command_or_subagent_output" });
    update(child, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Child answer" } });
    update(child, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Child reasoning" } });
    update(child, { sessionUpdate: "tool_call", toolCallId: "inspect", title: "Inspect files", rawInput: {} });
    update(child, { sessionUpdate: "tool_call_update", toolCallId: "inspect", status: "completed", rawOutput: "files" });
    update("root", { sessionUpdate: "tool_call", toolCallId: "poll", title: "get_command_or_subagent_output", rawInput: { task_id: child }, rawOutput: { result: { task_id: child, status: "running", output: "Final report" } }, status: "completed" });
    update("root", { sessionUpdate: "subagent_finished", child_session_id: child, status: "completed", output: "Final report" });
    update("root", { sessionUpdate: "subagent_spawned", subagent_id: "cancelled", description: "Cancelled" });
    update("root", { sessionUpdate: "subagent_finished", subagent_id: "cancelled", status: "cancelled" });
    update("root", { sessionUpdate: "subagent_spawned", subagent_id: "killed", description: "Still running" });
    result = { stopReason: "end_turn" };
  }
  send({ jsonrpc: "2.0", id: message.id, result });
});
`,
      { mode: 0o700 },
    );
    const context = sessionContext(root, workspace, {
      GROK_HOME: join(root, "grok-home"),
      PATH: process.env.PATH ?? "",
    });
    const adapter = await new GrokHarnessDriver({ executable }).create({
      config: {},
      instanceId: context.harnessInstanceId,
      sourceId: "xai",
    });
    const session = await adapter.startSession(context);
    const events: HarnessEvent[] = [];
    const observing = (async () => {
      for await (const event of session.events) events.push(event);
    })();
    try {
      await session.execute({
        context: {
          assignment: null,
          threadState: { previousAssignment: null, previousRun: null },
          startedAt: "2026-08-22T00:00:00.000Z",
        },
        environment: context.environment,
        inputs: [],
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal: AbortSignal.timeout(5_000),
        attachments: new Map(),
      });
      await session.stop();
      await observing;
      const nodes = events.filter((event) => event.type === "node.started");
      expect(
        nodes.map((event) => [
          event.data.nativeRef,
          event.data.kind,
          event.data.model,
          event.data.parentNodeId,
        ]),
      ).toEqual([
        ["worker", "subagent", null, null],
        ["cancelled", "subagent", null, null],
        ["killed", "subagent", null, null],
      ]);
      const nodeId = nodes[0]!.data.nodeId;
      expect(
        events
          .filter((event) => event.type === "node.completed")
          .map((event) => [event.data.status, event.data.result]),
      ).toEqual([
        ["completed", "Final report"],
        ["interrupted", null],
        ["interrupted", null],
      ]);
      expect(
        events.filter((event) => event.type === "node.message").map((event) => event.data),
      ).toEqual([{ nodeId, text: "Child answer" }]);
      expect(
        events.filter((event) => event.type === "reasoning.completed").map((event) => event.data),
      ).toEqual([{ nodeId, blockId: "thought", text: "Child reasoning" }]);
      expect(
        events.flatMap((event) =>
          event.type === "tool.started" && event.data.callId === "inspect"
            ? [event.data.nodeId]
            : [],
        ),
      ).toEqual([nodeId]);
      expect(
        events.flatMap((event) =>
          event.type === "tool.completed" && event.data.callId === "inspect"
            ? [event.data.nodeId]
            : [],
        ),
      ).toEqual([nodeId]);
      expect(
        events.some((event) => event.type === "node.progress" && event.data.nodeId === nodeId),
      ).toBe(true);
      expect(JSON.stringify(events)).not.toContain("UNOWNED");
      expect(events.some((event) => event.type === "assistant.message")).toBe(false);
    } finally {
      await session.stop();
      await adapter.close();
      await observing;
    }
  });

  it("strips ambient API keys and disables ambient compatibility discovery", async () => {
    const root = await temporaryDirectory();
    const context = sessionContext(root, join(root, "workspace"), {
      PATH: process.env.PATH ?? "",
      XAI_API_KEY: "ambient-secret",
    });
    const environment = await grokProcessEnvironment(context.environment, context.providerState);
    expect(environment.apiKey).toBeUndefined();
    expect(environment.values.XAI_API_KEY).toBeUndefined();
    expect(environment.values).toMatchObject({
      GROK_CLAUDE_AGENTS_ENABLED: "0",
      GROK_CLAUDE_HOOKS_ENABLED: "0",
      GROK_CLAUDE_MCPS_ENABLED: "0",
      GROK_CLAUDE_RULES_ENABLED: "0",
      GROK_CLAUDE_SKILLS_ENABLED: "0",
      GROK_CODEX_AGENTS_ENABLED: "0",
      GROK_CODEX_HOOKS_ENABLED: "0",
      GROK_CODEX_MCPS_ENABLED: "0",
      GROK_CODEX_RULES_ENABLED: "0",
      GROK_CODEX_SKILLS_ENABLED: "0",
      GROK_CURSOR_AGENTS_ENABLED: "0",
      GROK_CURSOR_HOOKS_ENABLED: "0",
      GROK_CURSOR_MCPS_ENABLED: "0",
      GROK_CURSOR_RULES_ENABLED: "0",
      GROK_CURSOR_SKILLS_ENABLED: "0",
    });
  });

  it("passes only an isolated profile's stored API key", async () => {
    const root = await temporaryDirectory();
    const home = join(root, "isolated-grok-home");
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const base = sessionContext(root, workspace, {
      PATH: process.env.PATH ?? "",
      XAI_API_KEY: "ambient-secret",
    });
    const context = {
      ...base,
      providerState: {
        ...base.providerState,
        kind: "isolated" as const,
        providerHomeDirectory: home,
      },
    };
    const driver = new GrokHarnessDriver({ executable: "must-not-run" });
    const authentication = await driver.authenticate(
      {
        config: {},
        environment: context.environment,
        providerState: context.providerState,
        signal: context.signal,
        sourceId: "xai",
        workingDirectory: workspace,
      },
      { methodId: "xai-api-key" },
    );
    if (authentication.status !== "pending" || !authentication.submit) {
      throw new Error("xAI API key setup did not request a secret");
    }
    await authentication.submit("account-owned-key");
    await expect(authentication.result).resolves.toEqual({ status: "ready" });
    await expect(
      grokProcessEnvironment(context.environment, context.providerState),
    ).resolves.toEqual(expect.objectContaining({ apiKey: "account-owned-key" }));
    const environment = await grokProcessEnvironment(context.environment, context.providerState);
    expect(environment.values.XAI_API_KEY).toBe("account-owned-key");
  });

  it("refuses missing or mismatched native session state", async () => {
    const root = await temporaryDirectory();
    const home = join(root, "grok-home");
    const workspace = join(root, "workspace");
    await mkdir(home);
    await mkdir(workspace);
    const context = sessionContext(root, workspace, { GROK_HOME: home });
    await expect(assertGrokSessionExists("native-session", context)).rejects.toMatchObject({
      code: "not_found",
    });
    const summaryDirectory = join(
      home,
      "sessions",
      encodeURIComponent(workspace),
      "native-session",
    );
    await mkdir(summaryDirectory, { recursive: true });
    await writeFile(
      join(summaryDirectory, "summary.json"),
      JSON.stringify({ info: { cwd: join(root, "other"), id: "native-session" } }),
    );
    await expect(assertGrokSessionExists("native-session", context)).rejects.toMatchObject({
      code: "not_found",
    });
    await writeFile(
      join(summaryDirectory, "summary.json"),
      JSON.stringify({ info: { cwd: workspace, id: "native-session" } }),
    );
    await expect(assertGrokSessionExists("native-session", context)).resolves.toBeUndefined();
  });

  it("reports a zero-use subscription period", async () => {
    const root = await temporaryDirectory();
    await writeFile(
      join(root, "auth.json"),
      JSON.stringify({ "https://accounts.x.ai/sign-in": { key: "subscription-token" } }),
      { mode: 0o600 },
    );
    let requestHeaders: Headers | undefined;
    const fetcher: typeof fetch = async (_input, init) => {
      requestHeaders = new Headers(init?.headers);
      return new Response(
        JSON.stringify({
          config: {
            creditUsagePercent: 0,
            currentPeriod: { end: "2026-11-08T00:00:00Z", type: "weekly" },
          },
        }),
        { status: 200 },
      );
    };
    await expect(
      inspectGrokUsage(fetcher, root, new AbortController().signal),
    ).resolves.toMatchObject({
      limitReached: false,
      windows: [{ label: "Weekly", resetsAt: "2026-11-08T00:00:00Z", usedPercent: 0 }],
    });
    expect(requestHeaders?.get("X-XAI-Token-Auth")).toBe("xai-grok-cli");
    expect(requestHeaders?.get("x-grok-client-mode")).toBe("cli");
  });
});

function sessionContext(
  root: string,
  workspacePath: string,
  environment: Readonly<Record<string, string>>,
): HarnessSessionContext {
  const instanceId = createId("harnessInstance") as HarnessInstanceId;
  return {
    accessMode: "approval-required",
    agentTools: {
      tools: ["opensteer_task_read", "plugin_call", "computer_use"],
      toolsRevision: "test-tools-v1",
      instructions: "Host Opensteer instructions",
      skills: ["opensteer:tasks"],
      token: "agent",
      url: "https://host/mcp",
    },
    commandEnvironment: {},
    environment,
    environmentId: createId("environment"),
    harnessInstanceId: instanceId,
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: undefined,
    // The person's own task: the only kind this engine runs.
    personalContext: true,
    personLineage: true,
    machineAccessNotice: "No other computers are reachable.",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "grok-4.6",
      options: { effort: "high" },
      providerId: "xai",
    }),
    platformGuide: "Opensteer guide.",
    providerState: {
      continuationKey: "grok-test",
      kind: "ambient",
      privateStateRoot: root,
      providerHomeDirectory: undefined,
      store: { directory: join(root, "store"), id: "grok-test" },
    },
    signal: new AbortController().signal,
    skills: undefined,
    threadId: createId("thread"),
    threadStateDirectory: join(root, "thread-state"),
    workspacePath,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [workspacePath],
  };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-grok-"));
  temporaryDirectories.push(directory);
  return directory;
}
