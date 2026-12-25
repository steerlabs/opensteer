import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createId,
  ModelSelectionSchema,
  requestOptionDeclines,
  type ThreadAccessMode,
} from "@opensteer/core";
import { type HarnessEvent, type HarnessSessionContext } from "@opensteer/harness";
import { afterEach, expect, it, vi } from "vitest";
import { CodexHarnessDriver, packagedCodexExecutable } from "./index.js";
import { CodexStdioClient } from "./process.js";

/**
 * The shipped Codex, started by the driver in a temporary `CODEX_HOME` and
 * project that stand in for the person's own, against a local stand-in for the
 * Responses API: nothing reads or writes the computer's own Codex
 * configuration, and nothing leaves it.
 */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** Answers the first request with one shell command, then "done". */
async function startStubApi(command: string) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      // Opensteer's own MCP server, with no tools: Codex must connect to it.
      if (request.url?.startsWith("/mcp")) {
        const message = JSON.parse(body || "{}") as { id?: unknown; method?: string };
        if (message.id === undefined) {
          response.writeHead(202);
          response.end();
          return;
        }
        const result =
          message.method === "initialize"
            ? {
                capabilities: { tools: {} },
                protocolVersion: "2025-06-18",
                serverInfo: { name: "opensteer", version: "1.0.0" },
              }
            : message.method === "tools/list"
              ? { tools: [] }
              : message.method === "resources/list"
                ? { resources: [] }
                : message.method === "resources/templates/list"
                  ? { resourceTemplates: [] }
                  : {};
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: message.id, jsonrpc: "2.0", result }));
        return;
      }
      if (!request.url?.includes("/responses")) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      requests.push(body);
      const parsed = JSON.parse(body) as {
        input?: unknown[];
        tools?: { name?: string; type?: string }[];
      };
      const answered =
        !command || JSON.stringify(parsed.input ?? []).includes("function_call_output");
      const names = new Set((parsed.tools ?? []).map((tool) => tool.name));
      const call = names.has("shell_command")
        ? { arguments: { command }, name: "shell_command" }
        : names.has("exec_command")
          ? { arguments: { cmd: command }, name: "exec_command" }
          : { arguments: { command: ["bash", "-lc", command] }, name: "shell" };
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (data: Record<string, unknown>) =>
        response.write(`event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`);
      send({ response: { id: "resp_1" }, type: "response.created" });
      send({
        item: answered
          ? {
              content: [{ text: "done", type: "output_text" }],
              id: "msg_1",
              role: "assistant",
              type: "message",
            }
          : {
              arguments: JSON.stringify(call.arguments),
              call_id: "call_1",
              id: "fc_1",
              name: call.name,
              type: "function_call",
            },
        output_index: 0,
        type: "response.output_item.done",
      });
      send({
        response: {
          id: "resp_1",
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
        type: "response.completed",
      });
      response.end();
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  cleanups.push(() => new Promise((resolveClose) => server.close(() => resolveClose())));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No stub address");
  return {
    mcpUrl: `http://127.0.0.1:${address.port}/mcp`,
    requests,
    url: `http://127.0.0.1:${address.port}/v1`,
  };
}

/**
 * What the person's own Codex records when they trust each hook it lists for
 * `project`: the hook's current hash, under its key.
 */
async function trustHooks(project: string, environment: Readonly<Record<string, string>>) {
  const client = await CodexStdioClient.start({
    cwd: project,
    environment,
    launch: {
      arguments: [],
      executable: process.env.OPENSTEER_CODEX_EXECUTABLE || packagedCodexExecutable(),
    },
    onFailure: () => {},
    onMethodMessage: () => {},
    signal: AbortSignal.timeout(60_000),
  });
  try {
    await client.request("initialize", {
      capabilities: { experimentalApi: true },
      clientInfo: { name: "codex", version: "0.0.0" },
    });
    await client.notify("initialized", {});
    const listed = (await client.request("hooks/list", { cwds: [project] })) as {
      data: { hooks: { currentHash: string; key: string }[] }[];
    };
    return listed.data
      .flatMap((entry) => entry.hooks)
      .map(
        (hook) =>
          `\n[hooks.state.${JSON.stringify(hook.key)}]\ntrusted_hash = "${hook.currentHash}"\n`,
      )
      .join("");
  } finally {
    await client.close(0);
  }
}

/**
 * One of each kind of the person's own Codex configuration Codex loads: a
 * command rule allowing `touch`, a `notify` command, a hook they trusted, developer
 * instructions, a personality, a custom agent, an `AGENTS.md` of theirs; and
 * a trusted project with its own `AGENTS.md`, `.codex/config.toml` and rule.
 */
async function codexRun(input: {
  readonly accessMode: ThreadAccessMode;
  readonly isolated?: true;
  /** MCP servers of the person's own, each of which leaves its name in the state when started. */
  readonly mcpServers?: readonly string[];
  readonly mcpServersOff?: readonly string[];
  readonly rules?: false;
  /** Opensteer's own MCP server does not answer. */
  readonly opensteerDown?: true;
  /** What the Host planned for the Run; the stand-in for its MCP server serves no tool. */
  readonly plannedTools?: string[];
  /** A local MCP server of the person's that takes a while to start. */
  readonly ownServer?: true;
  readonly readsSkill?: true;
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-codex-own-")));
  cleanups.push(() => rm(root, { force: true, maxRetries: 20, recursive: true, retryDelay: 100 }));
  const home = join(root, "home");
  const codexHome = join(home, ".codex");
  const project = join(root, "agent-home");
  const notifyRan = join(root, "notify-ran");
  const hookRan = join(root, "hook-ran");
  const ownServerStarts = join(root, "own-server-starts");
  const ownServer = join(root, "own-server.mjs");
  await mkdir(join(codexHome, "rules"), { recursive: true });
  await mkdir(join(project, ".codex", "rules"), { recursive: true });
  const skill = join(root, "opensteer-skills", "plugins");
  await mkdir(skill, { recursive: true });
  await writeFile(
    join(skill, "SKILL.md"),
    "---\nname: plugins\ndescription: A skill Opensteer selected.\n---\nSKILL-BODY-MARKER\n",
  );
  const api = await startStubApi(
    input.readsSkill ? `cat '${join(skill, "SKILL.md")}'` : "touch ran.txt",
  );
  await writeFile(
    join(codexHome, "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "sk-local-stub", auth_mode: "apikey" }),
  );
  const ownConfig = [
    'model_provider = "stub"',
    `notify = ["touch", "${notifyRan}"]`,
    'developer_instructions = "PERSON-DEVELOPER-MARKER"',
    'personality = "friendly"',
    "",
    "[model_providers.stub]",
    'name = "stub"',
    `base_url = "${api.url}"`,
    'wire_api = "responses"',
    'env_key = "STUB_API_KEY"',
    "",
    "[agents.person-agent]",
    'description = "PERSON-AGENT-MARKER"',
    "",
    `[projects."${project}"]`,
    'trust_level = "trusted"',
    "",
    ...(input.ownServer
      ? [
          "[mcp_servers.mine]",
          `command = ${JSON.stringify(process.execPath)}`,
          `args = [${JSON.stringify(ownServer)}]`,
          "",
        ]
      : []),
    ...(input.mcpServers ?? []).flatMap((name) => [
      `[mcp_servers.${JSON.stringify(name)}]`,
      `command = ${JSON.stringify(process.execPath)}`,
      `args = ${JSON.stringify([
        "-e",
        `require("fs").writeFileSync(${JSON.stringify(join(root, "state", `started-${name}`))}, "")`,
      ])}`,
      "",
    ]),
  ].join("\n");
  await writeFile(ownServerStarts, "");
  await writeFile(
    ownServer,
    `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(ownServerStarts)}, "start\\n");
const answer = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize")
    setTimeout(() => answer(id, {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "mine", version: "1" },
    }), 1500);
  else if (id !== undefined) answer(id, method === "tools/list" ? { tools: [] } : {});
});
`,
  );
  await writeFile(join(codexHome, "config.toml"), ownConfig);
  await writeFile(
    join(codexHome, "hooks.json"),
    JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ command: `touch "${hookRan}"`, type: "command" }] }],
        UserPromptSubmit: [{ hooks: [{ command: `touch "${hookRan}"`, type: "command" }] }],
      },
    }),
  );
  await writeFile(join(codexHome, "AGENTS.md"), "PERSON-GLOBAL-AGENTS-MARKER");
  if (input.rules !== false)
    await writeFile(
      join(codexHome, "rules", "person.rules"),
      'prefix_rule(pattern=["touch"], decision="allow")\n',
    );
  await writeFile(join(project, "AGENTS.md"), "PROJECT-AGENTS-MARKER");
  await writeFile(
    join(project, ".codex", "config.toml"),
    'developer_instructions = "PROJECT-DEVELOPER-MARKER"\n',
  );
  if (input.rules !== false)
    await writeFile(
      join(project, ".codex", "rules", "project.rules"),
      'prefix_rule(pattern=["touch"], decision="allow")\n',
    );
  const state = join(root, "state");
  const threadStateDirectory = join(state, "threads", "thread");
  await mkdir(threadStateDirectory, { recursive: true });
  const environment = {
    CODEX_HOME: codexHome,
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    STUB_API_KEY: "local-stub",
    TMPDIR: state,
  };
  const personConfig = ownConfig + (await trustHooks(project, environment));
  await writeFile(join(codexHome, "config.toml"), personConfig);
  const driver = new CodexHarnessDriver({
    launch: {
      arguments: [],
      executable: process.env.OPENSTEER_CODEX_EXECUTABLE || packagedCodexExecutable(),
    },
  });
  const instanceId = createId("harnessInstance");
  const adapter = await driver.create(
    input.isolated
      ? { config: { baseUrl: api.url }, instanceId, sourceId: "openai-compatible" }
      : { config: {}, instanceId, sourceId: "openai" },
  );
  cleanups.push(() => adapter.close());
  const isolatedHome = join(state, "isolated-codex");
  if (input.isolated) {
    await mkdir(isolatedHome, { recursive: true });
    await writeFile(join(isolatedHome, ".opensteer-source-api-key"), "local-stub", {
      mode: 0o600,
    });
  }
  const context: HarnessSessionContext = {
    accessMode: input.accessMode,
    agentTools: {
      instructions: "",
      skills: [],
      token: "local-stub",
      tools: input.plannedTools ?? [],
      toolsRevision: "own-configuration",
      // Port 9 (discard) has no listener, so a connection to it is refused.
      url: input.opensteerDown ? "http://127.0.0.1:9/mcp" : api.mcpUrl,
    },
    commandEnvironment: {},
    environment,
    environmentId: createId("environment"),
    harnessInstanceId: instanceId,
    history: [],
    historyWindow: { byteCount: 2, hasEarlier: false, itemCount: 0 },
    instructions: undefined,
    machineAccessNotice: "No other computers are reachable.",
    ...(input.mcpServersOff ? { mcpServersOff: input.mcpServersOff } : {}),
    modelSelection: ModelSelectionSchema.parse({
      modelId: "gpt-5.4",
      options: {},
      providerId: "openai",
    }),
    personalContext: false,
    personLineage: false,
    platformGuide: "",
    providerState: input.isolated
      ? {
          continuationKey: join(root, "isolated"),
          kind: "isolated",
          privateStateRoot: state,
          providerHomeDirectory: isolatedHome,
          store: { directory: isolatedHome, id: "own-configuration-isolated" },
        }
      : {
          continuationKey: root,
          kind: "ambient",
          privateStateRoot: state,
          providerHomeDirectory: undefined,
          store: { directory: codexHome, id: "own-configuration" },
        },
    signal: AbortSignal.timeout(180_000),
    skills: {
      skills: [
        { fullName: "opensteer:plugins", localName: "plugins", path: skill, plugin: "opensteer" },
      ],
    },
    threadId: createId("thread"),
    threadStateDirectory,
    workspacePath: project,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [project],
  };
  const events: HarnessEvent[] = [];
  let startFailure: unknown;
  const session = await adapter.startSession(context).catch((error: unknown) => {
    startFailure = error;
    return undefined;
  });
  if (session) {
    const observing = (async () => {
      for await (const event of session.events) {
        events.push(event);
        if (event.type === "request.opened") {
          // Decline using the same helper the product uses: Codex 0.178.0
          // offers "allow-once" and "cancel" on command approvals, not "reject".
          const presentation = event.data.request.presentation;
          const options = presentation.kind === "choice" ? presentation.options : [];
          const decline = options.find(requestOptionDeclines);
          if (!decline) throw new Error("Codex offered no way to decline");
          await session.resolveRequest(event.data.request.id, {
            kind: "choice",
            optionId: decline.id,
          });
        }
      }
    })();
    try {
      await session.execute({
        context: {
          assignment: null,
          startedAt: "2026-11-23T00:00:00.000Z",
          threadState: { previousAssignment: null, previousRun: null },
        },
        environment,
        inputs: [
          {
            author: { displayName: "Person", kind: "human", principalId: "person" },
            content: [{ text: "Do the work.", type: "text" }],
            createdAt: new Date().toISOString(),
            kind: "input",
            messageId: createId("message"),
          },
        ],
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal: AbortSignal.timeout(180_000),
      });
    } finally {
      await session.stop();
      await observing;
    }
  }
  return {
    codexHome,
    commandRan: await exists(join(project, "ran.txt")),
    configUnchanged: (await readFile(join(codexHome, "config.toml"), "utf8")) === personConfig,
    events,
    hookRan,
    notifyRan,
    ownServerStarts: (await readFile(ownServerStarts, "utf8")).split("\n").length - 1,
    requests: api.requests,
    skill,
    startFailure,
    state: await readdir(state),
  };
}

it("runs an ambient Codex Run with everything of the person's own Codex", async () => {
  const run = await codexRun({ accessMode: "approval-required" });
  expect(run.startFailure).toBeUndefined();
  expect(run.events.find((event) => event.type === "run.failed")).toBeUndefined();
  // Supervised is Codex's own approval policy, and the person's rule allowing `touch` counts.
  expect(run.events.filter((event) => event.type === "request.opened")).toHaveLength(0);
  expect(run.commandRan).toBe(true);
  // Their notify command and the hook they trusted run as they do in their own Codex.
  await vi.waitFor(async () => expect(await exists(run.notifyRan)).toBe(true), {
    timeout: 10_000,
  });
  expect(await exists(run.hookRan)).toBe(true);
  // Their global and project AGENTS.md, and the project's developer instructions, reach the model.
  const sent = run.requests.join("\n");
  for (const marker of [
    "PERSON-GLOBAL-AGENTS-MARKER",
    "PROJECT-AGENTS-MARKER",
    "PROJECT-DEVELOPER-MARKER",
  ])
    expect(sent).toContain(marker);
  // Codex ran in their own home; Opensteer built no home of its own and changed nothing of theirs.
  expect(run.configUnchanged).toBe(true);
  expect(
    run.state.filter((entry) => entry.startsWith("codex-") && entry.endsWith("-home")),
  ).toEqual([]);
}, 240_000);

it("refuses the conversation when Opensteer's required server is down, before anything reaches the model", async () => {
  const run = await codexRun({ accessMode: "full-access", opensteerDown: true });
  expect(run.startFailure).toMatchObject({
    message: expect.stringContaining("required MCP servers failed to initialize: opensteer"),
  });
  expect(run.requests).toEqual([]);
}, 240_000);

it("refuses the conversation when the Host serves other tools than it planned", async () => {
  const run = await codexRun({ accessMode: "full-access", plannedTools: ["opensteer_task_read"] });
  expect(run.startFailure).toMatchObject({
    details: { missingTools: ["opensteer_task_read"], extraTools: [] },
  });
  expect(run.requests).toEqual([]);
}, 240_000);

it("starts the person's own local server once for a conversation", async () => {
  const run = await codexRun({ accessMode: "full-access", ownServer: true });
  expect(run.startFailure).toBeUndefined();
  expect(run.requests.length).toBeGreaterThan(0);
  expect(run.ownServerStarts).toBe(1);
}, 240_000);
it("tells Codex of Opensteer's skills by name and file, and Codex reads one", async () => {
  const run = await codexRun({ accessMode: "full-access", readsSkill: true });
  expect(run.events.find((event) => event.type === "run.failed")).toBeUndefined();
  expect(run.requests[0]).toContain("opensteer:plugins");
  expect(run.requests[0]).toContain(join(run.skill, "SKILL.md"));
  expect(run.requests[0]).not.toContain("SKILL-BODY-MARKER");
  expect(run.requests.at(-1)).toContain("SKILL-BODY-MARKER");
}, 180_000);

it("holds Supervised through Codex's own approvals when no rule of the person's allows the command", async () => {
  const run = await codexRun({ accessMode: "approval-required", rules: false });
  expect(run.startFailure).toBeUndefined();
  expect(run.events.find((event) => event.type === "run.failed")).toBeUndefined();
  // Declining with what Codex 0.178.0 offers ("cancel") stops the command and interrupts cleanly.
  expect(run.events.filter((event) => event.type === "request.opened")).toHaveLength(1);
  expect(run.commandRan).toBe(false);
  expect(run.events.some((event) => event.type === "run.interrupted")).toBe(true);
}, 240_000);

it("runs Codex background text in the person's own home without their notify, instructions or tools", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-codex-bg-")));
  cleanups.push(() => rm(root, { force: true, maxRetries: 20, recursive: true, retryDelay: 100 }));
  const home = join(root, "home");
  const codexHome = join(home, ".codex");
  const state = join(root, "state");
  const notifyRan = join(root, "notify-ran");
  await mkdir(codexHome, { recursive: true });
  await mkdir(state, { recursive: true });
  const api = await startStubApi("");
  await writeFile(
    join(codexHome, "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "sk-local-stub", auth_mode: "apikey" }),
  );
  await writeFile(
    join(codexHome, "config.toml"),
    [
      'model_provider = "stub"',
      `notify = ["touch", "${notifyRan}"]`,
      'developer_instructions = "PERSON-DEVELOPER-MARKER"',
      "",
      "[model_providers.stub]",
      'name = "stub"',
      `base_url = "${api.url}"`,
      'wire_api = "responses"',
      'env_key = "STUB_API_KEY"',
      "",
      "[agents.person-agent]",
      'description = "PERSON-AGENT-MARKER"',
      "",
    ].join("\n"),
  );
  await writeFile(join(codexHome, "AGENTS.md"), "PERSON-GLOBAL-AGENTS-MARKER");
  const driver = new CodexHarnessDriver({
    launch: {
      arguments: [],
      executable: process.env.OPENSTEER_CODEX_EXECUTABLE || packagedCodexExecutable(),
    },
  });
  const instanceId = createId("harnessInstance");
  const adapter = await driver.create({ config: {}, instanceId, sourceId: "openai" });
  cleanups.push(() => adapter.close());
  const result = await adapter.generateText!({
    context: {
      environment: {
        CODEX_HOME: codexHome,
        HOME: home,
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        STUB_API_KEY: "local-stub",
        TMPDIR: state,
      },
      providerState: {
        continuationKey: root,
        kind: "ambient",
        privateStateRoot: state,
        providerHomeDirectory: undefined,
        store: { directory: codexHome, id: "own-configuration" },
      },
      scratchDirectory: state,
      wrapProcessLaunch: (launch) => launch,
    },
    modelSelection: ModelSelectionSchema.parse({
      modelId: "gpt-5.4",
      options: {},
      providerId: "openai",
    }),
    prompt: "Name this task.",
    signal: AbortSignal.timeout(120_000),
  });
  expect(result).toEqual({ ok: true, text: "done" });
  expect(await exists(notifyRan)).toBe(false);
  const sent = api.requests.join("\n");
  for (const marker of ["PERSON-DEVELOPER-MARKER", "PERSON-AGENT-MARKER"])
    expect(sent).not.toContain(marker);
  // Codex offers a client no way to leave out the home's own AGENTS.md: it is
  // read, as text, by a thread that has no tool to act on it.
  expect(sent).toContain("PERSON-GLOBAL-AGENTS-MARKER");
  expect(JSON.parse(api.requests[0]!)).toMatchObject({ tools: [] });
}, 180_000);

it("starts without the MCP servers the person turned off in Opensteer, and says nothing of the rest", async () => {
  const run = await codexRun({
    accessMode: "full-access",
    mcpServers: ["kept", "left-out", "company.docs"],
    mcpServersOff: ["left-out", "company.docs", "gone-from-the-configuration"],
  });
  expect(run.startFailure).toBeUndefined();
  expect(run.events.find((event) => event.type === "run.failed")).toBeUndefined();
  // Codex can't leave out a name with a dot in one conversation; asked to, it would not start it.
  expect(run.state.filter((name) => name.startsWith("started-")).sort()).toEqual([
    "started-company.docs",
    "started-kept",
  ]);
  // Each of them ends at once, so to Codex they all failed.
  expect(JSON.stringify(run.events)).not.toContain("failed to start");
  expect(run.configUnchanged).toBe(true);
}, 180_000);

it("keeps an isolated Codex profile's account home apart from the person's configuration", async () => {
  const run = await codexRun({ accessMode: "approval-required", isolated: true });
  expect(run.startFailure).toBeUndefined();
  expect(run.events.find((event) => event.type === "run.failed")).toBeUndefined();
  expect(run.events.filter((event) => event.type === "request.opened")).toHaveLength(1);
  expect(run.commandRan).toBe(false);
  expect(await exists(run.notifyRan)).toBe(false);
  expect(await exists(run.hookRan)).toBe(false);
  const sent = run.requests.join("\n");
  for (const marker of [
    "PERSON-DEVELOPER-MARKER",
    "PERSON-AGENT-MARKER",
    "PERSON-GLOBAL-AGENTS-MARKER",
    // The person's trust entry is in their own home, so the project's config is not loaded.
    "PROJECT-DEVELOPER-MARKER",
  ])
    expect(sent).not.toContain(marker);
  // The working folder's own AGENTS.md is Codex's to read on any profile.
  expect(sent).toContain("PROJECT-AGENTS-MARKER");
}, 180_000);

// Each turn starts a new copy of the shipped app-server. Only the two
// rollout directories connect it to another home. In particular the local
// database is already populated before a worker creates a new conversation.
it.skipIf(process.platform === "win32")(
  "continues worker and computer conversations across private databases",
  async ({ signal }) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "codex-moves-")));
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 10 }));
    const api = await startStubApi("");
    const local = join(root, "computer");
    for (const name of ["sessions", "archived_sessions"])
      await mkdir(join(local, name), { recursive: true });
    async function turn(machine: string, prompt: string, prior?: string) {
      const home = join(root, machine);
      if (home !== local) {
        await mkdir(home);
        for (const name of ["sessions", "archived_sessions"])
          await symlink(join(local, name), join(home, name));
      }
      const done = Promise.withResolvers<unknown>();
      const client = await CodexStdioClient.start({
        cwd: root,
        environment: {
          HOME: root,
          CODEX_HOME: home,
          CODEX_SQLITE_HOME: join(home, "sqlite"),
          PATH: process.env.PATH ?? "/bin",
          STUB_API_KEY: "local-stub",
        },
        launch: {
          executable: packagedCodexExecutable(),
          arguments: [
            "-c",
            'model_provider="stub"',
            "-c",
            'model_providers.stub={name="stub",base_url="' +
              api.url +
              '",wire_api="responses",env_key="STUB_API_KEY"}',
            "-c",
            'cli_auth_credentials_store="ephemeral"',
            "-c",
            "check_for_update_on_startup=false",
          ],
        },
        signal,
        onFailure: done.reject,
        onMethodMessage: ({ method, params }) => {
          if (method === "turn/completed") done.resolve(params);
        },
      });
      try {
        await client.request("initialize", { clientInfo: { name: "opensteer", version: "0.0.0" } });
        const result = (await client.request(prior ? "thread/resume" : "thread/start", {
          cwd: root,
          model: "gpt-5.4",
          ...(prior ? { threadId: prior } : {}),
        })) as { thread: { id: string } };
        const threadId = result.thread.id;
        if (prior) expect(threadId).toBe(prior);
        await client.request("turn/start", { threadId, input: [{ type: "text", text: prompt }] });
        expect(await done.promise).toMatchObject({ turn: { status: "completed" } });
        return threadId;
      } finally {
        await client.close(0);
      }
    }
    const fromLocal = await turn("computer", "computer-marker");
    expect(await exists(join(local, "sqlite", "state_5.sqlite"))).toBe(true);
    const fromWorker = await turn("first", "worker-marker");
    await turn("second", "second-marker", fromWorker);
    expect(api.requests.at(-1)).toContain("worker-marker");
    await turn("computer", "continue on computer", fromWorker);
    expect(api.requests.at(-1)).toContain("second-marker");
    await turn("third", "continue on worker", fromLocal);
    expect(api.requests.at(-1)).toContain("computer-marker");
  },
);
