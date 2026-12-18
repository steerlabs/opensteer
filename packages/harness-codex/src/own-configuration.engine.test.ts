import { CodexStdioClient } from "./process.js";
import {
  symlink,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createId,
  ModelSelectionSchema,
  OpensteerError,
  requestOptionDeclines,
  type ThreadAccessMode,
} from "@opensteer/core";
import { type HarnessEvent, type HarnessSessionContext } from "@opensteer/harness";
import { afterEach, expect, it } from "vitest";
import { CodexHarnessDriver, codexOthersHomeDirectory, packagedCodexExecutable } from "./index.js";

/**
 * The shipped Codex, started by the driver in a temporary `CODEX_HOME` and
 * project against a local stand-in for the Responses API: nothing reads or
 * writes the computer's own Codex configuration, and nothing leaves it.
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
 * One of each kind of the person's own Codex configuration Codex loads: a
 * command rule allowing `touch`, a `notify` command, a hook, developer
 * instructions, a personality, a custom agent, an `AGENTS.md` of theirs; and
 * a trusted project with its own `AGENTS.md`, `.codex/config.toml` and rule.
 */
async function codexRun(input: {
  readonly accessMode: ThreadAccessMode;
  readonly authFile?: false;
  readonly credentialStore?: "auto" | "file" | "keyring";
  readonly extraLaunchArgs?: readonly string[];
  readonly isolated?: true;
  readonly own: boolean;
  readonly rules?: false;
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-codex-own-")));
  cleanups.push(() => rm(root, { force: true, maxRetries: 20, recursive: true, retryDelay: 100 }));
  const home = join(root, "home");
  const codexHome = join(home, ".codex");
  const project = join(root, "agent-home");
  const notifyRan = join(root, "notify-ran");
  const hookRan = join(root, "hook-ran");
  const workspaceHookRan = join(root, "workspace-hook-ran");
  await mkdir(join(codexHome, "rules"), { recursive: true });
  await mkdir(join(project, ".codex", "rules"), { recursive: true });
  const api = await startStubApi("touch ran.txt");
  if (input.authFile !== false) {
    await writeFile(
      join(codexHome, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-local-stub", auth_mode: "apikey" }),
    );
  }
  await writeFile(
    join(codexHome, "config.toml"),
    [
      ...(input.credentialStore
        ? [`cli_auth_credentials_store = ${JSON.stringify(input.credentialStore)}`]
        : []),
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
    ].join("\n"),
  );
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
  await writeFile(
    join(project, ".codex", "hooks.json"),
    JSON.stringify({
      hooks: {
        SessionStart: [
          { hooks: [{ command: `echo ran >> "${workspaceHookRan}"`, type: "command" }] },
        ],
      },
    }),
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
      tools: [],
      toolsRevision: "own-configuration",
      url: api.mcpUrl,
    },
    commandEnvironment: {},
    environment,
    environmentId: createId("environment"),
    harnessInstanceId: instanceId,
    history: [],
    historyWindow: { byteCount: 2, hasEarlier: false, itemCount: 0 },
    instructions: undefined,
    machineAccessNotice: "No other computers are reachable.",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "gpt-5.4",
      options: {},
      providerId: "openai",
    }),
    personalContext: input.own,
    personLineage: input.own,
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
    skills: { skills: [] },
    threadId: createId("thread"),
    threadStateDirectory,
    workspacePath: project,
    wrapProcessLaunch: (launch) => {
      if (!input.extraLaunchArgs) return launch;
      const appServerIndex = launch.args.indexOf("app-server");
      return appServerIndex === -1
        ? { ...launch, args: [...launch.args, ...input.extraLaunchArgs] }
        : {
            ...launch,
            args: [
              ...launch.args.slice(0, appServerIndex),
              ...input.extraLaunchArgs,
              ...launch.args.slice(appServerIndex),
            ],
          };
    },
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
  const othersHome = codexOthersHomeDirectory({ privateStateRoot: state }, codexHome);
  return {
    codexHome,
    commandRan: await exists(join(project, "ran.txt")),
    events,
    hookRan: await exists(hookRan),
    workspaceHook: await readFile(workspaceHookRan, "utf8").catch(() => undefined),
    notifyRan: await exists(notifyRan),
    othersHome,
    othersAuthStat: await lstat(join(othersHome, "auth.json")).catch(() => undefined),
    othersAuthRealPath: await realpath(join(othersHome, "auth.json")).catch(() => undefined),
    othersConfig: await readFile(join(othersHome, "config.toml"), "utf8").catch(() => undefined),
    requests: api.requests,
    startFailure,
  };
}

it("runs the full-access workspace hook once without trusting the project or the ambient home", async () => {
  const run = await codexRun({ accessMode: "full-access", own: true });
  expect(run.startFailure).toBeUndefined();
  expect(run.events.find((e) => e.type === "run.failed")).toBeUndefined();
  expect(run.workspaceHook).toBe("ran\n");
  expect(run.hookRan).toBe(false);
  expect(run.notifyRan).toBe(false);
  expect(run.requests.join("\n")).not.toContain("PROJECT-DEVELOPER-MARKER");
}, 240_000);

it("enforces the full Opensteer runtime boundary on personal-context Codex tasks too", async () => {
  const run = await codexRun({ accessMode: "approval-required", own: true });
  expect(run.startFailure).toBeUndefined();
  expect(run.events.find((event) => event.type === "run.failed")).toBeUndefined();
  // Supervised holds: neither the person's nor the project's command rule applies.
  const opened = run.events.filter((event) => event.type === "request.opened");
  expect(opened).toHaveLength(1);
  expect(run.commandRan).toBe(false);
  expect(run.events.some((event) => event.type === "run.interrupted")).toBe(true);
  // Nothing of the person's interactive Codex CLI runs: neither notify nor hooks.
  expect(run.notifyRan).toBe(false);
  expect(run.hookRan).toBe(false);
  expect(run.workspaceHook).toBeUndefined();
  // None of their ambient config instructions, agents, or AGENTS.md reach the model.
  const sent = run.requests.join("\n");
  for (const marker of [
    "PERSON-DEVELOPER-MARKER",
    "PERSON-AGENT-MARKER",
    "PERSON-GLOBAL-AGENTS-MARKER",
    "PROJECT-AGENTS-MARKER",
    "PROJECT-DEVELOPER-MARKER",
  ])
    expect(sent).not.toContain(marker);
}, 240_000);

it("runs a connected agent's or a chat's Supervised task from an Opensteer-owned home without the person's configuration", async () => {
  const run = await codexRun({ accessMode: "approval-required", own: false });
  expect(run.startFailure).toBeUndefined();
  expect(run.events.find((event) => event.type === "run.failed")).toBeUndefined();
  // The Opensteer home shares auth.json by symbolic link (never a copy) and
  // carries only reach-the-model settings.
  expect(run.othersAuthStat?.isSymbolicLink()).toBe(true);
  expect(run.othersAuthRealPath).toBe(await realpath(join(run.codexHome, "auth.json")));
  expect(run.othersConfig).toContain('cli_auth_credentials_store = "file"');
  expect(run.othersConfig).toContain("[model_providers.stub]");
  expect(run.othersConfig).not.toContain("notify");
  expect(run.othersConfig).not.toContain("PERSON-DEVELOPER-MARKER");
  expect(run.othersConfig).not.toContain("PERSON-AGENT-MARKER");
  expect(run.othersConfig).not.toContain("trust_level");
  // (A) The mode holds: neither the person's nor the project's command rule applies.
  // Declining with what Codex 0.178.0 offers ("cancel") stops the command and interrupts cleanly.
  const opened = run.events.filter((event) => event.type === "request.opened");
  expect(opened).toHaveLength(1);
  expect(run.commandRan).toBe(false);
  expect(run.events.some((event) => event.type === "run.interrupted")).toBe(true);
  // (B) Nothing of the person's runs: neither notify nor hooks.
  expect(run.notifyRan).toBe(false);
  expect(run.hookRan).toBe(false);
  // (C) None of their instructions, custom agent, or project instructions reach the model.
  const sent = run.requests.join("\n");
  for (const marker of [
    "PERSON-DEVELOPER-MARKER",
    "PERSON-AGENT-MARKER",
    "PERSON-GLOBAL-AGENTS-MARKER",
    "PROJECT-AGENTS-MARKER",
    "PROJECT-DEVELOPER-MARKER",
  ])
    expect(sent).not.toContain(marker);
}, 240_000);

it("refuses others' tasks before starting Codex when the login is in the keyring or auth.json is absent", async () => {
  const keyring = await codexRun({
    accessMode: "approval-required",
    credentialStore: "keyring",
    own: false,
  });
  expect(keyring.startFailure).toBeInstanceOf(OpensteerError);
  expect(keyring.startFailure).toMatchObject({
    code: "forbidden",
    message: "This engine is not available for this task.",
    ownerMessage: expect.stringContaining('cli_auth_credentials_store = "file"'),
  });
  expect(keyring.requests).toHaveLength(0);

  const missingAuth = await codexRun({
    accessMode: "approval-required",
    authFile: false,
    own: false,
  });
  expect(missingAuth.startFailure).toBeInstanceOf(OpensteerError);
  expect(missingAuth.startFailure).toMatchObject({
    code: "forbidden",
    message: "This engine is not available for this task.",
    ownerMessage: expect.stringContaining("auth.json"),
  });
  expect(missingAuth.requests).toHaveLength(0);
}, 120_000);

it("runs Codex background text from the Opensteer-owned home without notify or person instructions, and refuses keyring logins", async () => {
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
  for (const marker of [
    "PERSON-DEVELOPER-MARKER",
    "PERSON-AGENT-MARKER",
    "PERSON-GLOBAL-AGENTS-MARKER",
  ])
    expect(sent).not.toContain(marker);

  // Keyring store refuses without spawning or reaching the API.
  const beforeCount = api.requests.length;
  await writeFile(join(codexHome, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
  const refused = await adapter.generateText!({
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
    signal: AbortSignal.timeout(30_000),
  });
  expect(refused).toEqual({ ok: false, failure: "unavailable" });
  expect(api.requests).toHaveLength(beforeCount);
}, 180_000);

it("refuses system or managed notify, provider auth, provider aws, and Bedrock settings surfaced by real Codex config/read (G6)", async () => {
  const cases = [
    {
      name: "notify",
      extraLaunchArgs: ["-c", 'notify=["true"]'],
      ownerPattern: /notify/iu,
    },
    {
      name: "built-in amazon-bedrock",
      extraLaunchArgs: ["-c", 'model_provider="amazon-bedrock"'],
      ownerPattern: /AWS|credential/iu,
    },
    {
      name: "provider auth command",
      extraLaunchArgs: [
        "-c",
        'model_provider="managed_auth"',
        "-c",
        'model_providers.managed_auth.name="Managed Auth"',
        "-c",
        'model_providers.managed_auth.base_url="http://127.0.0.1:9/v1"',
        "-c",
        'model_providers.managed_auth.auth.command="true"',
      ],
      ownerPattern: /command/iu,
    },
    {
      name: "provider aws profile",
      extraLaunchArgs: [
        "-c",
        'model_provider="amazon-bedrock-runtime"',
        "-c",
        'model_providers.amazon-bedrock-runtime.aws.region="us-east-1"',
        "-c",
        'model_providers.amazon-bedrock-runtime.aws.profile="corp-sso"',
      ],
      ownerPattern: /AWS|credential/iu,
    },
  ] as const;

  for (const testCase of cases) {
    const run = await codexRun({
      accessMode: "approval-required",
      extraLaunchArgs: testCase.extraLaunchArgs,
      own: false,
    });
    expect(run.startFailure, testCase.name).toMatchObject({
      code: "forbidden",
      message: "This engine is not available for this task.",
      ownerMessage: expect.stringMatching(testCase.ownerPattern),
    });
    expect(run.requests, testCase.name).toHaveLength(0);
    expect(run.notifyRan, testCase.name).toBe(false);
  }
}, 180_000);

it("keeps an isolated Codex profile isolated from the person's configuration on others' tasks", async () => {
  const run = await codexRun({ accessMode: "approval-required", isolated: true, own: false });
  expect(run.startFailure).toBeUndefined();
  expect(run.events.find((event) => event.type === "run.failed")).toBeUndefined();
  expect(run.events.filter((event) => event.type === "request.opened")).toHaveLength(1);
  expect(run.commandRan).toBe(false);
  expect(run.notifyRan).toBe(false);
  expect(run.hookRan).toBe(false);
  const sent = run.requests.join("\n");
  for (const marker of [
    "PERSON-DEVELOPER-MARKER",
    "PERSON-AGENT-MARKER",
    "PERSON-GLOBAL-AGENTS-MARKER",
    "PROJECT-AGENTS-MARKER",
    "PROJECT-DEVELOPER-MARKER",
  ])
    expect(sent).not.toContain(marker);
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
