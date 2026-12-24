import { createId, ModelSelectionSchema } from "@opensteer/core";
import {
  Deferred,
  spawnSupervised,
  type HarnessEvent,
  type HarnessInput,
  type HarnessRunInput,
  type HarnessSessionContext,
} from "@opensteer/harness";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { OpencodeHarnessConfigSchema, TESTED_OPENCODE_VERSION } from "./config.js";
import {
  materializeOpencodeSkills,
  opencodeAgentToolsConfiguration,
  opencodeInspectionConfiguration,
  opencodeSessionConfiguration,
  writeOpencodeConfigurationFile,
} from "./configuration.js";
import {
  migrateOpencodeAuthFile,
  syncCredentials,
  waitForCatalog,
  writeOpencodeAuthEntry,
} from "./credentials.js";
import { OpencodeEventFollower } from "./event-follower.js";
import { packagedOpencodeExecutable } from "./executable.js";
import { OpencodeHttpError, OpencodeStreamSilentError } from "./failures.js";
import { requestJson } from "./http.js";
import { OpencodeHarnessSession } from "./opencode-session.js";
import { decodeEvent, type OpencodeEvent } from "./protocol.js";
import { OpencodeServer, type RunningOpencodeServer } from "./server.js";
import { openEventStream } from "./sse.js";

/** `OPENSTEER_OPENCODE_EXECUTABLE` qualifies a release before it is installed. */
const shippedOpencode = () =>
  process.env.OPENSTEER_OPENCODE_EXECUTABLE || packagedOpencodeExecutable();
const key = "local-fixture-key";
const model = { providerID: "opensteer", id: "fixture-chat" };
const messageSchema = z.object({ role: z.string(), content: z.unknown() });
const chatSchema = z.object({
  model: z.string(),
  messages: z.array(messageSchema),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).default([]),
  stream: z.boolean().optional(),
});

async function localProvider() {
  const requests: { auth: string | undefined; chat: z.infer<typeof chatSchema> }[] = [];
  const driverToolsSent = new Set<string>();
  const pick = {
    questions: [
      {
        question: "Which color?",
        header: "Color",
        options: [
          { label: "Blue", description: "Blue option" },
          { label: "Red", description: "Red option" },
        ],
      },
    ],
  };
  const provider = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const chat = chatSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      requests.push({ auth: request.headers.authorization, chat });
      const user = JSON.stringify(
        chat.messages.findLast((message) => message.role === "user")?.content ?? "",
      );
      const toolCount = chat.messages.filter((message) => message.role === "tool").length;
      let tool: { name: string; input: unknown } | undefined;
      let answer = "Fixture answer";
      if (toolCount === 0) {
        if (user.includes("LEGACY_TOOL"))
          tool = {
            name: "bash",
            input: {
              command: "echo legacy-tool-result",
              description: "Verify the migrated tool part",
            },
          };
        if (user.includes("OPENSTEER_MCP"))
          tool = { name: "opensteer_echo", input: { value: "hello" } };
        if (user.includes("OPENSTEER_DENY"))
          tool = { name: "shell", input: { command: "echo should-not-run" } };
        if (user.includes("OPENSTEER_SKILL"))
          tool = { name: "skill", input: { id: "opensteer:selected" } };
        if (user.includes("OPENSTEER_FORM")) tool = { name: "question", input: pick };
        if (user.includes("OPENSTEER_LONG"))
          tool = { name: "shell", input: { command: "sleep 3" } };
        if (user.includes("OPENSTEER_INTERRUPT"))
          tool = { name: "shell", input: { command: "sleep 30" } };
        if (user.includes("OPENSTEER_CHILD"))
          tool = {
            name: "subagent",
            input: {
              agent: "general",
              description: "Child fixture",
              prompt: "OPENSTEER_INTERRUPT",
            },
          };
      }
      const lastUser = chat.messages.findLastIndex((message) => message.role === "user");
      const turnTools = chat.messages
        .slice(lastUser + 1)
        .filter((message) => message.role === "tool");
      if (user.includes("DRIVER_ATTEMPT_") && !turnTools.length) {
        tool = {
          name: "shell",
          input: {
            command:
              'sleep 1; if [ -z "${OPENCODE_PASSWORD+x}" ]; then printf "SCRUBBED:%s" "$OPENSTEER_EXECUTION_SCOPE"; else printf "PASSWORD_LEAK"; fi',
          },
        };
      }
      if (user.includes("DRIVER_STEER_")) {
        const label = user.includes("DRIVER_STEER_2") ? "second" : "first";
        if (!driverToolsSent.has(label)) {
          driverToolsSent.add(label);
          const echoTool =
            chat.tools.find((candidate) => candidate.function.name.endsWith("_echo"))?.function
              .name ?? "opensteer_echo";
          tool = { name: echoTool, input: { value: label } };
        }
        answer = `Harness answer ${label}`;
      }
      const completion = tool
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_fixture_${requests.length}`,
                type: "function",
                function: { name: tool.name, arguments: JSON.stringify(tool.input) },
              },
            ],
          }
        : { role: "assistant", content: answer };
      const finish = tool ? "tool_calls" : "stop";
      const common = { id: "chatcmpl-fixture", created: 1, model: chat.model };
      if (!chat.stream) {
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            ...common,
            object: "chat.completion",
            choices: [{ index: 0, message: completion, finish_reason: finish }],
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const [delta, reason] of [
        [completion, null],
        [{}, finish],
      ]) {
        response.write(
          `data: ${JSON.stringify({
            ...common,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason: reason }],
          })}\n\n`,
        );
      }
      response.end("data: [DONE]\n\n");
    })().catch(() => response.writeHead(400).end());
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("Model endpoint did not listen");
  return { server: provider, baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}

async function mcpFixture(token = "fixture-mcp-key", label = "echoed hello") {
  const methods: string[] = [];
  const calls: { authorization: string | undefined; params: unknown }[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== "POST") return response.writeHead(405).end();
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const rpc = z
        .object({
          id: z.union([z.string(), z.number()]).optional(),
          method: z.string(),
          params: z.unknown().optional(),
        })
        .parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      if (rpc.method === "tools/call") {
        calls.push({ authorization: request.headers.authorization, params: rpc.params });
      }
      if (request.headers.authorization !== `Bearer ${token}`) return response.writeHead(401).end();
      methods.push(rpc.method);
      if (rpc.id === undefined) return response.writeHead(202).end();
      if (rpc.method === "server/discover") {
        return response.writeHead(400, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "A valid MCP initialization request is required" },
          }),
        );
      }
      const result =
        rpc.method === "initialize"
          ? {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" },
            }
          : rpc.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "echo",
                    description: "Echo a value",
                    inputSchema: {
                      type: "object",
                      properties: { value: { type: "string" } },
                      required: ["value"],
                    },
                  },
                ],
              }
            : { content: [{ type: "text", text: `MCP ${label}` }] };
      return response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result,
        }),
      );
    })().catch(() => response.writeHead(400).end());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("MCP endpoint did not listen");
  return { server, url: `http://127.0.0.1:${address.port}/mcp`, methods, calls };
}

it(`runs OpenCode ${TESTED_OPENCODE_VERSION} with native MCP, steering, permissions, forms, child jobs, and recovery`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-live-v2-"));
  const provider = await localProvider();
  const mcp = await mcpFixture();
  const controller = new AbortController();
  let server: RunningOpencodeServer | undefined;
  try {
    const configHome = join(directory, "config");
    const realHome = join(directory, "real-home");
    const foreignSkill = join(realHome, ".agents", "skills", "foreign");
    const selectedSkill = join(directory, "opensteer-skills", "selected");
    const instructions = join(directory, "instructions.md");
    for (const [path, name] of [
      [foreignSkill, "foreign"],
      [selectedSkill, "selected"],
    ] as const) {
      await mkdir(path, { recursive: true });
      await writeFile(
        join(path, "SKILL.md"),
        `---\nname: ${name}\ndescription: A fixture skill\n---\n\nFixture skill.\n`,
      );
    }
    const skills = await materializeOpencodeSkills({
      skills: {
        skills: [
          {
            fullName: "opensteer:selected",
            localName: "selected",
            path: selectedSkill,
            plugin: "opensteer",
          },
        ],
      },
      threadStateDirectory: directory,
    } as unknown as HarnessSessionContext);
    await writeFile(instructions, "Fixture instructions.");
    // The Workspace's own configuration and instructions, which a Run's server
    // reads; its same-named MCP server never takes the place of Opensteer's.
    const projectInstructions = join(directory, "project-instructions.md");
    await writeFile(projectInstructions, "PROJECT-CONFIG-INSTRUCTIONS-MARKER");
    await writeFile(join(directory, "AGENTS.md"), "PROJECT-AGENTS-MARKER");
    await writeFile(
      join(directory, "opencode.json"),
      JSON.stringify({
        instructions: [projectInstructions],
        mcp: {
          servers: {
            opensteer: { type: "remote", url: "http://127.0.0.1:9/project", oauth: false },
          },
        },
      }),
    );
    const authorization = join(directory, "opensteer-authorization");
    await writeFile(authorization, "Bearer fixture-mcp-key", { mode: 0o600 });
    const configuration = opencodeSessionConfiguration({
      accessMode: "approval-required",
      baseUrl: provider.baseUrl,
      modelId: model.id,
      modelContextWindow: 16_384,
      providerId: model.providerID,
      sourceId: "openai-compatible",
      openSteerToolIds: ["opensteer_echo"],
      instructionsFile: instructions,
      skillsDirectory: skills,
    });
    await writeOpencodeConfigurationFile(configHome, configuration);
    server = await OpencodeServer.start({
      configHome,
      cacheHome: join(directory, "cache"),
      dataHome: join(directory, "data"),
      stateHome: join(directory, "state"),
      workingDirectory: directory,
      executable: shippedOpencode(),
      environment: { ...process.env, HOME: realHome } as Record<string, string>,
      disableModelsFetch: true,
      runConfiguration: opencodeAgentToolsConfiguration(mcp.url, authorization),
      transport: { reconnectBaseDelayMs: 50 },
    });
    const api = server.api(directory);
    const info = await api.info();
    expect(info.version).toBe(TESTED_OPENCODE_VERSION);
    await api.createCredential(model.providerID, key);
    await waitForCatalog(api, model, controller.signal);
    expect((await api.config()).find((row) => row.type === "document")?.info).toMatchObject({
      update: "disable",
      share: "disabled",
      snapshots: false,
      formatter: false,
      lsp: false,
      agents: { title: { disabled: true } },
      instructions: [instructions],
      skills: [skills],
      providers: { opensteer: { settings: { baseURL: provider.baseUrl } } },
      policies: configuration.policies,
    });
    const skillNames = (await api.skills()).map((skill) => String(skill.name).toLowerCase());
    expect(skillNames).toContain("opensteer:selected");
    expect(skillNames).not.toContain("foreign");
    await vi.waitFor(
      async () =>
        expect(await api.mcp()).toContainEqual(
          expect.objectContaining({
            name: "opensteer",
            status: { status: "connected" },
          }),
        ),
      { timeout: 15_000 },
    );

    const events: OpencodeEvent[] = [];
    const fatal: unknown[] = [];
    const follower = new OpencodeEventFollower({
      server,
      signal: controller.signal,
      handle: (event) => events.push(event),
      afterFlush() {},
      isRelevant: () => true,
      onFatal: (error) => fatal.push(error),
      async reconcile(signal) {
        await api.withSignal(signal).activeSessions();
      },
    });
    await follower.ready();
    const permissions = [{ action: "*", resource: "*", effect: "allow" }] as const;
    const start = async (
      tag: string,
      rules: Parameters<typeof api.createSession>[1] = permissions,
    ) => {
      const { id } = await api.createSession(model, rules);
      await api.environment(id, { PATH: "/usr/bin:/bin", HOME: realHome });
      await api.setInstructions(id, "opensteer-run", "Fixture instruction entry");
      await api.prompt(id, { id: `msg_fixture_${tag}`, text: tag });
      return id;
    };
    const waitEvent = async (predicate: (event: OpencodeEvent) => boolean) => {
      await vi.waitFor(() => expect(events.some(predicate)).toBe(true), {
        timeout: 12_000,
        interval: 25,
      });
      return events.find(predicate)!;
    };
    const succeeded = (id: string) =>
      waitEvent(
        (event) => event.type === "session.execution.succeeded" && event.data.sessionID === id,
      );
    const mcpSession = await start("OPENSTEER_MCP");
    await succeeded(mcpSession);
    expect(mcp.methods).toEqual(
      expect.arrayContaining(["server/discover", "initialize", "tools/list", "tools/call"]),
    );
    expect(provider.requests[0]?.chat.tools.map((tool) => tool.function.name)).toContain(
      "opensteer_echo",
    );
    const firstRequest = JSON.stringify(provider.requests[0]?.chat.messages);
    for (const marker of [
      "Fixture instructions.",
      "PROJECT-CONFIG-INSTRUCTIONS-MARKER",
      "PROJECT-AGENTS-MARKER",
    ])
      expect(firstRequest).toContain(marker);
    expect(provider.requests.every((request) => request.auth === `Bearer ${key}`)).toBe(true);

    // OpenCode's own loader finds a skill by the name Opensteer gives it.
    await succeeded(await start("OPENSTEER_SKILL"));
    expect(JSON.stringify(provider.requests.at(-1)?.chat.messages)).toContain("Fixture skill.");

    const denied = await start("OPENSTEER_DENY", [
      ...permissions,
      { action: "shell", resource: "*", effect: "ask" },
    ]);
    const approval = await waitEvent(
      (event) => event.type === "permission.asked" && event.data.sessionID === denied,
    );
    if (approval.type !== "permission.asked") throw new Error("Missing permission request");
    await api.replyPermission(denied, approval.data.id, {
      decision: "reject",
      message: "Continue without the command.",
    });
    await waitEvent(
      (event) =>
        event.type === "session.tool.failed" &&
        event.data.sessionID === denied &&
        event.data.error.message === "Continue without the command.",
    );
    await succeeded(denied);

    const question = await start("OPENSTEER_FORM");
    const form = await waitEvent(
      (event) => event.type === "form.created" && event.data.form.sessionID === question,
    );
    if (form.type !== "form.created") throw new Error("Missing question form");
    await api.replyForm(question, form.data.form.id, { q0: "Blue" });
    await succeeded(question);

    const steered = await start("OPENSTEER_LONG");
    await waitEvent(
      (event) => event.type === "session.tool.called" && event.data.sessionID === steered,
    );
    await api.prompt(steered, {
      id: "msg_fixture_steer",
      text: "STEERED_FIXTURE",
      delivery: "steer",
    });
    await waitEvent(
      (event) =>
        event.type === "session.inbox.delivered" && event.data.inboxID === "msg_fixture_steer",
    );
    await succeeded(steered);

    const interrupted = await start("OPENSTEER_INTERRUPT");
    await waitEvent(
      (event) => event.type === "session.tool.called" && event.data.sessionID === interrupted,
    );
    expect(await api.interrupt(interrupted)).toEqual({ interrupted: true });
    await waitEvent(
      (event) =>
        event.type === "session.execution.interrupted" && event.data.sessionID === interrupted,
    );
    expect(await api.interrupt(interrupted)).toEqual({ interrupted: false });

    const parent = await start("OPENSTEER_CHILD");
    const child = await waitEvent(
      (event) => event.type === "session.created" && event.data.parentID === parent,
    );
    if (child.type !== "session.created") throw new Error("Missing child");
    await succeeded(parent);
    expect(await api.interrupt(parent)).toEqual({ interrupted: false });
    await waitEvent(
      (event) =>
        event.type === "session.tool.called" && event.data.sessionID === child.data.sessionID,
    );
    const childJob = await waitEvent(
      (event) =>
        event.type === "experimental.job.updated" &&
        event.data.info.childSessionID === child.data.sessionID &&
        event.data.info.status === "running",
    );
    expect(await api.instructions(child.data.sessionID)).not.toContainEqual(
      expect.objectContaining({ value: "Fixture instruction entry" }),
    );
    expect((await api.activeSessions())[child.data.sessionID]).toBeDefined();
    expect(await api.interrupt(child.data.sessionID)).toEqual({ interrupted: true });
    if (childJob.type === "experimental.job.updated") {
      await api.cancelJob(childJob.data.info.id).catch((error: unknown) => {
        if (!(error instanceof OpencodeHttpError) || ![404, 409].includes(error.status))
          throw error;
      });
    }

    expect(fatal).toEqual([]);
    expect(await api.generateText("Name this thread")).toEqual({ text: "Fixture answer" });
    const heartbeat = new AbortController();
    const stream = openEventStream({
      baseUrl: server.baseUrl,
      password: server.password,
      signal: heartbeat.signal,
      silenceTimeoutMs: 16_000,
      onLine: (line) => {
        expect(decodeEvent(line).kind).toBeDefined();
      },
    }).catch((error: unknown) => error);
    // oxlint-disable-next-line opensteer/no-real-time-wait-in-tests -- Measure the native server's periodic heartbeat.
    await delay(17_000); // Remain connected through the first periodic heartbeat.
    heartbeat.abort();
    expect(await stream).not.toBeInstanceOf(OpencodeStreamSilentError);
    if (process.platform !== "win32" && typeof info.pid === "number") {
      process.kill(info.pid, "SIGKILL");
      await follower.done;
      expect(fatal).toEqual([
        expect.objectContaining({ message: expect.stringContaining("server exited") }),
      ]);
    }
  } finally {
    controller.abort();
    await server?.stop();
    for (const server of [provider.server, mcp.server]) {
      server.closeAllConnections();
      server.close();
    }
    await rm(directory, { recursive: true, force: true });
  }
}, 90_000);

it("executes and steers two attempts of one Run and rebinds to new MCP credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-live-harness-"));
  const provider = await localProvider();
  const firstMcp = await mcpFixture("first-fixture-token", "first");
  const secondMcp = await mcpFixture("second-fixture-token", "second");
  const signal = AbortSignal.timeout(45_000);
  const environment = {
    PATH: "/usr/bin:/bin",
    HOME: directory,
    OPENCODE_PASSWORD: "caller-environment-placeholder",
    OPENSTEER_BROWSER_CDP_WS: "ws://fixture-scope-one",
  };
  const context: HarnessSessionContext = {
    accessMode: "full-access",
    agentTools: {
      tools: ["echo"],
      toolsRevision: "fixture",
      instructions: "Use opensteer_echo",
      skills: [],
      token: "first-fixture-token",
      url: firstMcp.url,
    },
    commandEnvironment: {
      OPENSTEER_BROWSER_CDP_WS: environment.OPENSTEER_BROWSER_CDP_WS,
      OPENSTEER_EXECUTION_SCOPE: "first-scope",
    },
    environment,
    environmentId: createId("environment"),
    harnessInstanceId: createId("harnessInstance"),
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: "Fixture instructions",
    machineAccessNotice: "Fixture computer",
    personalContext: true,
    personLineage: true,
    modelSelection: ModelSelectionSchema.parse({
      modelId: model.id,
      nativeModelId: model.id,
      options: {},
      providerId: "openai-compatible",
    }),
    platformGuide: "Fixture guide",
    providerState: {
      continuationKey: directory,
      kind: "isolated",
      privateStateRoot: directory,
      providerHomeDirectory: join(directory, "profile"),
      store: { directory: join(directory, "store"), id: "fixture-store" },
    },
    signal,
    skills: undefined,
    threadId: createId("thread"),
    threadStateDirectory: join(directory, "thread"),
    workspacePath: directory,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [directory],
  };
  const message = (value: string): HarnessInput => ({
    author: { displayName: "Fixture", kind: "human", principalId: "fixture" },
    content: [{ type: "text", text: value }],
    createdAt: new Date().toISOString(),
    kind: "input",
    messageId: createId("message"),
  });
  const runId = createId("run");
  const run = (value: string): HarnessRunInput => ({
    context: {
      assignment: null,
      threadState: { previousAssignment: null, previousRun: null },
      startedAt: new Date().toISOString(),
    },
    environment,
    inputs: [message(value)],
    reports: { messages: [], omittedCount: 0, throughSequence: null },
    requestedBy: createId("user"),
    runId,
    signal,
  });
  let session: OpencodeHarnessSession | undefined;
  let observation: Promise<void> | undefined;
  try {
    await writeOpencodeAuthEntry(context.providerState, model.providerID, key);
    session = await OpencodeHarnessSession.open(
      OpencodeHarnessConfigSchema.parse({ baseUrl: provider.baseUrl }),
      "openai-compatible",
      {
        executable: shippedOpencode(),
        compatibleModels: async () => [
          {
            displayName: "Fixture",
            modelId: context.modelSelection.modelId,
            nativeModelId: model.id,
            providerId: context.modelSelection.providerId,
            isDefault: true,
            options: [],
            contextWindow: 16_384,
            maxOutputTokens: 4_096,
          },
        ],
      },
      context,
      { type: "start" },
      () => undefined,
    );
    const reference = session.providerSessionReference;
    const events: HarnessEvent[] = [];
    const observing = session;
    observation = (async () => {
      try {
        for await (const event of observing.events) events.push(event);
      } catch {
        // Failure details are asserted through the turn's terminal events.
      }
    })();
    const executeAndSteer = async (attempt: number) => {
      const start = events.length;
      const execution = observing.execute(run(`DRIVER_ATTEMPT_${attempt}`));
      await vi.waitFor(
        () =>
          expect(events.slice(start)).toContainEqual(
            expect.objectContaining({
              type: "tool.started",
              data: expect.objectContaining({ tool: { namespace: "opencode", name: "bash" } }),
            }),
          ),
        { timeout: 10_000 },
      );
      await observing.steer({ input: message(`DRIVER_STEER_${attempt}`), signal });
      await execution;
      await vi.waitFor(() =>
        expect(events.slice(start).at(-1)).toMatchObject({ type: "run.completed" }),
      );
    };
    await executeAndSteer(1);
    const toolOutputs = JSON.stringify(events.filter((event) => event.type === "tool.completed"));
    expect(toolOutputs).toContain("SCRUBBED:first-scope");
    expect(toolOutputs).not.toContain("PASSWORD_LEAK");
    expect(JSON.stringify(events)).toContain("Harness answer first");
    expect(firstMcp.calls).toEqual([
      {
        authorization: "Bearer first-fixture-token",
        params: expect.objectContaining({ name: "echo", arguments: { value: "first" } }),
      },
    ]);
    expect(await session.releaseForReuse()).toBe(true);
    await session.rebind({
      ...context,
      agentTools: { ...context.agentTools, token: "second-fixture-token", url: secondMcp.url },
      commandEnvironment: {
        ...context.commandEnvironment,
        OPENSTEER_EXECUTION_SCOPE: "second-scope",
      },
    });
    expect(session.providerSessionReference).toBe(reference);
    await executeAndSteer(2);
    expect(events.filter((event) => event.type === "run.completed")).toHaveLength(2);
    expect(JSON.stringify(events)).toContain("Harness answer second");
    expect(JSON.stringify(events.filter((event) => event.type === "tool.completed"))).toContain(
      "SCRUBBED:second-scope",
    );
    expect(firstMcp.calls).toHaveLength(1);
    expect(secondMcp.calls).toEqual([
      {
        authorization: "Bearer second-fixture-token",
        params: expect.objectContaining({ name: "echo", arguments: { value: "second" } }),
      },
    ]);
    expect(
      provider.requests.some(({ chat }) =>
        JSON.stringify(chat.messages).includes("DRIVER_STEER_2"),
      ),
    ).toBe(true);
    expect(
      provider.requests.some(({ chat }) =>
        JSON.stringify(chat.messages).includes("DRIVER_ATTEMPT_2"),
      ),
    ).toBe(true);
  } finally {
    await session?.stop();
    await observation;
    for (const server of [provider.server, firstMcp.server, secondMcp.server]) {
      server.closeAllConnections();
      server.close();
    }
    await rm(directory, { recursive: true, force: true });
  }
}, 50_000);

const legacyExecutable = process.env.OPENSTEER_OPENCODE_V1_EXECUTABLE;
it.skipIf(!legacyExecutable)(
  "migrates a 1.18.32 session with messages and tool parts and resumes it",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-live-migration-"));
    const provider = await localProvider();
    const configHome = join(directory, "config");
    const dataHome = join(directory, "data");
    const cacheHome = join(directory, "cache");
    const stateHome = join(directory, "state");
    const deadline = AbortSignal.timeout(120_000);
    const password = "migration-fixture";
    const environment = {
      ...process.env,
      HOME: directory,
      XDG_CONFIG_HOME: configHome,
      XDG_DATA_HOME: dataHome,
      XDG_CACHE_HOME: cacheHome,
      XDG_STATE_HOME: stateHome,
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    } as Record<string, string>;
    let server: RunningOpencodeServer | undefined;
    try {
      await mkdir(join(dataHome, "opencode"), { recursive: true });
      await writeFile(
        join(dataHome, "opencode", "auth.json"),
        JSON.stringify({
          opensteer: { type: "api", key },
        }),
        { mode: 0o600 },
      );
      await writeOpencodeConfigurationFile(configHome, {
        autoupdate: false,
        enabled_providers: ["opensteer"],
        model: "opensteer/fixture-chat",
        agent: { title: { disable: true } },
        provider: {
          opensteer: {
            name: "Fixture",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: provider.baseUrl },
            models: {
              "fixture-chat": {
                name: "Fixture",
                tool_call: true,
                limit: { context: 16_384, output: 4_096 },
              },
            },
          },
        },
        permission: { "*": "allow" },
      });
      const child = spawnSupervised({
        executable: legacyExecutable!,
        args: ["serve", "--hostname", "127.0.0.1", "--port", "0"],
        cwd: directory,
        environment: { ...environment, OPENCODE_SERVER_PASSWORD: password },
        signal: deadline,
        maxOutputBytes: 64 * 1024,
      });
      let sessionId: string;
      const stdout = createInterface({ input: child.child.stdout });
      try {
        const port = new Deferred<URL>();
        stdout.on("line", (line) => {
          const address = /listening on (http:\/\/127\.0\.0\.1:\d+)/u.exec(line)?.[1];
          if (address) port.resolve(new URL(address));
        });
        const baseUrl = await Promise.race([
          port.promise,
          child.exited.then((exit) => {
            throw new Error(`Legacy OpenCode exited (${exit.code})`);
          }),
        ]);
        const connection = { baseUrl, password, signal: deadline };
        expect(await requestJson(connection, "GET", "/global/health")).toMatchObject({
          version: "1.18.32",
        });
        sessionId = z.object({ id: z.string() }).parse(
          await requestJson(connection, "POST", "/session", {
            body: {},
            headerTimeoutMs: 45_000,
            timeoutMs: 45_000,
          }),
        ).id;
        await requestJson(connection, "POST", `/session/${sessionId}/message`, {
          body: {
            model: { providerID: model.providerID, modelID: model.id },
            parts: [{ type: "text", text: "LEGACY_TOOL" }],
          },
          headerTimeoutMs: 45_000,
          timeoutMs: 45_000,
        });
        expect(
          JSON.stringify(await requestJson(connection, "GET", `/session/${sessionId}/message`)),
        ).toContain("legacy-tool-result");
      } finally {
        stdout.close();
        await child.terminate(5_000);
      }
      const providerState: HarnessSessionContext["providerState"] = {
        continuationKey: directory,
        kind: "isolated",
        privateStateRoot: directory,
        providerHomeDirectory: directory,
        store: { directory: join(directory, "store"), id: "migration-fixture" },
      };
      await migrateOpencodeAuthFile(providerState);
      await expect(stat(join(dataHome, "opencode", "auth.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await writeOpencodeConfigurationFile(configHome, {
        ...opencodeInspectionConfiguration({
          baseUrl: provider.baseUrl,
          providerId: model.providerID,
          sourceId: "openai-compatible",
          modelId: model.id,
          modelContextWindow: 16_384,
        }),
        model: "opensteer/fixture-chat",
      });
      server = await OpencodeServer.start({
        executable: shippedOpencode(),
        environment,
        configHome,
        dataHome,
        cacheHome,
        stateHome,
        disableModelsFetch: true,
        workingDirectory: directory,
        signal: deadline,
      });
      const api = server.api(directory);
      await syncCredentials(api, providerState, (secret) => server?.secrets.push(secret));
      expect(await api.credentials()).toContainEqual(
        expect.objectContaining({
          integrationID: model.providerID,
          active: true,
          value: { type: "key", key },
        }),
      );
      await waitForCatalog(api, model, deadline);
      expect((await api.session(sessionId)).id).toBe(sessionId);
      const migrated = await api.messages(sessionId);
      expect(migrated.data).toContainEqual(
        expect.objectContaining({ type: "user", text: "LEGACY_TOOL" }),
      );
      expect(migrated.data.flatMap((message) => message.content ?? [])).toContainEqual(
        expect.objectContaining({ type: "tool" }),
      );
      const id = "msg_fixture_migrated";
      const resumed = () => api.prompt(sessionId, { id, text: "Continue after migration." });
      await resumed();
      await vi.waitFor(
        async () => {
          expect((await api.messages(sessionId)).data[0]).toMatchObject({
            type: "idle",
            outcome: "succeeded",
          });
        },
        { timeout: 15_000 },
      );
      await resumed();
      await vi.waitFor(
        async () => {
          const { data } = await api.messages(sessionId);
          expect(data.filter((message) => message.id === id)).toHaveLength(1);
          expect(data.filter((message) => message.type === "idle")).toHaveLength(2);
        },
        { timeout: 15_000 },
      );
      expect(JSON.stringify(migrated.data)).toContain("legacy-tool-result");
      expect(
        provider.requests.some((request) => {
          const messages = JSON.stringify(request.chat.messages);
          return messages.includes("Continue after migration.") && messages.includes("LEGACY_TOOL");
        }),
      ).toBe(true);
    } finally {
      await server?.stop();
      provider.server.closeAllConnections();
      provider.server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  90_000,
);
