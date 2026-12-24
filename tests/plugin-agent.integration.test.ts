import { AccessAsk } from "../apps/host/src/access/access-ask.js";
import { RequestHold } from "../apps/host/src/mcp/request-hold.js";
import { pluginCommands } from "./plugin-command.test-support.js";
import type { CommandRequestService } from "../apps/host/src/commands/requests.js";
import { discoverHandler } from "../apps/host/src/mcp/handlers/discover.js";
import { localToolPath } from "../apps/host/src/plugins/provider-names.js";
import {
  installPersonalMutationHooks,
  type PersonalCommitReaction,
} from "../packages/database/src/personal-mutation.js";
import { beforeAll, afterAll, afterEach, test, expect, vi } from "vitest";
import { mkdtemp, realpath, rm, mkdir, writeFile, readFile, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { z } from "zod";
import {
  everythingAgentGrant,
  hiddenTargetMessage,
  createId,
  RequestIdSchema,
  AgentOperationIdSchema,
  agentOperationHoldMs,
  requestOperationCallsMaxLength,
  type PluginAccountAccess,
  type ToolScope,
  type AgentGrant,
  type ThreadAccessMode,
  type RequestId,
} from "../packages/core/src/index.js";
import {
  createDatabase,
  OpensteerStore,
  PluginAgentStore,
  setPluginRule,
  PluginStore,
  type PluginExecutionRecord,
  TriggerStore,
  AgentConnectionStore,
  recordWorkflowStart,
  settleOrphanedAgentOperations,
} from "../packages/database/src/index.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import { seedPersonalFixture } from "../packages/database/src/personal-fixture.test-support.js";
import {
  recordPluginAuthor,
  savePluginRule,
} from "../packages/database/src/plugin-agent-store.test-support.js";
import { seedRetainedPackage } from "../packages/database/src/plugin-publication.test-support.js";
import { traceQueries } from "../apps/host/src/runtime/trace-queries.test-support.js";
import { jsonValue } from "../packages/database/src/store-primitives.js";
import {
  createPersonalRunFixturePort,
  startPersonalQueuedRunFixture,
} from "../packages/database/src/personal-run-fixture.test-support.js";
import { AgentHomeFiles } from "../apps/host/src/threads/agent-home-files.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "../apps/host/src/threads/home-files.test-support.js";
import { withFolderPluginPackage } from "../apps/host/src/plugins/folder-plugin-package.js";
import {
  choosePlugin,
  EngineHome,
  sandboxHome,
} from "../apps/host/src/plugins/plugin-publish.test-support.js";
import type { SandboxPublication } from "../apps/host/src/plugins/engine-protocol.js";
import { PluginOwnerApi } from "../apps/host/src/plugins/plugin-owner-api.js";
import { PluginService } from "../apps/host/src/plugins/plugin-service.js";
import { PluginCatalog } from "../apps/host/src/plugins/plugin-catalog.js";
import { CatalogFeed } from "@opensteer/plugin-engine-catalog/feed";
import { hasUnfinishedPluginWorkflows } from "../apps/host/src/plugins/engine-storage.js";
import * as engineProcess from "../apps/host/src/plugins/engine-process.js";
import { PluginAuthority } from "../apps/host/src/plugins/plugin-authority.js";
import { AgentWorkService } from "../apps/host/src/agent-work/agent-work-service.js";
import {
  PluginExecutions,
  pluginInterruptedReason,
} from "../apps/host/src/plugins/plugin-executions.js";
import { PluginToolHandlers } from "../apps/host/src/mcp/handlers/plugins.js";
import type { ToolCall } from "../apps/host/src/mcp/handlers/index.js";
import { OpensteerMcpService } from "../apps/host/src/mcp/opensteer-mcp-service.js";
import { pluginSourceFiles, exportPluginSource } from "../apps/host/src/plugins/plugin-source.js";
import type { AgentCaller, RunCaller } from "../apps/host/src/mcp/agent-caller.js";
import { fixtureConnectionCaller } from "./connection-caller.test-support.js";
import { pluginAccessView } from "../apps/host/src/access/plugin-access-view.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";
import { continuationMessage } from "../apps/host/src/agents/continuation-service.js";
import { pendingEvent } from "../packages/database/src/store.integration.test-support.js";
import { ContinuationService } from "../apps/host/src/agents/continuation-service.js";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { NativeFsHelper } from "@opensteer/shared/files/native-fs-helper";

const deadline = <T>(promise: Promise<T>, message: string, ms = 15000) =>
  withTimeout(promise, ms, { timeoutError: () => new Error(message) });
/**
 * How long a plugin's open question waits for its answer and resumption. Long enough that a
 * handoff to a later Run (the person answers, the task wakes, a new Run resumes) fits on a loaded
 * machine; the expiry test waits it out.
 */
const interactionTtlMs = 10_000;
const ownerContext = { caller: "personal", mode: "automatic" as const };
let directory: string;
let databaseUrl: string;
let database: ReturnType<typeof createDatabase>;
let store: OpensteerStore;
let records: PluginAgentStore;
let authority: PluginAuthority;
let service: PluginService;
let executions: PluginExecutions;
let handlers: PluginToolHandlers;
let commandRequests: CommandRequestService;
let agentWork: AgentWorkService;
let mcp: OpensteerMcpService;
let registry: Awaited<ReturnType<typeof pluginFixtureRegistry>>;
let personal: Awaited<ReturnType<typeof seedPersonalFixture>>;
let plugin: string;
let homeFiles: AgentHomeFiles;
let home: EngineHome;
const events = new EventEmitter();
const errors: unknown[] = [];
const enginePhases: string[] = [];
let effects = 0;
let effectObserved: (() => void) | undefined;
let discoveryWrites: Array<{ path: string; method: string }> = [];
let waitingForPlugin: (() => void) | undefined;
let hostingMacStopped = false;
let holdWorkflowStep: ((respond: () => void) => void) | undefined;
let workStop: Promise<void> | undefined;
let exportWait: (() => Promise<void>) | undefined;
let current: AgentCaller;
let authorizationWait:
  | ((
      input: import("../apps/host/src/plugins/engine-protocol.js").PluginAuthorization,
    ) => Promise<void>)
  | undefined;
// Independent tasks share this Home's ready native harness, just as they do in the app.
let parentTask: RunCaller["thread"];

async function run(
  mode: ThreadAccessMode = "approval-required",
  child = false,
): Promise<RunCaller> {
  const port = createPersonalRunFixturePort(store);
  const { thread: task } = await store.createThread({
    createdBy: personal.userId,
    environmentId: parentTask.environmentId,
    harnessInstanceId: parentTask.harnessInstanceId,
    modelSelection: parentTask.modelSelection,
    accessMode: mode,
    ...(child ? { parentThreadId: parentTask.id } : {}),
    idempotencyKey: randomUUID(),
    title: "Use plugins",
  });
  const started = await port.startTask(task.id, "Use plugins");
  const claims = await store.runCapabilityScope(started.run.id);
  if (!claims) throw new Error("Run fixture has no scope");
  const thread = await store.getThreadForOwner(task.id, personal.userId);
  if (!thread) throw new Error("Run fixture has no task");
  const caller: RunCaller = {
    kind: "run",
    key: `run:${started.run.id}`,
    userId: personal.userId,
    accessMode: mode,
    thread,
    claims: {
      ...claims,
      aud: "opensteer-run-tools",
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      iss: "opensteer-host",
      jti: randomUUID(),
    },
  };
  return caller;
}
const record = z.record(z.string(), z.unknown());
/** A workflow an agent started through the command door: its run's id is the result's. */
const doorWorkflowRun = z
  .object({ status: z.literal("done"), result: z.object({ runId: z.string() }) })
  .transform(({ result }) => ({ id: result.runId }));

async function call(
  caller: AgentCaller,
  name: string,
  input: unknown,
  held = false,
  operationKey: string = randomUUID(),
) {
  current = caller;
  const result = held
    ? await mcp.callToolResult("token", name, input, {
        operationKey,
        caller,
        longRequestHold: false,
      })
    : await mcp.callTool("token", name, input, { operationKey, caller });
  return record.parse(held ? record.parse(result).structuredContent : result);
}
async function expectRemoved(caller: AgentCaller, name: string, input: unknown) {
  const unknown = await call(caller, "unknown_fixture_tool", input, true);
  const removed = await call(caller, name, input, true);
  expect(JSON.stringify(removed)).toBe(JSON.stringify(unknown));
  expect(removed).toMatchObject({ error: { code: "not_found" } });
}

async function discoverDocument(caller: AgentCaller, slug: string, name: string) {
  const listing = await call(caller, "discover", { id: localToolPath(slug) });
  return z
    .array(
      z.object({
        id: z.string(),
        kind: z.string(),
        name: z.string(),
        revision: z.string().optional(),
      }),
    )
    .parse(listing.items)
    .find((item) => item.kind === "document" && item.name === name);
}

async function pendingRequest(caller: RunCaller) {
  return vi.waitFor(
    async () => {
      const row = await database
        .selectFrom("requests")
        .select("id")
        .where("originatingRunId", "=", caller.claims.runId)
        .where("status", "=", "pending")
        .executeTakeFirst();
      expect(row, "Plugin did not open its Request").toBeDefined();
      return (await store.requests.get(row!.id))!;
    },
    { timeout: 12000 },
  );
}
async function answer(
  id: RequestId,
  accept = true,
  content?: Record<string, z.infer<ReturnType<typeof z.json>>>,
) {
  const request = await store.requests.get(id);
  return executions.respond({
    requestId: id,
    expectedRevision: (await store.requests.revision(id))!,
    resolvedBy: personal.userId,
    response:
      request?.kind === "plugin.approval"
        ? { kind: "choice", optionId: accept ? "accept" : "decline" }
        : {
            kind: "external",
            value: { action: accept ? "accept" : "decline", ...(content ? { content } : {}) },
          },
  });
}
function createPluginService(dataDirectory = directory) {
  return new PluginService({
    limits: { interactionTtlMs },
    databaseUrl,
    dataDirectory,
    owner: "personal",
    credentialKey: new Uint8Array(32).fill(2),
    origin: "https://fixture.invalid",
    npmRegistry: registry.origin,
    selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
    processEntry: new URL("../apps/host/dist/plugin-engine.js", import.meta.url),
    bridge: new URL("../apps/host/dist/plugin-engine-bridge.json", import.meta.url).pathname,
    authorize: async (input, signal) => {
      const result = await authority.authorize(input, signal);
      await authorizationWait?.(input);
      return result;
    },
    onExecution: (e) => executions?.report(e),
    purgeAccountData: (plugins) => executions.purgeAccountData(personal.userId, plugins),
    scrubRemovedWorkspacePlugin: (plugin) => executions.scrubRemovedWorkspacePlugin(plugin),
    onDiagnostic: (phase) => enginePhases.push(phase),
    onState: (s) => events.emit(s.status),
  });
}

function createPluginAuthority() {
  return new PluginAuthority({
    store,
    settings: records,
    owner: async () => personal.userId,
    // Like the Host, wait for the execution report before checking its authority.
    beforeAuthorize: () => executions.settled(),
    computerStopped: () => hostingMacStopped,
    // As the Host wires it, a program's own tool call can ask the person.
    access: () => new AccessAsk(store.database, () => commandRequests),
  });
}

function createPluginExecutions(service: PluginService) {
  return new PluginExecutions({
    service,
    store,
    records,
    authority,
    onError: (e) => errors.push(e),
  });
}

/**
 * The registry's side of the agent's plugin list: every plugin here is one the engine runs, so
 * an agent's removal goes through the engine and version numbers map to the engine's versions.
 */
function pluginOwnerApi() {
  return new PluginOwnerApi({
    service,
    ...sandboxHome({
      database,
      service,
      agentHome: async () => personal.agentHome,
      catalogUrl: `${registry.origin}/catalog`,
      cancelPlugin: (owner, plugin) => executions.cancelPlugin(owner, plugin),
    }),
    settings: records,
    assertOwner: async () => {},
    accountLinked: async () => {},
    cancelPlugin: (owner, plugin, reason) => executions.cancelPlugin(owner, plugin, reason),
    changed: () => {},
    recordWorkflowStart: (owner, subject, pluginId, key) =>
      recordWorkflowStart(database, owner, subject, pluginId, key),
  });
}

function ownerCommandContext(): Parameters<PluginOwnerApi["command"]>[1] {
  return {
    session: {
      id: createId("authSession"),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      absoluteExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      user: {
        id: personal.userId,
        displayName: "Person",
        email: "fixture@example.test",
        emailVerified: true,
        disabledAt: null,
        image: null,
      },
    },
    headers: {},
    requestId: "fixture",
    requestUrl: "/",
    signal: new AbortController().signal,
    surface: "canonical",
    setHeader: () => {},
  };
}

function pluginOwner() {
  const api = pluginOwnerApi();
  return {
    agentInventory: api.agentInventory.bind(api),
    engineVersion: api.engineVersion.bind(api),
  };
}

function createPluginMcp(pluginService = service) {
  const { tools: commands, requests } = pluginCommands(
    store,
    (): PluginToolHandlers => pluginHandlers,
    pluginOwnerApi(),
  );
  const pluginHandlers: PluginToolHandlers = new PluginToolHandlers({
    access: () => new AccessAsk(store.database, () => requests),
    changed: () => void requests.actions.observePlugins().catch((error) => errors.push(error)),
    agentWork: () => agentWork,
    command: (call) => commands.opensteer_command(call),
    service: pluginService,
    authority,
    executions,
    store,
    settings: records,
    owner: () => pluginOwner(),
    catalog: new PluginCatalog(new CatalogFeed({ url: `${registry.origin}/catalog` }), []),
    exportFiles: async (_c, d, f, authorize, signal) => {
      await exportWait?.();
      return exportPluginSource(homeFiles, d, f.files, authorize, signal);
    },
  });
  if (pluginService === service) {
    handlers = pluginHandlers;
    commandRequests = requests;
  }
  const lookups = {
    ...pluginHandlers.handlers(),
    // As agentToolHandlers routes it: a plugin-account ask goes to the plugin domain.
    access_request: (c: ToolCall<"access_request">) => {
      const { ask } = c.input;
      if (ask.kind !== "plugin-account") throw new Error("Only plugin-account asks are wired here");
      return pluginHandlers.requestAccount(c, ask);
    },
    opensteer_plugin_activate: (c: ToolCall<"opensteer_plugin_activate">) =>
      commands.opensteer_command({
        ...c,
        input: { command: { type: "plugins.version.activate", ...c.input } },
      }),
  };
  const discover = discoverHandler(lookups, {
    tabs: { project: async () => ({ tabs: [], layout: { revision: 0, items: [] } }) },
  });
  return new OpensteerMcpService({
    callers: { authenticate: async () => current },
    store,
    handlers: {
      ...lookups,
      opensteer_command: (c) => commands.opensteer_command(c),
      opensteer_state: (c) => commands.opensteer_state(c),
      discover: (c) => {
        if (c.caller.kind !== "connection") throw new Error("Expected a connection");
        return discover({ ...c, caller: c.caller });
      },
    },
    pluginExecutions: executions,
  });
}

beforeAll(async () => {
  const clone = await cloneTestDatabase("host");
  databaseUrl = clone.url;
  database = createDatabase({ connectionString: databaseUrl });
  directory = await realpath(await mkdtemp(join(tmpdir(), "opensteer-plugin-agent-")));
  personal = await seedPersonalFixture(database, directory);
  store = new OpensteerStore(database);
  parentTask = (
    await createPersonalRunFixturePort(store).createTask({
      ownerId: personal.userId,
      suffix: "plugin-test",
    })
  ).thread;
  records = new PluginAgentStore(database);
  authority = createPluginAuthority();
  registry = await pluginFixtureRegistry(
    () => waitingForPlugin?.(),
    pluginFixtureFiles(1),
    (request, response) => {
      if (request.url === "/workflow-stop-hold" && holdWorkflowStep) {
        holdWorkflowStep(() => response.end("released"));
        return true;
      }
      if (request.url?.startsWith("/workflow-stop-")) {
        response.end("ok");
        return true;
      }
      if (request.url?.startsWith("/discover-")) {
        discoveryWrites.push({ path: request.url, method: request.method ?? "" });
        response.end("ok");
        return true;
      }
      if (request.url !== "/effect") return false;
      effects++;
      if (effectObserved) effectObserved();
      else response.end("ok");
      return true;
    },
  );
  homeFiles = new AgentHomeFiles({
    agentHome: async () => personal.agentHome,
    transport: createInProcessHomeFilesTransport({
      agentHomePath: personal.agentHome.path,
      runnerId: personal.runnerId,
      helperBinary: testNativeFsHelperBinary,
    }).transport,
  });
  service = createPluginService();
  await ownTestDatabaseProducer(clone.url, async () => ({ close: () => service.close() }));
  executions = createPluginExecutions(service);
  installPersonalMutationHooks(database, {
    wake: () => {},
    suspend: () => ({ committed() {}, rolledBack() {} }),
    onFailure: (error) => errors.push(error),
    react: (reaction) => {
      if (
        reaction.type === "requestChanged" ||
        reaction.type === "runChanged" ||
        reaction.type === "runFinished"
      ) {
        events.emit(reaction.type, reaction);
        executions.observe(reaction);
      }
    },
  });
  await executions.recover();
  await deadline(service.start(), "Plugin engine did not start").catch((cause: unknown) => {
    throw new Error(
      `Plugin engine did not start: ${JSON.stringify({ state: service.state(), phases: enginePhases })}`,
      { cause },
    );
  });
  const files = pluginFixtureFiles(1).map((file) =>
    file.path === "index.ts"
      ? {
          ...file,
          content: file.content
            .replace("number }", "number, userInterval, workflow }")
            .replace(
              "async (_ctx, { amount }) => amount + 1),\n  wait:",
              'async (ctx, { amount }) => { await ctx.fetch("https://api.fixture.invalid/effect"); return amount + 1; }),\n  wait:',
            )
            .replace(
              "export default defineApp",
              'const periodic = mutation({ input: object({}) }, async () => "ran"); export default defineApp',
            )
            .replace("tools: router({", "tools: router({ periodic,")
            .replace(
              "}) });",
              ' }), schedules: { periodic: userInterval({minutes:1}, periodic, {}) }, workflows: { quick: workflow({input:object({})}, async () => "done") } });',
            )
            .replace(
              "  wait: query",
              `  unmarked: mutation({ input: object({ amount: number() }) }, async (ctx, { amount }) => {await ctx.fetch("https://api.fixture.invalid/effect"); return amount + 10;}),
  input: query({ input: object({ label: string() }) }, async (ctx, { label }) => ({ label, response: await ctx.elicit({ mode: "form", message: "Name it", requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } }) })),
  workspace_input: query({ input: object({ label: string() }) }, async (ctx, { label }) => ctx.elicit({
    mode: "form",
    message: "**Review** " + label + "\\n\\nCalendar: primary",
    _meta: { "opensteer/mcp": { server: "Google Calendar", hostname: "calendarmcp.googleapis.com", tool: "create_event", arguments: { label } } },
    requestedSchema: { type: "object", properties: { approval_choice: { type: "string",
      enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
      enumNames: ["Allow once", "Always allow this tool", "Don't allow"] } }, required: ["approval_choice"] }
  })),
  wait: query`,
            ),
        }
      : file,
  );
  home = new EngineHome(database, personal.userId);
  const installed = await service.install(
    { kind: "files", name: "Fixture", files, publication: await home.publication("Fixture") },
    ownerContext,
  );
  if (installed.status !== "installed")
    throw new Error("Fixture did not install: " + JSON.stringify(installed));
  plugin = installed.plugin.id;
  await recordPluginAuthor(database, personal.userId, plugin, installed.version.id, "agent");
  agentWork = new AgentWorkService({
    store,
    holdMs: 0,
    closeBinding(bindingId) {
      workStop = executions.stopForBinding(bindingId).catch((error: unknown) => {
        errors.push(error);
      });
    },
  });
  mcp = createPluginMcp();
}, 60000);
afterEach(async () => {
  await savePluginRule(database, personal.userId, plugin, "allow");
  await executions.settled();
  expect(errors.splice(0)).toEqual([]);
});
afterAll(async () => {
  agentWork?.shutdown();
  await agentWork?.drain();
  homeFiles?.close();
  await mcp?.close();
  await executions?.close();
  await service?.close();
  await registry?.close();
  await database?.destroy();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("reads a 25-plugin page in constant statements and lists installed sandboxes while idle", async () => {
  const caller = await run("full-access");
  const list = async () => {
    const statements: string[] = [];
    const trace = traceQueries((statement) => statements.push(statement));
    try {
      const result = await call(caller, "opensteer_plugin_list", { query: "Fixture" });
      return { result, statements };
    } finally {
      trace.mockRestore();
    }
  };
  const single = await list();
  expect(single.result.plugins).toEqual([expect.objectContaining({ id: plugin, versionCount: 1 })]);
  const ids = Array.from({ length: 24 }, (_, index) => `list-budget-${index}`);
  try {
    for (const id of ids) {
      await seedRetainedPackage(database, {
        ownerId: personal.userId,
        id,
        name: `Fixture ${id}`,
        digest: "a".repeat(64),
      });
    }
    const full = await list();
    expect(full.result.plugins).toHaveLength(25);
    expect.soft(full.statements).toHaveLength(single.statements.length);
    const idleService = createPluginService(join(directory, "idle-list"));
    await idleService.start();
    const idleMcp = createPluginMcp(idleService);
    try {
      const idle = idleService.state();
      expect(idle.status).toBe("idle");
      const listed = await idleMcp.callTool(
        "token",
        "opensteer_plugin_list",
        { pluginId: plugin },
        { caller, operationKey: randomUUID() },
      );
      expect(listed).toMatchObject({
        plugins: [expect.objectContaining({ id: plugin, versionCount: 1, details: "load on use" })],
      });
      expect(idleService.state()).toEqual(idle);
    } finally {
      await idleMcp.close();
      await idleService.close();
    }
  } finally {
    await database.deleteFrom("plugins").where("id", "in", ids).execute();
  }
});

async function program(
  kind: "trigger" | "watch",
  mode: ThreadAccessMode = "approval-required",
): Promise<AgentCaller> {
  const owner = await run(mode);
  const triggers = new TriggerStore(database);
  const created = await triggers.create({
    actorThreadId: null,
    anchorThreadId: owner.thread.id,
    createdBy: personal.userId,
    idempotencyKey: randomUUID(),
    name: kind,
    source:
      kind === "watch"
        ? { kind: "watch" }
        : {
            kind: "schedule",
            schedule: { kind: "cron", expression: "0 0 * * *", timezone: "UTC" },
          },
    script: {
      interpreter: null,
      text: kind === "watch" ? "await new Promise(()=>{});" : "console.log('ok');",
    },
  });
  const common = {
    kind: "program" as const,
    userId: personal.userId,
    accessMode: owner.accessMode,
    anchor: owner.thread,
  };
  const token = {
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
    iss: "opensteer-host" as const,
    jti: randomUUID(),
  };
  if (kind === "trigger") {
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: personal.userId,
      triggerId: created.trigger.id,
      idempotencyKey: randomUUID(),
    });
    await store.claimCommand(occurrence.commandId, "plugin-test");
    const started = await triggers.startExecution({
      commandId: occurrence.commandId,
      runnerBootId: "fixture-boot",
      runnerId: personal.runnerId,
    });
    return {
      ...common,
      key: `trigger:${occurrence.id}`,
      program: {
        ...token,
        kind: "trigger",
        aud: "opensteer-trigger-control",
        environmentId: personal.environmentId,
        executionGeneration: started.executionGeneration,
        occurrenceId: occurrence.id,
        requestedBy: personal.userId,
        runnerBootId: "fixture-boot",
        runnerId: personal.runnerId,
        threadId: owner.thread.id,
      },
    };
  }
  const reconciled = await triggers.reconcileWatchesForRunner({
    environmentId: personal.environmentId,
    leaseExpiresAt: new Date(Date.now() + 60000),
    runnerBootId: "fixture-boot",
    runnerConnectionGeneration: 1,
    runnerId: personal.runnerId,
  });
  const activation = reconciled.activations.find(
    (a) => a.activation.triggerId === created.trigger.id,
  )!.activation;
  await triggers.applyWatchStatus({
    activationId: activation.id,
    executionGeneration: activation.executionGeneration,
    healthySince: new Date(),
    lastError: null,
    lastExitCode: null,
    observed: "running",
    restartCount: 0,
    runnerBootId: "fixture-boot",
    runnerConnectionGeneration: 1,
    runnerId: personal.runnerId,
    stderrTail: "",
    stdoutTail: "",
  });
  return {
    ...common,
    key: `watch:${activation.id}`,
    program: {
      ...token,
      kind: "watch",
      aud: "opensteer-watch-control",
      activationId: activation.id,
      anchorThreadId: owner.thread.id,
      createdBy: personal.userId,
      environmentId: personal.environmentId,
      executionGeneration: activation.executionGeneration,
      revisionId: created.revision.id,
      triggerId: created.trigger.id,
    },
  };
}

test.each(["trigger", "watch"] as const)(
  "%s programs discover/call/execute and resume pending, but cannot manage or request accounts",
  async (kind) => {
    const caller = await program(kind);
    expect(await call(caller, "plugin_search", { namespace: "fixture" })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ path: "tools.fixture.read" })]),
    });
    expect(await call(caller, "plugin_describe", { paths: ["tools.fixture.read"] })).toMatchObject({
      items: [expect.objectContaining({ path: "tools.fixture.read" })],
    });
    expect(
      await call(caller, "plugin_execute", {
        code: "return await tools.fixture.read({amount:3});",
      }),
    ).toMatchObject({ status: "completed", result: { execution: { value: 4 } } });
    const pending = await call(
      caller,
      "plugin_call",
      { calls: { path: "tools.fixture.reviewed", input: { amount: 4 } } },
      true,
    );
    expect(pending.status).toBe("pending");
    await answer(z.custom<RequestId>().parse(pending.requestId));
    expect(await call(caller, "plugin_resume", { executionId: pending.executionId })).toMatchObject(
      { status: "completed" },
    );
    expect(await call(caller, "opensteer_plugin_list", {})).toHaveProperty("plugins");
    for (const [name, input] of [
      ["opensteer_plugin_install", { source: { kind: "catalog", catalogId: "fixture" } }],
      [
        "access_request",
        {
          ask: { kind: "plugin-account", pluginId: plugin, requirement: "service", scope: "user" },
          reason: "Read",
        },
      ],
    ] as const)
      await expect(call(caller, name, input)).rejects.toThrow();
  },
);

async function connect(
  mode: ThreadAccessMode,
  access: "read" | "read-write" | "everything",
  pluginId = plugin,
  tasks = false,
  accounts?: PluginAccountAccess,
  tools?: string[],
) {
  const connections = new AgentConnectionStore(database);
  const grant: AgentGrant =
    access === "everything"
      ? { scope: "everything" }
      : {
          scope: "selected",
          tasks,
          resources: [
            {
              kind: "plugin",
              target: { kind: "installed", pluginId },
              access,
              ...(accounts ? { accounts } : {}),
              ...(tools ? { tools } : {}),
            },
          ],
        };
  const connection = await connections.create({
    userId: personal.userId,
    label: "External",
    clientName: "Fixture",
    accessMode: mode,
    resource: "http://127.0.0.1/mcp",
    expiresAt: new Date(Date.now() + 60000),
    grant,
  });
  await connections.connect(connection.id, { accessHash: randomUUID() });
  return fixtureConnectionCaller(connection);
}

async function connectedRun(
  connection: Awaited<ReturnType<typeof connect>>,
  mode: ThreadAccessMode = "full-access",
) {
  const started = await run(mode, true);
  await database
    .updateTable("runs")
    .set({ connectionId: connection.connectionId })
    .where("id", "=", started.claims.runId)
    .execute();
  const live = await store.admitExecution({
    ownerUserId: started.userId,
    subject: { kind: "binding", bindingId: started.key },
  });
  return { ...started, agentConnection: live.agentConnection! };
}

const readCall = { calls: { path: "tools.fixture.read", input: { amount: 1 } } };
const writeCall = { calls: { path: "tools.fixture.reviewed", input: { amount: 7 } } };

const ruleFor = (
  pluginId: string,
  rule: "allow" | "refuse" | "ask",
  tools: ToolScope,
  accountId?: string,
) =>
  setPluginRule(
    database,
    {
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: {
        kind: "plugin",
        pluginId,
        source: accountId ? { kind: "account", accountId } : { kind: "plugin" },
        rule,
        tools,
      },
    },
    { ownerUserId: personal.userId },
  );

// Each combination gets fresh runs. Their execution bindings expire after one minute.
for (const decision of ["allow", "ask", "refuse"] as const)
  for (const tools of [
    { kind: "all" },
    { kind: "readOnly" },
    { kind: "selected", names: ["periodic"] },
  ] satisfies ToolScope[])
    test(`search, describe, calls and programs use the same plugin and agent tools (${decision}, ${tools.kind})`, async () => {
      const readers = await connectedRun(
        await connect("full-access", "read", plugin, true, undefined, ["read", "periodic"]),
      );
      const writers = await connectedRun(
        await connect("full-access", "read-write", plugin, true, undefined, ["periodic"]),
      );
      const all = await run("full-access");
      try {
        await ruleFor(plugin, decision, tools);
        for (const caller of [all, readers, writers]) {
          const paths = ["tools.fixture.read", "tools.fixture.periodic"];
          const lists = [
            await call(caller, "plugin_search", { namespace: "fixture" }),
            await call(caller, "plugin_describe", { paths }, true),
          ];
          for (const path of paths) {
            const read = path.endsWith(".read");
            const given = caller === all || (caller === readers ? read : !read);
            const allowed =
              given &&
              decision === "allow" &&
              (read ? tools.kind !== "selected" : tools.kind !== "readOnly");
            const detail = {
              decision,
              tools,
              caller: caller === all ? "all" : caller === readers ? "reader" : "writer",
              path,
            };
            for (const listing of lists) {
              const row = (
                listing.items as { path: string; blocked?: unknown }[] | undefined
              )?.find((row) => row.path === path);
              const blocked = (listing.namespaces as { blocked?: unknown }[] | undefined)?.[0]
                ?.blocked;
              expect(
                !!row && !row.blocked && !blocked,
                JSON.stringify({ ...detail, listing }),
              ).toBe(allowed);
            }
            const input = read ? { amount: 10 } : {};
            const direct = await call(caller, "plugin_call", { calls: { path, input } }, true);
            const program = await call(
              caller,
              "plugin_execute",
              { code: `return await ${path}(${JSON.stringify(input)});` },
              true,
            );
            const value = read ? 11 : "ran";
            for (const result of [direct, program]) {
              expect(
                JSON.stringify(result).includes(`"value":${JSON.stringify(value)}`),
                JSON.stringify({ ...detail, result }),
              ).toBe(allowed);
            }
          }
          await store.assertActiveGrant(caller.claims);
        }
      } finally {
        await ruleFor(plugin, "allow", { kind: "all" });
      }
    }, 60_000);

// A program meets the person's rule at each tool call it makes, as plugin_call does before it starts.
test("a program's own tool call asks, refuses or runs by the plugin's rule, for every caller", async () => {
  const callers = {
    task: () => run("full-access"),
    child: () => run("full-access", true),
    automation: () => program("trigger", "full-access"),
  };
  const asks = async () =>
    (await store.requests.waitingOnUserPage({ userId: personal.userId, limit: 50 })).requests
      .map((row) => row.request.command)
      .filter((part) => part?.type === "access.set");
  try {
    for (const decision of ["allow", "ask", "refuse"] as const)
      for (const [name, caller] of Object.entries(callers)) {
        await ruleFor(plugin, decision, { kind: "all" });
        const result = await call(
          await caller(),
          "plugin_execute",
          { code: "return await tools.fixture.read({amount: 1});" },
          true,
        );
        const detail = JSON.stringify({ decision, name, result }).slice(0, 800);
        expect(JSON.stringify(result).includes('"value":2'), detail).toBe(decision === "allow");
        // Nobody watches an automation's own program, so it is refused instead, and told so.
        const alone = name === "automation";
        expect(await asks(), detail).toHaveLength(decision === "ask" && !alone ? 1 : 0);
        expect(JSON.stringify(result).includes("nobody is there to ask"), detail).toBe(
          decision === "ask" && alone,
        );
        // Settings answering Allow settles the waiting card.
        await ruleFor(plugin, "allow", { kind: "all" });
        expect(await asks(), detail).toEqual([]);
      }
  } finally {
    await ruleFor(plugin, "allow", { kind: "all" });
  }
}, 120_000);

test("renaming a query never adds it to a specific selection", async ({ onTestFinished }) => {
  const name = "Renamed";
  const first = await service.install(
    {
      kind: "files",
      files: pluginFixtureFiles(1),
      name,
      publication: await home.publication(name),
    },
    ownerContext,
  );
  if (first.status !== "installed") throw new Error("Install failed");
  const { id, slug } = first.plugin;
  onTestFinished(async () => {
    await service.remove({ plugin: id }, ownerContext);
  });
  await ruleFor(id, "allow", { kind: "selected", names: ["read"] });
  const files = pluginFixtureFiles(2).map((file) =>
    file.path === "index.ts"
      ? { ...file, content: file.content.replace("read: query", "renamed: query") }
      : file,
  );
  const second = await service.install(
    { kind: "files", files, publication: await home.publication(name, id) },
    ownerContext,
  );
  expect(second.status).toBe("installed");
  const caller = await run("full-access");
  const renamed = () =>
    call(
      caller,
      "plugin_call",
      { calls: { path: `tools.${slug}.renamed`, input: { amount: 50 } } },
      true,
    );
  expect(JSON.stringify(await renamed())).not.toContain('"value":52');
  for (const kind of ["readOnly", "all"] as const) {
    await ruleFor(id, "allow", { kind });
    expect(JSON.stringify(await renamed())).toContain('"value":52');
  }
}, 60000);

test("a narrower tool list stops the next dispatch and hides saved results, including a suspended invocation", async () => {
  const caller = await run("full-access");
  const suspended = await run();
  const saved = await call(caller, "plugin_call", readCall);
  const pending = await call(suspended, "plugin_call", writeCall);
  await answer(RequestIdSchema.parse(pending.requestId));
  const before = effects;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  authorizationWait = async (input) => {
    if (input.operation === "callTool" && input.tool === "periodic") {
      entered.resolve();
      await release.promise;
    }
  };
  const work = call(
    caller,
    "plugin_execute",
    { code: "await tools.fixture.read({amount:1}); return await tools.fixture.periodic({});" },
    true,
  );
  try {
    await deadline(entered.promise, "The second call did not reach the engine");
    await ruleFor(plugin, "allow", { kind: "selected", names: ["wait"] });
    release.resolve();
    expect(JSON.stringify(await work)).not.toContain('"ran"');
    expect(
      await call(caller, "plugin_resume", { executionId: saved.executionId }),
    ).not.toHaveProperty("result");
    const resumed = await call(
      suspended,
      "plugin_resume",
      { executionId: pending.executionId },
      true,
    );
    expect(JSON.stringify(resumed)).not.toContain('"value":8');
    expect(effects).toBe(before);
  } finally {
    release.resolve();
    authorizationWait = undefined;
    await ruleFor(plugin, "allow", { kind: "all" });
  }
}, 60_000);

test("a Run reads hidden and missing plugins alike", async () => {
  const uninstalled = "app_uninstalled";
  const connection = await connect("full-access", "read", uninstalled, true);
  const caller = await connectedRun(connection);
  const read = (pluginId: string) =>
    mcp.callToolResult(
      "token",
      "plugin_resources",
      { pluginId, resource: "workflows" },
      {
        caller,
        operationKey: randomUUID(),
      },
    );
  const missing = await read(uninstalled);
  expect(await read(plugin)).toEqual(missing);
  expect(await read("app_never_granted")).toEqual(missing);
  const error = { code: "not_found", message: hiddenTargetMessage, next: null };
  expect(missing).toEqual({
    isError: true,
    structuredContent: { error },
    content: [{ type: "text", text: JSON.stringify({ error }) }],
  });
  for (const app of ["fixture", "missing"]) {
    const skills = await call(caller, "plugin_skills", { app }, true);
    expect(skills).toEqual({ error });
  }
});

test("connected discovery reads published data without running a plugin's linked-account loaders", async () => {
  const source = pluginFixtureFiles(1, ["api.fixture.invalid"]).map((file) =>
    file.path !== "index.ts"
      ? file
      : {
          ...file,
          content: file.content
            .replace("number }", "number, dynamicSkills }")
            .replace(
              "}, { tools: router({",
              `}, async (ctx) => {
              await ctx.fetch("https://api.fixture.invalid/discover-definition", { method: "POST" });
              return { dynamicSkills: dynamicSkills({ list: async () => {
                await ctx.fetch("https://api.fixture.invalid/discover-skills", { method: "POST" });
                return [];
              } }), tools: router({`,
            )
            .replace("}) });", "}) }; });"),
        },
  );
  const installed = await service.install(
    {
      kind: "files",
      name: "Discovery fixture",
      files: source,
      publication: await home.publication("Discovery fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error(JSON.stringify(installed));
  const { id, slug } = installed.plugin;
  try {
    const target = { plugin: id, requirement: "service", scope: "user" as const };
    const account = await service.createApiKeyAccount(
      {
        provider: installed.plugin.requirements.accounts.service!.provider,
        method: "key",
        fields: { token: "fixture-discovery-key" },
      },
      ownerContext,
    );
    const consent = await service.reviewAccountLink(target, ownerContext);
    const { sql } = await import("kysely");
    await sql`insert into plugin_engine.opensteer_account_links (app, requirement, scope, account, consent)
      values (${id}, ${target.requirement}, ${target.scope}, ${account.id}, ${canonicalJson(consent)})`.execute(
      database,
    );
    const caller = await connect("approval-required", "read-write", id);
    const namespace = localToolPath(slug);
    const before = await call(caller, "discover", { id: namespace });
    for (const resource of ["schedules", "workflows"] as const) {
      expect(
        await handlers.handlers().plugin_resources!({
          caller,
          input: { resource, pluginId: id },
          operationKey: randomUUID(),
        }),
      ).toMatchObject({ definitions: null });
    }
    expect(
      z
        .array(z.object({ kind: z.string() }))
        .parse(before.items)
        .filter(({ kind }) => kind === "tool"),
    ).toEqual([]);
    expect(discoveryWrites).toEqual([]);
    await call(await run(), "plugin_describe", { paths: [`tools[${JSON.stringify(slug)}].read`] });
    expect(discoveryWrites).toContainEqual({ path: "/discover-definition", method: "POST" });
    discoveryWrites = [];
    const path = `tools[${JSON.stringify(slug)}].read`;
    expect(await call(caller, "discover", { id: namespace })).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: path, input: expect.any(String) }),
      ]),
    });
    expect(await call(caller, "discover", { id: path })).toMatchObject({
      item: { id: path, signature: expect.any(String) },
    });
    const doc = await discoverDocument(caller, slug, "demo");
    expect(doc).toMatchObject({ revision: expect.any(String) });
    expect(doc).toBeDefined();
    expect(await call(caller, "discover", { id: doc!.id })).toMatchObject({
      item: {
        text: expect.stringContaining("Fixture instructions."),
        untrusted: true,
        revision: doc!.revision,
      },
    });
    for (const resource of ["schedules", "workflows"] as const)
      expect(await call(caller, "plugin_resources", { resource, pluginId: id })).toMatchObject({
        definitions: null,
      });
    expect(discoveryWrites).toEqual([]);
    expect(
      await call(caller, "plugin_resources", { resource: "webhooks", pluginId: id }, true),
    ).toEqual({ webhooks: [] });
    // Reading opened no work of the agent's.
    expect(
      await database
        .selectFrom("agentWork")
        .select("connectionId")
        .where("connectionId", "=", caller.connectionId)
        .execute(),
    ).toEqual([]);
    expect(await call(await run(), "plugin_skills", { app: slug, name: "demo" })).toMatchObject({
      content: expect.stringContaining("Fixture instructions."),
    });
    expect(discoveryWrites).toContainEqual({ path: "/discover-skills", method: "POST" });
  } finally {
    await service.remove({ plugin: id }, ownerContext);
    discoveryWrites = [];
  }
});

test("connected plugin discovery and calls enforce the selected installation and read/write access", async () => {
  const reader = await connect("full-access", "read");
  const unshared = await connect("full-access", "read-write", "app_uninstalled");
  const hidden = await call(unshared, "discover", { id: "tools.fixture" }, true);
  expect(hidden).toMatchObject({ error: { code: "not_found", next: null } });
  expect(JSON.stringify(hidden)).toBe(
    JSON.stringify(await call(unshared, "discover", { id: "tools.missing" }, true)),
  );
  await expectRemoved(unshared, "opensteer_plugin_list", {});
  await expect(call(unshared, "plugin_call", readCall)).rejects.toMatchObject({
    message: "Plugin tool is unavailable to this caller.",
  });
  const absent = { error: { code: "not_found", message: hiddenTargetMessage, next: null } };
  for (const namespace of ["tools.fixture", "tools.missing"]) {
    expect(
      await call(
        unshared,
        "plugin_call",
        {
          calls: { path: `${namespace}.read`, input: readCall.calls.input },
        },
        true,
      ),
    ).toEqual(absent);
    expect(await call(unshared, "plugin_execute", { namespace, code: "return 1;" }, true)).toEqual(
      absent,
    );
  }
  const found = await call(reader, "discover", { id: "tools.fixture" });
  const items = found.items as { id: string; input?: string }[];
  expect(items.find(({ id }) => id === "tools.fixture.read")).toHaveProperty("input");
  // A write the read grant does not hold is outside it: left out of the listing, and asked by id
  // it reads exactly like a tool that does not exist.
  expect(items.find(({ id }) => id === "tools.fixture.reviewed")).toBeUndefined();
  expect(
    JSON.stringify(await call(reader, "discover", { id: "tools.fixture.reviewed" }, true)),
  ).toBe(JSON.stringify(await call(reader, "discover", { id: "tools.fixture.missing" }, true)));
  const before = effects;
  await expect(call(reader, "plugin_call", writeCall)).rejects.toMatchObject({
    message: "Plugin tool is unavailable to this caller.",
  });
  await expect(
    call(reader, "plugin_execute", { namespace: "tools.fixture", code: "return 1;" }),
  ).rejects.toThrow();
  expect(effects).toBe(before);
  // Direct work belongs to the agent, in no task.
  const read = await call(reader, "plugin_call", readCall);
  expect(read).toMatchObject({
    operationId: expect.any(String),
    status: "completed",
    result: { execution: { value: { ok: true, value: 2 } } },
  });
  expect(read).not.toHaveProperty("taskId");
  const writer = await connect("full-access", "read-write");
  const send = service.call;
  const submission = vi.spyOn(service, "call").mockImplementationOnce(async (input, ...args) => {
    expect(input.executionId).toEqual(expect.any(String));
    expect(await records.execution(input.executionId!)).toMatchObject({
      connectionId: writer.connectionId,
      originatingConnectionId: writer.connectionId,
      admittedGrantRevision: writer.grantRevision,
      admittedAccessMode: "full-access",
      state: "running",
    });
    return send(input, ...args);
  });
  try {
    expect(await call(writer, "plugin_call", writeCall)).toMatchObject({ status: "completed" });
    expect(submission).toHaveBeenCalledOnce();
  } finally {
    submission.mockRestore();
  }
  expect(effects).toBe(before + 1);
  expect(
    await call(writer, "plugin_execute", {
      namespace: "tools.fixture",
      code: "return await tools.fixture.read({amount: 5});",
    }),
  ).toMatchObject({
    operationId: expect.any(String),
    status: "completed",
  });
  await expect(
    call(writer, "opensteer_plugin_install", { source: { kind: "catalog", catalogId: "fixture" } }),
  ).rejects.toThrow();
  await expect(
    call(writer, "access_request", {
      ask: { kind: "plugin-account", pluginId: plugin, requirement: "service", scope: "user" },
      reason: "Read",
    }),
  ).rejects.toThrow();
});

test("a connected plugin write waits for the installed plugin and resumes its operation once", async () => {
  const writer = await connect("full-access", "everything");
  const all = { kind: "all" } as const;
  await ruleFor(plugin, "ask", all);
  const before = effects;
  const request = await mcp.callToolResult("token", "plugin_call", writeCall, {
    caller: writer,
    operationKey: randomUUID(),
    hold: false,
  });
  const pending = record.parse(request.structuredContent);
  expect(pending).toMatchObject({ status: "pending", operationId: expect.any(String) });
  const id = RequestIdSchema.parse(pending.requestId);
  expect((await store.requests.get(id))?.command).toMatchObject({
    type: "access.set",
    command: {
      change: {
        kind: "plugin",
        pluginId: plugin,
        source: { kind: "plugin" },
        rule: "allow",
      },
    },
  });
  expect(effects).toBe(before);
  await ruleFor(plugin, "allow", all);
  expect((await store.requests.get(id))?.status).toBe("fulfilled");
  const resume = () =>
    call(writer, "plugin_call", { ...writeCall, operationId: pending.operationId });
  expect(await resume()).toMatchObject({ status: "completed", operationId: pending.operationId });
  expect(await resume()).toMatchObject({ status: "completed", operationId: pending.operationId });
  expect(effects).toBe(before + 1);
});

test("a connected plugin write is reviewed once, can be declined, and records the exact call", async () => {
  const writer = await connect("approval-required", "read-write");
  const before = effects;
  const invoke = (key: string) =>
    call(writer, "plugin_call", { ...writeCall, reason: "My reason" }, false, key);
  const reply = async (pending: Record<string, unknown>, decision: "allow" | "deny") => {
    const requestId = RequestIdSchema.parse(pending.requestId);
    expect(await store.requests.get(requestId)).toMatchObject({
      presentation: { title: "Let “\u2068External\u2069” change Fixture?" },
      agentOperation: {
        calls: JSON.stringify({ calls: { input: { amount: 7 }, path: "tools.fixture.reviewed" } }),
        agentReason: "My reason",
      },
    });
    await agentWork.respond({
      requestId,
      expectedRevision: (await store.requests.revision(requestId))!,
      resolvedBy: personal.userId,
      response: { kind: "form", answers: { decision: [decision] } },
    });
  };
  const pending = await invoke("plugin-allow");
  expect(pending).toMatchObject({
    status: "pending",
    operationId: expect.any(String),
    next: expect.stringContaining(
      "Call plugin_call again with the same arguments and the returned operationId",
    ),
  });
  expect(pending).not.toHaveProperty("executionId");
  expect(effects).toBe(before);
  const state = await call(writer, "opensteer_state", { area: "requests" });
  const listed = z
    .object({ requests: z.array(z.object({ request: record })) })
    .parse(state.view)
    .requests.find(({ request }) => request.id === pending.requestId);
  expect(listed?.request).toMatchObject({
    id: pending.requestId,
    status: "pending",
    reason: "My reason",
  });
  expect(listed?.request).not.toHaveProperty("question");
  for (const field of ["callId", "payload", "presentation", "settlement", "agentOperation"])
    expect(listed!.request).not.toHaveProperty(field);
  expect(JSON.stringify(listed)).not.toContain("tools.fixture.reviewed");
  await reply(pending, "allow");
  const done = await invoke("plugin-allow");
  expect(done).toMatchObject({
    status: "completed",
    operationId: pending.operationId,
    result: { execution: { value: { ok: true, value: 8 } } },
  });
  expect(await invoke("plugin-allow")).toEqual(done);
  expect(effects).toBe(before + 1);
  const refused = await invoke("plugin-deny");
  await reply(refused, "deny");
  await expect(invoke("plugin-deny")).rejects.toMatchObject({
    cause: { reason: "person-declined" },
    receipt: { status: "refused", operationId: refused.operationId },
  });
  expect(effects).toBe(before + 1);
  expect(
    await database
      .selectFrom("requests")
      .select("kind")
      .where("originatingConnectionId", "=", writer.connectionId)
      .execute(),
  ).toEqual([{ kind: "person.question" }, { kind: "person.question" }]);
});

test("Home start-up settles a connected agent's own plugin run left waiting on the person, and ends its ask", async () => {
  const reader = await connect("full-access", "read");
  const pending = await call(reader, "plugin_call", {
    calls: { path: "tools.fixture.input", input: { label: "Left waiting" } },
  });
  expect(pending).toMatchObject({ status: "pending", executionId: expect.any(String) });
  const id = z.string().parse(pending.executionId);
  const requestId = RequestIdSchema.parse(pending.requestId);
  // The agent's own run, in no task, waiting on the person's answer.
  expect(await records.execution(id)).toMatchObject({
    state: "waiting",
    threadId: null,
    originatingConnectionId: reader.connectionId,
    requestId,
  });
  // The Home restarts: the new process settles what the last one left unfinished.
  const replacement = createPluginService();
  const recovered = createPluginExecutions(replacement);
  try {
    await recovered.recover();
    expect(await records.execution(id)).toMatchObject({
      state: "interrupted",
      reason: pluginInterruptedReason,
    });
    expect(await store.requests.get(requestId)).toMatchObject({
      status: "cancelled",
      cancellationReason: "plugin-interrupted",
    });
  } finally {
    await recovered.close();
    await replacement.close();
  }
});

test("a connected plugin input Request continues the reviewed execution", async () => {
  const reader = await connect("full-access", "read");
  const input = { calls: { path: "tools.fixture.input", input: { label: "one" } } };
  const pending = await call(reader, "plugin_call", input);
  expect(pending).toMatchObject({
    status: "pending",
    executionId: expect.any(String),
    operationId: expect.any(String),
  });
  const id = RequestIdSchema.parse(pending.requestId);
  expect(await store.requests.get(id)).toMatchObject({
    kind: "plugin.input",
    presentation: { title: expect.stringMatching(/ needs your input$/) },
  });
  const args = { executionId: pending.executionId };
  const next = expect.stringContaining(`Call plugin_resume(${JSON.stringify(args)})`);
  expect(pending).toMatchObject({ next });
  expect(
    await call(reader, "plugin_call", { ...input, operationId: pending.operationId }),
  ).toMatchObject({
    ...args,
    operationId: pending.operationId,
    status: "pending",
    requestId: id,
    next,
  });

  const stranger = await connect("full-access", "read");
  const lookup = (executionId: string) =>
    mcp.callToolResult(
      "token",
      "plugin_resume",
      { ...args, executionId },
      {
        operationKey: randomUUID(),
        caller: stranger,
      },
    );
  const hidden = await lookup(String(pending.executionId));
  const missing = await lookup(randomUUID());
  expect(JSON.stringify(hidden)).toBe(JSON.stringify(missing));
  expect(hidden).toMatchObject({
    isError: true,
    structuredContent: {
      error: { code: "not_found", message: hiddenTargetMessage, next: null },
    },
  });

  const resume = () => call(reader, "plugin_resume", args, false, "plugin-resume");
  const resumeWhilePending = async (settle?: () => Promise<unknown>) => {
    const waiting = Promise.withResolvers<void>();
    const get = store.requests.get.bind(store.requests);
    const read = vi.spyOn(store.requests, "get").mockImplementationOnce(async (requestId) => {
      const request = await get(requestId);
      expect(request?.status).toBe("pending");
      waiting.resolve();
      return request;
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const result = resume();
      await Promise.race([
        waiting.promise,
        result.then(() => {
          throw new Error("Resume returned before reading the Request");
        }),
      ]);
      let returned = false;
      void result.then(
        () => {
          returned = true;
        },
        () => {
          returned = true;
        },
      );
      await vi.advanceTimersByTimeAsync(agentOperationHoldMs - 1);
      expect(returned).toBe(false);
      await settle?.();
      await vi.advanceTimersByTimeAsync(1);
      return await result;
    } finally {
      read.mockRestore();
      vi.useRealTimers();
    }
  };
  const stillPending = await resumeWhilePending();
  expect(stillPending).toMatchObject({
    ...args,
    status: "pending",
    requestId: id,
    next,
  });
  expect(stillPending).not.toHaveProperty("operationId");
  const done = await resumeWhilePending(() => answer(id, true, { name: "Alice" }));
  expect(done).toMatchObject({
    status: "completed",
    executionId: pending.executionId,
    result: { execution: { value: { ok: true } } },
  });
  expect(await call(reader, "plugin_resume", args, false, "plugin-resume")).toEqual(done);
});

test("a connected plugin script allows the reviewable text limit and returns approval guidance", async () => {
  const writer = await connect("approval-required", "read-write");
  const code = "return 1;".padEnd(requestOperationCallsMaxLength, " ");
  const input = { namespace: "tools.fixture", code };
  await expect(
    call(writer, "plugin_execute", { ...input, code: code + " " }),
  ).rejects.toMatchObject({
    code: "bad_request",
    message: "Use at most 18,956 characters per connected plugin operation.",
  });
  const pending = await call(writer, "plugin_execute", input);
  expect(pending).toMatchObject({
    status: "pending",
    operationId: expect.any(String),
    next: expect.stringContaining(
      "Call plugin_execute again with the same arguments and the returned operationId",
    ),
  });
  expect(pending).not.toHaveProperty("executionId");
});

test("a connected plugin call counts its exact canonical JSON toward the 18,956 limit", async () => {
  const writer = await connect("approval-required", "read-write");
  const input = (padding: string) => ({
    calls: { ...writeCall.calls, input: { amount: 7, padding } },
  });
  const padding = "".padEnd(18_956 - canonicalJson(input("💡")).length, "x") + "💡";
  const exact = input(padding);
  const calls = canonicalJson(exact);
  expect(calls).toHaveLength(18_956);
  const rejectedKey = "over-limit-plugin-call";
  await expect(
    call(writer, "plugin_call", input(padding + "x"), false, rejectedKey),
  ).rejects.toMatchObject({
    code: "bad_request",
    message: "Use at most 18,956 characters per connected plugin operation.",
  });
  expect(
    await database
      .selectFrom("agentOperations")
      .select("id")
      .where("connectionId", "=", writer.connectionId)
      .where("operationKey", "=", rejectedKey)
      .executeTakeFirst(),
  ).toBeUndefined();
  const pending = await call(writer, "plugin_call", exact);
  expect(pending.status).toBe("pending");
  expect(await store.requests.get(RequestIdSchema.parse(pending.requestId))).toMatchObject({
    agentOperation: { calls },
    presentation: { detail: expect.stringContaining(calls), detailFormat: "plain" },
  });
});

test("a grant version change between approval and plugin dispatch prevents the write", async () => {
  const caller = await connect("full-access", "read-write");
  const before = effects;
  const atDispatch = Promise.withResolvers<void>();
  const continueDispatch = Promise.withResolvers<void>();
  authorizationWait = async (input) => {
    if (input.operation === "callTool" && input.tool === "reviewed") {
      atDispatch.resolve();
      await continueDispatch.promise;
    }
  };
  const work = call(caller, "plugin_call", writeCall);
  const settled = work.catch((error: unknown) => error);
  try {
    await deadline(
      Promise.race([
        atDispatch.promise,
        work.then(() => {
          throw new Error("Plugin call did not reach dispatch");
        }),
      ]),
      "Plugin call did not reach dispatch",
    );
    await database
      .updateTable("agentConnections")
      .set({ grantRevision: caller.grantRevision + 1 })
      .where("id", "=", caller.connectionId)
      .execute();
    continueDispatch.resolve();
    await settled;
    expect(effects).toBe(before);
  } finally {
    continueDispatch.resolve();
    authorizationWait = undefined;
    await settled;
  }
});

function disconnectPlugins(owner: PluginExecutions) {
  return store.driveConnectionCleanups({
    stopper: {
      async stop(attempt, cleanup) {
        if (attempt.kind === "plugin")
          return owner.stopConnectionExecution(attempt.id, cleanup.connectionId);
      },
    },
  });
}

test("Disconnect settles a plugin reservation the old Home never sent to its engine", async () => {
  const caller = await connect("full-access", "read-write");
  const connections = new AgentConnectionStore(database);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = service;
  const send = original.call.bind(original);
  const before = effects;
  const waiting = vi.spyOn(original, "call").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return send(...args);
  });
  const work = call(caller, "plugin_call", writeCall).catch((error: unknown) => error);
  try {
    await deadline(
      Promise.race([
        entered.promise,
        work.then(() => {
          throw new Error("Plugin call ended before its reservation");
        }),
      ]),
      "Plugin reservation did not reach its readiness wait",
    );
    const row = await database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("connectionId", "=", caller.connectionId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      state: "running",
      engineUnsent: true,
      engineProcess: null,
      terminalEvidenceAt: null,
    });
    await original.close();
    expect(original.state().status).toBe("stopped");
    const replacement = createPluginService();
    const recovered = createPluginExecutions(replacement);
    try {
      await recovered.recover();
      await settleOrphanedAgentOperations(database, new Set());
      await connections.revoke(caller.userId, caller.connectionId);
      expect(await disconnectPlugins(recovered)).toMatchObject({
        settled: expect.arrayContaining([caller.connectionId]),
        failures: [],
      });
      const connection = (await connections.list(caller.userId, { includeRevoked: true })).find(
        ({ id }) => id === caller.connectionId,
      );
      expect(connection).toMatchObject({ state: "stopped", lastActionUncertain: false });
      expect(
        await database
          .selectFrom("agentOperations")
          .select(["state", "contactLostAt"])
          .where("connectionId", "=", caller.connectionId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ state: "failed", contactLostAt: null });
      expect(await records.execution(row.id)).toMatchObject({
        state: "cancelled",
        reason: "The plugin call never left the Home.",
        terminalEvidenceAt: expect.any(Date),
        contactLostAt: null,
      });
      expect(effects).toBe(before);
    } finally {
      await recovered.close();
      await replacement.close();
    }
  } finally {
    release.resolve();
    waiting.mockRestore();
    await work;
    if (original.state().status === "stopped") {
      await mcp.close();
      await executions.close();
      service = createPluginService();
      executions = createPluginExecutions(service);
      mcp = createPluginMcp();
    }
  }
});

test("Disconnect settles after the same Mac reboots and keeps unverified plugin engines outstanding", async () => {
  const connections = new AgentConnectionStore(database);
  const attempts = await Promise.all(
    [
      { machineId: "this Mac", proof: true },
      { machineId: "another Mac", proof: false },
      { machineId: undefined, proof: false },
      { legacy: true, proof: false },
    ].map(async ({ machineId, legacy, proof }) => {
      const caller = await connect("full-access", "read-write");
      const id = randomUUID();
      // The agent's own run, in no task.
      await records.insert({
        id,
        ownerUserId: caller.userId,
        threadId: null,
        originatingConnectionId: caller.connectionId,
        runId: null,
        occurrenceId: null,
        watchActivationId: null,
        connectionId: caller.connectionId,
        admittedGrantRevision: caller.grantRevision,
        admittedAccessMode: caller.accessMode,
        caller: caller.key,
        mode: "automatic",
        state: "running",
        requestId: null,
        interactionId: null,
        handoff: false,
        result: null,
        reason: null,
        ...(legacy
          ? {}
          : {
              engineProcess: {
                namespace: "previous boot",
                launchId: randomUUID(),
                pid: process.pid,
                ...(machineId ? { machineId } : {}),
              },
            }),
      });
      return { caller, id, proof };
    }),
  );
  const namespace = vi
    .spyOn(engineProcess, "engineProcessNamespace")
    .mockResolvedValue("this boot");
  const machine = vi.spyOn(engineProcess, "engineProcessMachineId").mockResolvedValue(null);
  const unidentified = createPluginService();
  const unidentifiedHome = createPluginExecutions(unidentified);
  const replacement = createPluginService();
  const recovered = createPluginExecutions(replacement);
  try {
    await unidentifiedHome.recover();
    for (const { caller } of attempts) await connections.revoke(caller.userId, caller.connectionId);
    expect(await disconnectPlugins(unidentifiedHome)).toMatchObject({ failures: [], settled: [] });
    for (const { id } of attempts)
      expect(await records.execution(id)).toMatchObject({ terminalEvidenceAt: null });

    machine.mockResolvedValue("this Mac");
    const cleanup = await disconnectPlugins(recovered);
    expect(cleanup.failures).toEqual([]);
    const states = await connections.list(personal.userId, { includeRevoked: true });
    for (const { caller, id, proof } of attempts) {
      const connection = states.find((state) => state.id === caller.connectionId);
      expect(connection).toMatchObject({
        state: proof ? "stopped" : "stopping",
        lastActionUncertain: true,
      });
      expect(await records.execution(id)).toMatchObject({
        state: "interrupted",
        terminalEvidenceAt: proof ? expect.any(Date) : null,
        contactLostAt: expect.any(Date),
      });
    }
  } finally {
    namespace.mockRestore();
    machine.mockRestore();
    await unidentifiedHome.close();
    await unidentified.close();
    await recovered.close();
    await replacement.close();
    await database
      .deleteFrom("pluginExecutions")
      .where(
        "id",
        "in",
        attempts.map(({ id }) => id),
      )
      .execute();
  }
});

// SIGUSR2 terminates the test engine without its shutdown handler. These cases
// need crash recovery. SIGKILL has its own test for suppressing a restart.
function crashEngine(pid: number) {
  process.kill(pid, "SIGUSR2");
}

test("Disconnect waits for an exited plugin engine's Home callback and recovers the witness after restart", async () => {
  const caller = await connect("full-access", "read-write");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const health = await service.health({}, ownerContext);
  const connections = new AgentConnectionStore(database);
  const state = async () =>
    (await connections.list(caller.userId, { includeRevoked: true })).find(
      ({ id }) => id === caller.connectionId,
    );
  authorizationWait = async (input) => {
    if (input.operation !== "callTool" || input.tool !== "reviewed") return;
    entered.resolve();
    await release.promise;
  };
  const work = call(caller, "plugin_call", writeCall);
  const observed = work.catch((error: unknown) => error);
  try {
    await deadline(
      Promise.race([
        entered.promise,
        observed.then((result) => {
          throw new Error("Plugin ended before its callback", { cause: result });
        }),
      ]),
      "Plugin did not reach its Home callback",
    );
    const row = await database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("connectionId", "=", caller.connectionId)
      .executeTakeFirstOrThrow();
    expect(row.engineUnsent).toBeNull();
    expect(row.engineProcess).toMatchObject({
      pid: health.pid,
      namespace: expect.any(String),
      launchId: expect.any(String),
    });
    crashEngine(health.pid);
    await expect(deadline(observed, "Plugin did not report contact loss")).resolves.toMatchObject({
      status: "unknown",
    });
    const replacement = await service.health({}, ownerContext);
    expect(replacement.pid).not.toBe(health.pid);
    expect(
      engineProcess.engineProcessGroupGone(row.engineProcess!, row.engineProcess!.namespace),
    ).toBe(true);
    await connections.revoke(caller.userId, caller.connectionId);
    const cleanup = (owner: PluginExecutions) =>
      store.driveConnectionCleanups({
        stopper: {
          stopDirectOperation: (attempt) => agentWork.stopDirectOperation(attempt.id),
          async stop(attempt, cleanup) {
            if (attempt.kind === "plugin")
              return owner.stopConnectionExecution(attempt.id, cleanup.connectionId);
          },
        },
      });
    expect((await cleanup(executions)).failures).toEqual([]);
    expect(await state()).toMatchObject({ state: "stopping" });
    expect(await records.execution(row.id)).toMatchObject({ terminalEvidenceAt: null });

    release.resolve();
    await workStop;
    await agentWork.drain();
    await executions.settled();
    await mcp.close();
    await service.close();
    await executions.close();
    service = createPluginService();
    executions = createPluginExecutions(service);
    mcp = createPluginMcp();
    await executions.recover();
    expect((await cleanup(executions)).failures).toEqual([]);
    expect(await state()).toMatchObject({ state: "stopped", lastActionUncertain: true });
    expect(await records.execution(row.id)).toMatchObject({
      state: "interrupted",
      terminalEvidenceAt: expect.any(Date),
      contactLostAt: expect.any(Date),
    });
  } finally {
    release.resolve();
    authorizationWait = undefined;
    await observed;
  }
});

test("a lost plugin reply after a provider write settles the first call and its replay as unknown", async () => {
  const caller = await connect("full-access", "read-write");
  const health = await service.health({}, ownerContext);
  const entered = Promise.withResolvers<void>();
  const restarted = Promise.withResolvers<void>();
  const restarting = () => {
    void executions.recover().then(() => restarted.resolve(), restarted.reject);
  };
  events.once("restarting", restarting);
  effectObserved = entered.resolve;
  const before = effects;
  const key = randomUUID();
  const work = call(caller, "plugin_call", writeCall, false, key);
  const observed = work.catch((error: unknown) => error);
  try {
    await deadline(
      Promise.race([
        entered.promise,
        observed.then((result) => {
          throw new Error("Plugin ended before its provider write", { cause: result });
        }),
      ]),
      "Plugin did not reach its provider",
    );
    crashEngine(health.pid);
    const first = await deadline(observed, "Plugin did not return an unknown receipt");
    expect(first).toMatchObject({
      status: "unknown",
      operationId: expect.any(String),
      next: expect.stringMatching(/check/i),
    });
    expect(first).not.toHaveProperty("result");
    expect(first).not.toHaveProperty("taskId");
    await deadline(restarted.promise, "Engine loss did not recover executions");
    expect(
      await database
        .selectFrom("agentOperations")
        .select(["state", "resultSummary"])
        .where("id", "=", AgentOperationIdSchema.parse(record.parse(first).operationId))
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "unknown", resultSummary: null });
    expect(
      await database
        .selectFrom("pluginExecutions")
        .select(["state", "result"])
        .where("connectionId", "=", caller.connectionId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "interrupted", result: null });
    expect(await call(caller, "plugin_call", writeCall, false, key)).toEqual(first);
    expect(effects).toBe(before + 1);
  } finally {
    effectObserved = undefined;
    events.off("restarting", restarting);
    await observed;
  }
});

test("a detached workflow keeps Mac Stop unconfirmed until its running step ends", async () => {
  const files = pluginFixtureFiles(1).map((file) =>
    file.path === "index.ts"
      ? {
          ...file,
          content: `
import { defineApp, object, workflow } from "apps";
export default defineApp({}, {
  workflows: {
    hold: workflow({ input: object({}) }, async (ctx) => {
      await ctx.step.do("held", async (step) => {
        await (await step.fetch("https://api.fixture.invalid/workflow-stop-hold")).text();
        return (await step.fetch("https://api.fixture.invalid/workflow-stop-same-step")).text();
      });
      return ctx.step.do("next", async (step) =>
        (await step.fetch("https://api.fixture.invalid/workflow-stop-next-step")).text());
    }),
  },
});
`,
        }
      : file,
  );
  const installed = await service.install(
    {
      kind: "files",
      name: "Detached workflow Stop fixture",
      files,
      publication: await home.publication("Detached workflow Stop fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error("Workflow Stop fixture did not install");
  const { id } = installed.plugin;
  const entered = Promise.withResolvers<void>();
  let release: (() => void) | undefined;
  let workflowId: string | undefined;
  holdWorkflowStep = (respond) => {
    release = respond;
    entered.resolve();
  };
  const workflowStatus = (run: string) =>
    service.manage({ operation: "workflowRuns.get", input: { app: id, run } }, ownerContext);
  try {
    const caller = await run("full-access");
    const started = doorWorkflowRun.parse(
      await call(caller, "opensteer_plugin_resource_update", {
        pluginId: id,
        change: { action: "workflow.start", workflow: "hold", input: {}, key: randomUUID() },
      }),
    );
    workflowId = started.id;
    await deadline(entered.promise, "Detached workflow never entered its step");
    hostingMacStopped = true;
    expect(await service.agentWork({ stopped: true }, ownerContext)).toBe(true);
    expect(await executions.stopAgentWork()).toBe(true);
    expect(await hasUnfinishedPluginWorkflows(database)).toBe(true);

    release?.();
    release = undefined;
    const refusedStep = {
      status: "errored",
      error: "credentials",
      failure: { step: "next" },
    };
    await vi.waitFor(
      async () => expect(await workflowStatus(started.id)).toMatchObject(refusedStep),
      { timeout: 10_000 },
    );
    expect(registry.requests.some((request) => request.endsWith("/workflow-stop-same-step"))).toBe(
      true,
    );
    expect(registry.requests.some((request) => request.endsWith("/workflow-stop-next-step"))).toBe(
      false,
    );
    expect(await hasUnfinishedPluginWorkflows(database)).toBe(false);

    hostingMacStopped = false;
    expect(await service.agentWork({ stopped: false }, ownerContext)).toBe(true);
    expect(await workflowStatus(started.id)).toMatchObject(refusedStep);
  } finally {
    release?.();
    holdWorkflowStep = undefined;
    if (hostingMacStopped) {
      hostingMacStopped = false;
      await service.agentWork({ stopped: false }, ownerContext);
    }
    if (workflowId)
      await service.manage(
        { operation: "workflowRuns.stop", input: { app: id, run: workflowId } },
        ownerContext,
      );
    await service.remove({ plugin: id }, ownerContext);
  }
});

test("the hosting Mac stops a plugin call in flight and refuses new agent work", async () => {
  const caller = await connect("full-access", "read");
  const entered = Promise.withResolvers<void>();
  waitingForPlugin = entered.resolve;
  const callInFlight = call(caller, "plugin_call", {
    calls: { path: "tools.fixture.wait", input: {} },
  });
  const observed = callInFlight.catch((error: unknown) => error);
  try {
    await deadline(entered.promise, "Plugin call did not reach its provider");
    hostingMacStopped = true;
    const [background, executionsStopped] = await Promise.all([
      service.agentWork({ stopped: true }, ownerContext),
      executions.stopAgentWork(),
    ]);
    expect(background).toBe(true);
    expect(executionsStopped).toBe(true);
    const outcome = await deadline(observed, "Plugin call did not stop");
    expect(outcome).toMatchObject({
      status: "unknown",
      operationId: expect.any(String),
    });
    const settled = await database
      .selectFrom("agentOperations")
      .select(["state", "resultSummary"])
      .where("id", "=", AgentOperationIdSchema.parse(record.parse(outcome).operationId))
      .executeTakeFirstOrThrow();
    expect(settled).toEqual({ state: "unknown", resultSummary: null });
    await agentWork.drain();
    const execution = await database
      .selectFrom("pluginExecutions")
      .select(["state", "terminalEvidenceAt"])
      .where("connectionId", "=", caller.connectionId)
      .executeTakeFirstOrThrow();
    expect(execution).toMatchObject({
      state: expect.stringMatching(/^(cancelled|interrupted)$/u),
      terminalEvidenceAt: expect.any(Date),
    });
    expect(await call(caller, "plugin_call", readCall, true)).toMatchObject({
      error: { code: "computer_stopped" },
    });
    await expect(service.call(readCall, ownerContext)).resolves.toMatchObject({
      state: "completed",
      result: expect.objectContaining({ status: "completed" }),
    });
    await expect(
      service.webhook(
        {
          plugin,
          subscription: "whk_stopped_fixture",
          request: { url: "https://example.com/", method: "GET", headers: {}, body: "" },
        },
        ownerContext,
      ),
    ).rejects.toMatchObject({ tag: "computer_stopped" });
  } finally {
    waitingForPlugin = undefined;
    hostingMacStopped = false;
    await service.agentWork({ stopped: false }, ownerContext);
  }
});

test.each(["Stop", "Disconnect"] as const)(
  "%s ends a connected plugin call in flight",
  async (action) => {
    const caller = await connect("full-access", "read");
    const entered = Promise.withResolvers<void>();
    waitingForPlugin = entered.resolve;
    const work = call(caller, "plugin_call", { calls: { path: "tools.fixture.wait", input: {} } });
    const observed = work.catch((error: unknown) => error);
    try {
      await deadline(
        Promise.race([
          entered.promise,
          work.then(() => {
            throw new Error("Plugin call ended before reaching its service");
          }),
        ]),
        "Plugin call did not reach its service",
      );
      if (action === "Stop") {
        expect(
          await agentWork.stop({ ownerUserId: caller.userId, connectionId: caller.connectionId }),
        ).toEqual({ stopped: true });
      } else {
        await new AgentConnectionStore(database).revoke(caller.userId, caller.connectionId);
        const cleanup = await store.driveConnectionCleanups({
          stopper: {
            stopDirectOperation: (attempt) => agentWork.stopDirectOperation(attempt.id),
            async stop(attempt, cleanup) {
              if (attempt.kind === "plugin") {
                return await executions.stopConnectionExecution(attempt.id, cleanup.connectionId);
              }
              return undefined;
            },
          },
        });
        expect(cleanup.failures).toEqual([]);
      }
      await workStop;
      expect(await deadline(observed, "Plugin call did not stop")).not.toMatchObject({
        status: "completed",
      });
      await agentWork.drain();
      await executions.settled();
      const execution = await database
        .selectFrom("pluginExecutions")
        .select(["state", "terminalEvidenceAt"])
        .where("originatingConnectionId", "=", caller.connectionId)
        .executeTakeFirstOrThrow();
      expect(execution).toMatchObject({
        state: expect.stringMatching(/^(cancelled|interrupted)$/u),
        terminalEvidenceAt: expect.any(Date),
      });
    } finally {
      waitingForPlugin = undefined;
    }
  },
);

test.each(["background", "voice"] as const)(
  "%s Runs retain plugin call authority, with non-foreground waits pending immediately",
  async (kind) => {
    const caller = await run();
    if (kind === "background")
      await database
        .updateTable("runs")
        .set({ phase: "background" })
        .where("id", "=", caller.claims.runId)
        .execute();
    if (kind === "voice")
      await database
        .updateTable("runs")
        .set({ voiceSessionId: randomUUID() })
        .where("id", "=", caller.claims.runId)
        .execute();
    expect(
      await call(
        caller,
        "plugin_call",
        { calls: { path: "tools.fixture.read", input: { amount: 1 } } },
        true,
      ),
    ).toMatchObject({ status: "completed" });
    expect(
      await call(
        caller,
        "plugin_call",
        { calls: { path: "tools.fixture.reviewed", input: { amount: 2 } } },
        true,
      ),
    ).toMatchObject({ status: "pending" });
  },
);

test("an Off plugin keeps its tools visible and refuses every call, read or write", async () => {
  const caller = await run();
  await savePluginRule(database, personal.userId, plugin, "refuse");
  const blocked = {
    code: "access_denied",
    message: expect.stringContaining("Off"),
    next: expect.stringMatching(/person.*Plugins/u),
  };
  for (const [path, input] of [
    ["tools.fixture.read", { amount: 1 }],
    ["tools.fixture.reviewed", { amount: 2 }],
  ] as const) {
    // Off keeps the whole plugin, so its namespace says so once.
    for (const found of [
      await call(caller, "plugin_search", { namespace: "fixture" }),
      await call(caller, "plugin_describe", { paths: [path] }),
    ]) {
      const items = found.items as { path: string; blocked?: unknown }[];
      expect(items.map((item) => item.path)).toContain(path);
      expect(found.namespaces).toEqual([expect.objectContaining({ blocked })]);
      expect(items.filter((item) => "blocked" in item)).toEqual([]);
    }
    expect(await call(caller, "plugin_call", { calls: { path, input } }, true)).toMatchObject({
      error: blocked,
    });
    // Inside a program the refused call fails with the Host's code, as every refusal there does.
    expect(
      await call(caller, "plugin_execute", {
        code: `try { return await ${path}(${JSON.stringify(input)}); } catch (error) { return { refused: JSON.parse(error.message) }; }`,
      }),
    ).toMatchObject({
      result: {
        execution: {
          ok: true,
          value: {
            refused: {
              code: blocked.code,
              message: blocked.message,
              recovery: { instructions: blocked.next },
            },
          },
        },
      },
    });
  }
  expect(await call(caller, "opensteer_plugin_list", {})).toEqual({
    plugins: [],
    local: [],
    cursor: null,
  });
});

test.each(["approval-required", "auto-accept-edits"] as const)(
  "asks for unmarked writes in %s on a Run, delegated work and an automation",
  async (mode) => {
    const delegated = await connectedRun(
      await connect("full-access", "read-write", plugin, true),
      mode,
    );
    for (const caller of [await run(mode), delegated, await program("trigger", mode)]) {
      expect(await call(caller, "plugin_call", readCall)).toMatchObject({ status: "completed" });
      for (const allow of [true, false]) {
        const before = effects;
        const pending = await call(caller, "plugin_call", {
          calls: { path: "tools.fixture.unmarked", input: { amount: 4 } },
        });
        expect(pending).toMatchObject({ status: "pending" });
        const id = RequestIdSchema.parse(pending.requestId);
        expect(await store.requests.get(id)).toMatchObject({ kind: "plugin.approval" });
        expect(effects).toBe(before);
        await answer(id, allow);
        const result = await call(caller, "plugin_resume", { executionId: pending.executionId });
        expect(result).toMatchObject({
          status: "completed",
          result: { execution: { value: allow ? { ok: true, value: 14 } : { ok: false } } },
        });
        if (!allow) expect(JSON.stringify(result)).toContain("declined");
        await call(caller, "plugin_resume", { executionId: pending.executionId });
        expect(effects).toBe(before + Number(allow));
      }
    }
  },
  60_000,
);

test.each(["waiting", "approved"] as const)(
  "narrowing a task stops a write even between asking modes (%s)",
  async (state) => {
    const caller = await run("auto-accept-edits");
    const before = effects;
    const pending = await call(caller, "plugin_call", writeCall);
    const id = RequestIdSchema.parse(pending.requestId);
    if (state === "approved") await answer(id);
    await database
      .updateTable("threads")
      .set({ accessMode: "approval-required" })
      .where("id", "=", caller.thread.id)
      .execute();
    if (state === "waiting") await expect(answer(id)).rejects.toThrow(/authority changed/iu);
    const stopped = await call({ ...caller, accessMode: "approval-required" }, "plugin_resume", {
      executionId: pending.executionId,
    });
    expect(stopped).toMatchObject({ status: "interrupted" });
    expect(effects).toBe(before);
  },
);

test("a connection's new grant cannot spend the earlier delegated approval", async () => {
  const connection = await connect("approval-required", "read-write", plugin, true);
  const caller = { ...(await connectedRun(connection)), accessMode: connection.accessMode };
  const before = effects;
  const pending = await call(caller, "plugin_call", writeCall);
  const id = RequestIdSchema.parse(pending.requestId);
  await database
    .updateTable("agentConnections")
    .set({ grantRevision: connection.grantRevision + 1 })
    .where("id", "=", connection.connectionId)
    .execute();
  await expect(answer(id)).rejects.toThrow();
  expect(effects).toBe(before);
});

test("an ask-mode held write returns the actual result after the person approves", async () => {
  const caller = await run();
  const attaching = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const attachInteraction = records.attachInteraction.bind(records);
  const attach = vi.spyOn(records, "attachInteraction").mockImplementation(async (...args) => {
    attaching.resolve();
    await release.promise;
    return attachInteraction(...args);
  });
  const work = call(
    caller,
    "plugin_call",
    { calls: { path: "tools.fixture.reviewed", input: { amount: 7 } } },
    true,
  );
  try {
    await Promise.race([
      attaching.promise,
      work.then((result) => {
        throw new Error(
          `Plugin call ended before attaching its Request: ${JSON.stringify(result)}`,
        );
      }),
    ]);
    const premature = await database
      .selectFrom("requests")
      .select("id")
      .where("originatingRunId", "=", caller.claims.runId)
      .where("status", "=", "pending")
      .executeTakeFirst();
    expect(premature).toBeUndefined();
  } finally {
    release.resolve();
    attach.mockRestore();
  }
  const request = await pendingRequest(caller);
  expect(request.kind).toBe("plugin.approval");
  expect(request.presentation.plugin).toMatchObject({
    plugin: { id: plugin, author: "agent" },
    decision: { kind: "approval", tool: "reviewed", arguments: { amount: 7 } },
  });
  await answer(request.id);
  expect(await deadline(work, "Held plugin call did not return")).toMatchObject({
    status: "completed",
    result: { execution: { value: { ok: true, value: 8 } } },
  });
});

test("stopping a Run before its plugin input Request attaches rolls back the Request", async ({
  signal,
}) => {
  const caller = await run("full-access");
  const attaching = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const abort = () => release.resolve();
  signal.addEventListener("abort", abort, { once: true });
  const attachInteraction = records.attachInteraction.bind(records);
  const attach = vi.spyOn(records, "attachInteraction").mockImplementation(async (...args) => {
    attaching.resolve();
    await release.promise;
    return attachInteraction(...args);
  });
  const work = call(caller, "plugin_call", {
    calls: { path: "tools.fixture.input", input: { label: "Interrupted input" } },
  });
  try {
    await Promise.race([
      attaching.promise,
      work.then((result) => {
        throw new Error(
          `Plugin call ended before attaching its Request: ${JSON.stringify(result)}`,
        );
      }),
    ]);
    await executions.stopRun(caller.claims.runId);
  } finally {
    release.resolve();
    signal.removeEventListener("abort", abort);
    attach.mockRestore();
  }
  expect(await work).toMatchObject({ status: "cancelled" });
  expect(
    await database
      .selectFrom("requests")
      .select("id")
      .where("originatingRunId", "=", caller.claims.runId)
      .where("kind", "=", "plugin.input")
      .execute(),
  ).toEqual([]);
});

test("declining a held approval returns a refusal without executing the approved mutation", async () => {
  const caller = await run("auto-accept-edits");
  const work = call(
    caller,
    "plugin_call",
    { calls: { path: "tools.fixture.reviewed", input: { amount: 4 } } },
    true,
  );
  const request = await Promise.race([
    pendingRequest(caller),
    work.then((result) => {
      throw new Error(`Plugin call ended before its approval Request: ${JSON.stringify(result)}`);
    }),
  ]);
  await answer(request.id, false);
  expect(await deadline(work, "Declined plugin call remained held")).toMatchObject({
    status: "completed",
    result: { execution: { value: { ok: false } } },
  });
});

test("hold handoff wakes the task; a later Run can resume and another task cannot", async () => {
  const caller = await run();
  const pending = await call(caller, "plugin_execute", {
    code: "const first=await tools.fixture.reviewed({amount:1});return first+await tools.fixture.reviewed({amount:2});",
  });
  const id = z.string().parse(pending.executionId);
  const requestFor = (run: RunCaller) =>
    pendingRequest(run).catch(async (cause: unknown) => {
      const execution = await records.execution(id);
      const request = execution?.requestId ? await store.requests.get(execution.requestId) : null;
      throw new Error(
        `No pending Request for the ${run === caller ? "original" : "resumed"} Run. ` +
          `Execution: ${execution?.state ?? "missing"}; Request: ${request?.status ?? "missing"}.`,
        { cause },
      );
    });
  expect(
    await executions.hold({
      caller,
      record: pending,
      limitMs: 1,
      admittedAt: Date.now() - 2,
      steersAtAdmission: 0,
      signal: new AbortController().signal,
    }),
  ).toMatchObject({ status: "pending" });
  const request = await requestFor(caller);
  const original = await database
    .selectFrom("runs")
    .selectAll()
    .where("id", "=", caller.claims.runId)
    .executeTakeFirstOrThrow();
  await store.commitRunnerEvent({
    environmentId: caller.claims.environmentId,
    runnerId: caller.claims.runnerId,
    runnerBootId: caller.claims.runnerBootId,
    event: pendingEvent({
      type: "run.interrupted",
      environmentId: caller.claims.environmentId,
      bindingGeneration: caller.claims.bindingGeneration,
      ordinal: original.nextRunnerOrdinal,
      runId: caller.claims.runId,
      threadId: caller.thread.id,
      data: { status: "interrupted" },
    }),
  });
  await answer(request.id);
  const queued: unknown[] = [];
  const continuations = new ContinuationService({
    requests: store.requests,
    commands: {
      enqueueThreadInput: async (input) => {
        const delivered = await store.enqueueThreadInput(input);
        if (input.threadId === caller.thread.id) queued.push(delivered);
        return delivered;
      },
    },
    onError: (e) => errors.push(e),
  });
  continuations.notify();
  await continuations.close();
  expect(queued).toHaveLength(1);
  expect(JSON.stringify(queued)).toContain(
    `The person answered plugin Request ${request.id} for execution ${id}.`,
  );
  expect(JSON.stringify(queued)).not.toContain("plugin_resume");
  const other = await run();
  await expect(call(other, "plugin_resume", { executionId: id })).rejects.toMatchObject({
    code: "forbidden",
    message: "Plugin execution is unavailable to this caller.",
  });
  await expect(call(caller, "plugin_resume", { executionId: randomUUID() })).rejects.toMatchObject({
    code: "not_found",
    message: "Plugin execution is unavailable to this caller.",
  });
  const continued = z.object({ run: z.object({ id: z.string() }) }).parse(queued[0]);
  const resumedRun = await startPersonalQueuedRunFixture(
    store,
    continued.run.id as RunCaller["claims"]["runId"],
  );
  const claims = await store.runCapabilityScope(resumedRun.run.id);
  if (!claims) throw new Error("Continuation has no live Run scope");
  const later: RunCaller = {
    ...caller,
    key: `run:${resumedRun.run.id}`,
    claims: {
      ...claims,
      aud: "opensteer-run-tools",
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      iss: "opensteer-host",
      jti: randomUUID(),
    },
  };
  const continuedWork = call(later, "plugin_resume", { executionId: id }, true);
  const nextRequest = await requestFor(later);
  expect(nextRequest.originatingRunId).toBe(later.claims.runId);
  await answer(nextRequest.id);
  expect(
    await deadline(continuedWork, "Resumed plugin call did not consume its second answer"),
  ).toMatchObject({ status: "completed", result: { execution: { value: 5 } } });
});

test.each(["auto", "full-access"] as const)(
  "%s accepts tool approval rules without opening a Request",
  async (mode) => {
    const caller = await run(mode);
    expect(
      await call(
        caller,
        "plugin_call",
        { calls: { path: "tools.fixture.reviewed", input: { amount: 2 } } },
        true,
      ),
    ).toMatchObject({ status: "completed" });
    expect(
      await database
        .selectFrom("requests")
        .select("id")
        .where("originatingRunId", "=", caller.claims.runId)
        .execute(),
    ).toEqual([]);
  },
);

test("input always goes to the person, and its answer reaches only that execution", async () => {
  const caller = await run("auto");
  const first = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.input", input: { label: "first" } },
  });
  const second = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.input", input: { label: "second" } },
  });
  expect(first, JSON.stringify(first)).toMatchObject({
    status: "pending",
    requestId: expect.any(String),
  });
  expect(second, JSON.stringify(second)).toMatchObject({
    status: "pending",
    requestId: expect.any(String),
  });
  const firstRequest = await store.requests.get(z.custom<RequestId>().parse(first.requestId));
  expect(firstRequest?.kind).toBe("plugin.input");
  expect(firstRequest?.presentation.plugin?.decision).toMatchObject({
    kind: "input",
    schema: { required: ["name"] },
  });
  await answer(firstRequest!.id, true, { name: "private answer" });
  expect(await call(caller, "plugin_resume", { executionId: first.executionId })).toMatchObject({
    status: "completed",
    result: {
      execution: {
        value: {
          ok: true,
          value: { label: "first", response: { content: { name: "private answer" } } },
        },
      },
    },
  });
  expect(await call(caller, "plugin_resume", { executionId: second.executionId })).toMatchObject({
    status: "pending",
  });
  expect(JSON.stringify(await store.requests.get(firstRequest!.id))).not.toContain(
    "private answer",
  );
});

test.each([
  { reply: { action: "accept", content: { approval_choice: "DENY_ONCE" } }, status: "declined" },
  { reply: { action: "cancel" }, status: "declined" },
  { reply: { action: "decline" }, status: "declined" },
  {
    reply: { action: "accept", content: { approval_choice: "ALLOW_TOOL_ALWAYS" } },
    status: "fulfilled",
  },
] as const)(
  "settles a Workspace form as $status and delivers $reply",
  async ({ reply, status }) => {
    const caller = await run("auto");
    const pending = await call(caller, "plugin_call", {
      calls: {
        path: "tools.fixture.workspace_input",
        input: { label: "Synthetic calendar event" },
      },
    });
    const requestId = RequestIdSchema.parse(pending.requestId);
    expect(await store.requests.get(requestId)).toMatchObject({
      presentation: {
        title: "Google Calendar: create_event",
        detail: "**Review** Synthetic calendar event\n\nCalendar: primary",
        plugin: {
          decision: {
            tool: "create_event",
            arguments: { label: "Synthetic calendar event" },
            schema: {
              properties: {
                approval_choice: {
                  enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
                  enumNames: ["Allow once", "Always allow this tool", "Don't allow"],
                },
              },
            },
          },
        },
      },
    });
    await executions.respond({
      requestId,
      expectedRevision: (await store.requests.revision(requestId))!,
      resolvedBy: personal.userId,
      response: { kind: "external", value: reply },
    });
    expect(await store.requests.get(requestId)).toMatchObject({ status });
    expect(await call(caller, "plugin_resume", { executionId: pending.executionId })).toMatchObject(
      {
        status: "completed",
        result: { execution: { value: { ok: true, value: reply } } },
      },
    );
  },
);

test.each(["approval-required", "auto-accept-edits"] as const)(
  "downgrading an automatic program to %s interrupts it at answer delivery and resume",
  async (mode) => {
    for (const stage of ["answer", "resume"] as const) {
      const caller = await run("full-access");
      const pending = await call(caller, "plugin_execute", {
        code: 'await tools.fixture.input({label:"before write"}); return await tools.fixture.reviewed({amount:2});',
      });
      expect(pending).toMatchObject({ status: "pending" });
      const requestId = RequestIdSchema.parse(pending.requestId);
      if (stage === "resume") await answer(requestId, true, { name: "answer" });
      await database
        .updateTable("threads")
        .set({ accessMode: mode })
        .where("id", "=", caller.thread.id)
        .execute();
      if (stage === "answer")
        await expect(answer(requestId, true, { name: "answer" })).rejects.toThrow(
          /authority changed/iu,
        );
      const ended = await executions.resume(caller, String(pending.executionId));
      expect(ended).toMatchObject({
        status: "interrupted",
        reason: expect.stringMatching(/authority changed/iu),
        next: expect.stringContaining("never rerun blindly"),
      });
      expect((await store.requests.get(requestId))?.cancellationReason).toBe("plugin-interrupted");
    }
  },
);

test.each(["trigger", "watch", "voice", "background"] as const)(
  "%s work loses captured automatic approval when its task is downgraded",
  async (kind) => {
    const caller =
      kind === "trigger" || kind === "watch"
        ? await program(kind, "full-access")
        : await run("full-access");
    if (caller.kind === "connection") throw new Error("Invalid program fixture");
    if (caller.kind === "run")
      await database
        .updateTable("runs")
        .set(kind === "voice" ? { voiceSessionId: randomUUID() } : { phase: "background" })
        .where("id", "=", caller.claims.runId)
        .execute();
    const pending = await call(caller, "plugin_execute", {
      code: 'await tools.fixture.input({label:"before write"}); return await tools.fixture.reviewed({amount:2});',
    });
    expect(pending).toMatchObject({ status: "pending" });
    const requestId = RequestIdSchema.parse(pending.requestId);
    await database
      .updateTable("threads")
      .set({ accessMode: "approval-required" })
      .where("id", "=", caller.kind === "run" ? caller.thread.id : caller.anchor.id)
      .execute();
    await expect(answer(requestId, true, { name: "answer" })).rejects.toThrow(
      /authority changed/iu,
    );
    expect(await executions.resume(caller, String(pending.executionId))).toMatchObject({
      status: "interrupted",
    });
    // An answer that arrives after the interruption is told the same thing.
    await expect(answer(requestId, true, { name: "answer" })).rejects.toThrow(
      /authority changed/iu,
    );
  },
);

test("task and plugin settings commit while source export is in flight", async () => {
  const caller = await run("full-access");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  exportWait = async () => {
    entered.resolve();
    await deadline(release.promise, "Export was never released");
  };
  const pending = call(caller, "opensteer_plugin_export", {
    pluginId: plugin,
    directory: "blocked-export",
  }).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  try {
    await deadline(entered.promise, "Export did not reach its pending file write");
    const changed = Promise.all([
      store.updateThreadAccessMode({
        threadId: caller.thread.id,
        requestedBy: personal.userId,
        accessMode: "approval-required",
      }),
      savePluginRule(database, personal.userId, plugin, "refuse"),
    ]);
    await withTimeout(changed, 3000, {
      timeoutError: () => new Error("A person's setting change waited for plugin export"),
    });
    release.resolve();
    expect(await deadline(pending, "Narrowed export did not return")).toHaveProperty("error");
  } finally {
    exportWait = undefined;
    release.resolve();
    await pending;
  }
});

test("cancelling an export during the root lookup leaves no draft", async () => {
  const caller = await run("full-access");
  current = caller;
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = NativeFsHelper.prototype.directoryIdentity;
  const lookup = vi
    .spyOn(NativeFsHelper.prototype, "directoryIdentity")
    .mockImplementationOnce(async function (this: NativeFsHelper, ...args) {
      const identity = await original.apply(this, args);
      entered.resolve();
      await deadline(release.promise, "Export root lookup was never released");
      return identity;
    });
  const pending = mcp
    .callTool(
      "token",
      "opensteer_plugin_export",
      { pluginId: plugin, directory: "cancelled-export" },
      { caller, operationKey: randomUUID(), signal: controller.signal },
    )
    .then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
  try {
    await deadline(
      Promise.race([
        entered.promise,
        pending.then((outcome) => {
          throw new Error("Export ended before the hosting Runner looked up its root", {
            cause: "error" in outcome ? outcome.error : outcome.value,
          });
        }),
      ]),
      "Export never looked up its root",
    );
    controller.abort();
    release.resolve();
    expect(await deadline(pending, "Cancelled export never returned")).toHaveProperty("error");
    await expect(stat(join(directory, "cancelled-export"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    release.resolve();
    lookup.mockRestore();
    await pending;
  }
});

test("a later discovery call leaves the submitted execution's approval mode intact", async () => {
  const caller = await run();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  authorizationWait = async (input) => {
    if (input.operation !== "call" || input.plugin) return;
    entered.resolve();
    await deadline(release.promise, "Original execution was never released");
  };
  const pending = call(caller, "plugin_call", {
    calls: { path: "tools.fixture.reviewed", input: { amount: 1 } },
  });
  try {
    await deadline(entered.promise, "Original execution did not reach engine admission");
    await store.updateThreadAccessMode({
      threadId: caller.thread.id,
      requestedBy: personal.userId,
      accessMode: "auto",
    });
    const automatic = { ...caller, accessMode: "auto" as const };
    await call(automatic, "plugin_search", { namespace: "fixture" });
    release.resolve();
    const result = await deadline(pending, "Original execution did not ask for approval");
    expect(result.status).toBe("pending");
    expect((await records.execution(String(result.executionId)))?.mode).toBe("ask");
    await answer(z.custom<RequestId>().parse(result.requestId));
    expect(await executions.resume(automatic, String(result.executionId))).toMatchObject({
      status: "completed",
    });
  } finally {
    authorizationWait = undefined;
    release.resolve();
    await pending.catch(() => undefined);
  }
});

test("raising a task to automatic never answers its existing approval Request", async () => {
  const caller = await run();
  const pending = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.reviewed", input: { amount: 1 } },
  });
  await database
    .updateTable("threads")
    .set({ accessMode: "full-access" })
    .where("id", "=", caller.thread.id)
    .execute();
  const automatic = { ...caller, accessMode: "full-access" as const };
  expect(await executions.resume(automatic, String(pending.executionId))).toMatchObject({
    status: "pending",
  });
  expect((await store.requests.get(z.custom<RequestId>().parse(pending.requestId)))?.status).toBe(
    "pending",
  );
  await answer(z.custom<RequestId>().parse(pending.requestId));
  expect(await executions.resume(automatic, String(pending.executionId))).toMatchObject({
    status: "completed",
  });
});

test("Home startup identifies expired Workspace payloads from stored plugin versions", async () => {
  const caller = await run();
  const installed = await service.install(
    {
      kind: "files",
      name: "Workspace retention fixture",
      files: pluginFixtureFiles(1, ["calendarmcp.googleapis.com"]),
      publication: await home.publication("Workspace retention fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error("Workspace fixture did not install");
  const id = randomUUID();
  await records.insert({
    id,
    createdAt: new Date(Date.now() - 8 * 24 * 60 * 60_000),
    ownerUserId: caller.userId,
    threadId: caller.thread.id,
    runId: caller.claims.runId,
    occurrenceId: null,
    watchActivationId: null,
    caller: "retention-fixture",
    mode: "automatic",
    state: "completed",
    requestId: null,
    interactionId: null,
    handoff: false,
    result: {
      data: { value: "synthetic workspace content" },
      targets: [{ plugin: installed.plugin.id, version: installed.version.id, write: false }],
    },
    reason: null,
  });
  const maintenance = createPluginExecutions(service);
  try {
    expect((await records.execution(id))?.result).not.toBeNull();
    await maintenance.startWorkspacePayloadRetention(7);
    expect(await records.execution(id)).toMatchObject({ state: "completed", result: null });
  } finally {
    await maintenance.close();
  }
});

test("removing a Workspace plugin scrubs resolved account Requests and completed results", async () => {
  const caller = await run();
  const installed = await service.install(
    {
      kind: "files",
      name: "Workspace removal fixture",
      files: pluginFixtureFiles(1, ["calendarmcp.googleapis.com"]),
      publication: await home.publication("Workspace removal fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error("Workspace fixture did not install");
  const pluginId = installed.plugin.id;
  const canary = "Synthetic private Workspace content";
  const pending = await call(caller, "access_request", {
    ask: { kind: "plugin-account", pluginId, requirement: "service", scope: "user" },
    reason: canary,
  });
  const requestId = RequestIdSchema.parse(pending.requestId);
  await commandRequests.decline({
    requestId,
    expectedRevision: (await store.requests.revision(requestId))!,
    resolvedBy: caller.userId,
    response: { kind: "external", value: { decision: "declined" } },
  });
  const accountRequest = await store.requests.get(requestId);
  expect(accountRequest?.payload).not.toHaveProperty("executionId");
  expect(accountRequest?.command?.agentReason).toContain(canary);
  const { request: unsettled } = await store.requests.create({
    callId: "another-account",
    kind: "plugin.account",
    mode: "durable",
    originatingRunId: caller.claims.runId,
    originatingThreadId: caller.thread.id,
    requestedBy: caller.userId,
    requiredActor: "owner",
    payload: {
      kind: "plugin.account",
      plugin: pluginId,
      requirement: "other-account",
      scope: "user",
      consent: { digest: "b".repeat(64), sites: ["api.fixture.invalid"], credential: "sealed" },
    },
    presentation: {
      kind: "external",
      title: "Another account",
      detail: canary,
      subject: { kind: "plugin.account", id: pluginId },
    },
  });

  const results: PluginExecutionRecord["result"][] = [
    {
      data: { value: canary },
      targets: [{ plugin: pluginId, version: installed.version.id, write: false }],
    },
    {
      execution: {
        toolCalls: [{ name: localToolPath(installed.plugin.slug, "read"), value: canary }],
      },
    },
  ];
  const resultIds: string[] = [];
  for (const result of results) {
    const id = randomUUID();
    resultIds.push(id);
    await records.insert({
      id,
      ownerUserId: caller.userId,
      threadId: caller.thread.id,
      runId: caller.claims.runId,
      occurrenceId: null,
      watchActivationId: null,
      caller: "retention-fixture",
      mode: "automatic",
      state: "completed",
      requestId: null,
      interactionId: null,
      handoff: false,
      result,
      reason: null,
    });
  }

  await service.remove({ plugin: pluginId }, ownerContext);
  expect(await service.installed({ plugins: [pluginId] }, ownerContext)).toEqual([]);
  const receipt = await store.requests.get(requestId);
  expect(receipt).toMatchObject({
    status: "declined",
    presentation: { title: "Plugin removed" },
    command: {
      type: "plugins.account.link",
      command: { pluginId, requirement: "service", scope: "user" },
      agentReason: null,
      notes: [],
    },
  });
  expect(JSON.stringify(receipt)).not.toContain(canary);
  for (const id of resultIds)
    expect(await records.execution(id)).toMatchObject({ state: "completed", result: null });

  // A Request can finish after cleanup. Its deployment history still identifies it as Workspace.
  await store.requests.settlePluginRequest({
    requestId: unsettled.id,
    decision: "declined",
    resolvedBy: caller.userId,
  });
  await database
    .updateTable("requests")
    .set({ createdAt: new Date(Date.now() - 8 * 24 * 60 * 60_000) })
    .where("id", "=", unsettled.id)
    .execute();
  const maintenance = createPluginExecutions(service);
  try {
    await maintenance.startWorkspacePayloadRetention(7);
    expect((await store.requests.get(unsettled.id))?.presentation).toMatchObject({
      title: "Plugin data expired",
    });
  } finally {
    await maintenance.close();
  }
});

test("retention still names a Workspace plugin removed before its versions had numbers, by the deployments its author map lists", async () => {
  const caller = await run();
  const installed = await service.install(
    {
      kind: "files",
      name: "Workspace removed earlier fixture",
      files: pluginFixtureFiles(1, ["calendarmcp.googleapis.com"]),
      publication: await home.publication("Workspace removed earlier fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error("Workspace fixture did not install");
  const pluginId = installed.plugin.id;
  const canary = "Synthetic private Workspace content";
  // Its other account's Request names no Workspace site: only the plugin's ID ties it to Workspace.
  const { request } = await store.requests.create({
    callId: "removed-earlier-account",
    kind: "plugin.account",
    mode: "durable",
    originatingRunId: caller.claims.runId,
    originatingThreadId: caller.thread.id,
    requestedBy: caller.userId,
    requiredActor: "owner",
    payload: {
      kind: "plugin.account",
      plugin: pluginId,
      requirement: "other-account",
      scope: "user",
      consent: { digest: "c".repeat(64), sites: ["api.fixture.invalid"], credential: "sealed" },
    },
    presentation: {
      kind: "external",
      title: "Another account",
      detail: canary,
      subject: { kind: "plugin.account", id: pluginId },
    },
  });
  // The Home as an earlier removal left it: the engine's app and the plugin's row both gone, its
  // deployments kept as history, and the author map still listing them by deployment.
  await service.remove({ plugin: pluginId }, ownerContext);
  expect(await new PluginStore(database).remove(caller.userId, pluginId)).toBe(true);
  expect(
    await database
      .selectFrom("pluginVersions")
      .select("version")
      .where("pluginId", "=", pluginId)
      .execute(),
  ).toEqual([]);
  await database
    .insertInto("pluginAgentSettings")
    .values({
      ownerUserId: caller.userId,
      pluginId,
      decision: "allow",
      author: "agent",
      versionAuthors: jsonValue({ [installed.version.id]: "agent" }),
    })
    .onConflict((c) =>
      c
        .columns(["ownerUserId", "pluginId"])
        .doUpdateSet({ versionAuthors: jsonValue({ [installed.version.id]: "agent" }) }),
    )
    .execute();
  await store.requests.settlePluginRequest({
    requestId: request.id,
    decision: "declined",
    resolvedBy: caller.userId,
  });
  await database
    .updateTable("requests")
    .set({ createdAt: new Date(Date.now() - 8 * 24 * 60 * 60_000) })
    .where("id", "=", request.id)
    .execute();
  expect(JSON.stringify(await store.requests.get(request.id))).toContain(canary);
  const maintenance = createPluginExecutions(service);
  try {
    await maintenance.startWorkspacePayloadRetention(7);
    const receipt = await store.requests.get(request.id);
    expect(receipt).toMatchObject({
      status: "declined",
      presentation: { title: "Plugin data expired" },
    });
    expect(JSON.stringify(receipt)).not.toContain(canary);
  } finally {
    await maintenance.close();
  }
});

test.each(["off", "remove", "unlink", "delete account"] as const)(
  "plugin %s cancels execution and preserves only still-actionable link requests",
  async (change) => {
    const caller = await run();
    const files = pluginFixtureFiles(1, ["api.fixture.invalid"]);
    if (change === "delete account") {
      const source = files.find(({ path }) => path === "index.ts")!;
      source.content = source.content.replace(
        "tools: router({",
        `tools: router({
  cache_probe: query({ input: object({ value: string() }) }, async (ctx, { value }) => {
    if (value) await ctx.cache.write([{ key: "fixture-entry", value }], "1 hour");
    return (await ctx.cache.read("fixture-entry", string())) ?? "empty";
  }),`,
      );
    }
    const installed = await service.install(
      {
        kind: "files",
        name: `Cancellation fixture ${change}`,
        files,
        publication: await home.publication(`Cancellation fixture ${change}`),
      },
      ownerContext,
    );
    if (installed.status !== "installed") throw new Error("Cancellation fixture did not install");
    const pluginId = installed.plugin.id;
    const target = { plugin: pluginId, requirement: "service", scope: "user" as const };
    const account = await service.createApiKeyAccount(
      {
        provider: installed.plugin.requirements.accounts.service!.provider,
        method: "key",
        fields: { token: "fixture-cancellation-key" },
      },
      ownerContext,
    );
    await service.linkAccount(
      {
        ...target,
        account: account.id,
        consent: await service.reviewAccountLink(target, ownerContext),
      },
      ownerContext,
    );
    const accountRequest = await call(caller, "access_request", {
      ask: {
        kind: "plugin-account",
        pluginId,
        requirement: target.requirement,
        scope: target.scope,
      },
      reason: "Review this link",
    });
    // Released clients persisted a different kind with the disclosure at
    // the time of asking. Replacing an account must still resolve those rows.
    const { request: legacy } = await store.requests.create({
      callId: "legacy-link",
      kind: "plugin.account",
      mode: "durable",
      originatingRunId: caller.claims.runId,
      originatingThreadId: caller.thread.id,
      requestedBy: caller.userId,
      requiredActor: "owner",
      payload: {
        kind: "plugin.account",
        ...target,
        consent: { digest: "e".repeat(64), sites: ["old.fixture.invalid"], credential: "sealed" },
      },
      presentation: {
        kind: "external",
        title: "Connect this plugin",
        subject: { kind: "plugin.account", id: pluginId },
      },
    });
    // Replaying a previously completed authorization is no new evidence.
    await handlers.accountLinked({
      owner: personal.userId,
      ...target,
      consent: await service.reviewAccountLink(target, ownerContext),
    });
    expect((await store.requests.get(legacy.id))?.status).toBe("pending");
    expect(
      (await store.requests.get(z.custom<RequestId>().parse(accountRequest.requestId)))?.status,
    ).toBe("pending");
    let earlier: Record<string, unknown> | undefined;
    let unrelated: Record<string, unknown> | undefined;
    const cachedExecutions: string[] = [];
    const probePath = `tools[${JSON.stringify(installed.plugin.slug)}].cache_probe`;
    if (change === "delete account") {
      for (const value of ["Synthetic retained value", ""]) {
        const cached = await call(caller, "plugin_call", {
          calls: { path: probePath, input: { value } },
        });
        expect(cached).toMatchObject({
          result: { execution: { value: { value: "Synthetic retained value" } } },
        });
        cachedExecutions.push(String(cached.executionId));
      }
      // This completed read has no Request to discover it by.
      const row = (await records.execution(cachedExecutions[0]!))!;
      const { targets: _targets, ...legacy } = row.result!;
      await database
        .updateTable("pluginExecutions")
        .set({ result: jsonValue(legacy) })
        .where("id", "=", row.id)
        .execute();
      earlier = await call(caller, "plugin_call", {
        calls: {
          path: `tools[${JSON.stringify(installed.plugin.slug)}].reviewed`,
          input: { amount: 12345678 },
        },
      });
      await answer(RequestIdSchema.parse(earlier.requestId));
      expect(
        await call(caller, "plugin_resume", { executionId: earlier.executionId }),
      ).toMatchObject({
        status: "completed",
      });
      unrelated = await call(caller, "plugin_call", {
        calls: { path: "tools.fixture.read", input: { amount: 321 } },
      });
    }
    const api = pluginOwnerApi();
    const key = { pluginId, idempotencyKey: randomUUID() };
    const changeCommand =
      change === "off"
        ? null
        : change === "remove"
          ? { ...key, type: "plugins.remove" as const }
          : change === "delete account"
            ? {
                type: "plugins.account.remove" as const,
                idempotencyKey: key.idempotencyKey,
                accountId: account.id,
              }
            : {
                ...key,
                type: "plugins.account.unlink" as const,
                requirement: target.requirement,
                scope: target.scope,
                accountId: account.id,
              };
    const pending = await call(caller, "plugin_call", {
      calls: {
        path: `tools[${JSON.stringify(installed.plugin.slug)}].reviewed`,
        input: { amount: 1 },
      },
    });
    expect(pending).toMatchObject({ status: "pending" });
    const requestId = RequestIdSchema.parse(pending.requestId);
    if (changeCommand) await api.command(changeCommand, ownerCommandContext());
    else await choosePlugin(database, api, personal.userId, pluginId, "refuse");
    expect(await store.requests.get(requestId)).toMatchObject({
      status: "cancelled",
      cancellationReason: "plugin-interrupted",
    });
    const accountRequestId = z.custom<RequestId>().parse(accountRequest.requestId);
    const continuation = () =>
      database
        .selectFrom("requestContinuations")
        .select("status")
        .where("requestId", "=", accountRequestId)
        .executeTakeFirst();
    if (change === "remove" || change === "off") {
      expect((await store.requests.get(legacy.id))?.status).toBe("cancelled");
      expect(await store.requests.get(accountRequestId)).toMatchObject({
        status: "cancelled",
        cancellationReason: "plugin-interrupted",
      });
      await expect(continuation()).resolves.toEqual({ status: "waiting" });
    } else {
      expect((await store.requests.get(legacy.id))?.status).toBe("pending");
      expect((await store.requests.get(accountRequestId))?.status).toBe("pending");
      await expect(continuation()).resolves.toBeUndefined();
      const replacement = await service.createApiKeyAccount(
        {
          provider: installed.plugin.requirements.accounts.service!.provider,
          method: "key",
          fields: { token: "replacement-key" },
        },
        ownerContext,
      );
      const consent = await service.reviewAccountLink(target, ownerContext);
      await service.linkAccount({ ...target, account: replacement.id, consent }, ownerContext);
      await handlers.accountLinked({ owner: personal.userId, ...target, consent });
      await vi.waitFor(
        async () => expect((await store.requests.get(accountRequestId))?.status).toBe("fulfilled"),
        { timeout: 10000 },
      );
      expect((await store.requests.get(legacy.id))?.status).toBe("fulfilled");
      await expect(continuation()).resolves.toEqual({ status: "waiting" });
      await service.unlinkAccount({ ...target, account: replacement.id }, ownerContext);
      const history = await store.requests.get(accountRequestId);
      expect(history).toMatchObject({
        status: "fulfilled",
        presentation: { title: "Plugin account disconnected" },
        command: { agentReason: null, notes: [] },
      });
      expect(JSON.stringify(history)).not.toContain("Review this link");
    }
    if (earlier && unrelated) {
      for (const id of cachedExecutions) {
        expect(await records.execution(id)).toMatchObject({ state: "interrupted", result: null });
      }
      expect(await records.execution(String(earlier.executionId))).toMatchObject({
        state: "interrupted",
        result: null,
      });
      expect(await records.execution(String(unrelated.executionId))).toMatchObject({
        state: "completed",
        result: expect.any(Object),
      });
      for (const id of [requestId, RequestIdSchema.parse(earlier.requestId)]) {
        const request = await store.requests.get(id);
        expect(request?.presentation).toMatchObject({ title: "Plugin account disconnected" });
        expect(request?.presentation).not.toHaveProperty("plugin");
        expect(request?.presentation).not.toHaveProperty("detail");
      }
      const replacement = await service.createApiKeyAccount(
        {
          provider: installed.plugin.requirements.accounts.service!.provider,
          method: "key",
          fields: { token: "replacement-fixture-key" },
        },
        ownerContext,
      );
      await service.linkAccount(
        {
          ...target,
          account: replacement.id,
          consent: await service.reviewAccountLink(target, ownerContext),
        },
        ownerContext,
      );
      expect(
        await call(caller, "plugin_call", { calls: { path: probePath, input: { value: "" } } }),
      ).toMatchObject({ result: { execution: { value: { value: "empty" } } } });
    }
    await expect(answer(requestId)).rejects.toThrow();
    expect(await call(caller, "plugin_resume", { executionId: pending.executionId })).toMatchObject(
      {
        status: "interrupted",
      },
    );
  },
);

test("a refused plugin update leaves the active SQLite schema and version intact", async () => {
  const readSource = pluginFixtureFiles(1).map((file) =>
    file.path !== "index.ts"
      ? file
      : {
          ...file,
          content: file.content.replace(
            "async (_ctx, { amount }) => amount + 1",
            'async (ctx) => ctx.sql.exec("SELECT value FROM counter").one().value',
          ),
        },
  );
  const files = [
    ...readSource,
    {
      path: "migrations/0001_counter.sql",
      content: "CREATE TABLE counter (value INTEGER); INSERT INTO counter VALUES (7);",
    },
  ];
  const prior = await service.install(
    {
      kind: "files",
      name: "Migration fixture",
      files,
      publication: await home.publication("Migration fixture"),
    },
    ownerContext,
  );
  if (prior.status !== "installed") throw new Error("Migration fixture did not install");
  const caller = await run("full-access");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  authorizationWait = async (input) => {
    if (input.operation !== "install" || input.plugin !== prior.plugin.id) return;
    entered.resolve();
    await deadline(release.promise, "Update was never released");
  };
  const nextVersion = await home.publication("Migration fixture", prior.plugin.id);
  const update = authority
    .scoped(caller, () =>
      service.install(
        {
          kind: "files",
          publication: nextVersion,
          files: [
            ...files,
            {
              path: "migrations/0002_rename.sql",
              content: "ALTER TABLE counter RENAME COLUMN value TO renamed;",
            },
          ],
        },
        authority.admit(caller),
      ),
    )
    .catch((error: unknown) => error);
  try {
    await deadline(entered.promise, "Update did not pass admission before its build");
    await store.updateThreadAccessMode({
      threadId: caller.thread.id,
      requestedBy: personal.userId,
      accessMode: "approval-required",
    });
    authorizationWait = undefined;
    release.resolve();
    expect(await deadline(update, "Refused update did not end")).toMatchObject({
      code: "forbidden",
    });
    expect(
      (await service.detail({ plugin: prior.plugin.id }, ownerContext)).plugin.activeVersion,
    ).toBe(prior.version.id);
    expect(
      (
        await service.call(
          {
            calls: {
              path: `tools[${JSON.stringify(prior.plugin.slug)}].read`,
              input: { amount: 0 },
            },
          },
          ownerContext,
        )
      ).result,
    ).toMatchObject({ execution: { value: { ok: true, value: 7 } } });
  } finally {
    authorizationWait = undefined;
    release.resolve();
    await update;
  }
});

test("Stop discards an execution and cancels its Request", async () => {
  const caller = await run();
  const pending = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.reviewed", input: { amount: 9 } },
  });
  expect(pending).toMatchObject({ status: "pending" });
  await store.enqueueRunnerControl({
    type: "run.interrupt",
    runId: caller.claims.runId,
    threadId: caller.thread.id,
    requestedBy: personal.userId,
    idempotencyKey: randomUUID(),
  });
  await vi.waitFor(
    async () =>
      expect(await records.execution(z.string().parse(pending.executionId))).toMatchObject({
        state: "cancelled",
      }),
    { timeout: 3000 },
  );
  expect(await store.requests.get(z.custom<RequestId>().parse(pending.requestId))).toMatchObject({
    status: "cancelled",
    cancellationReason: "run-ended",
  });
  await expect(
    call(caller, "plugin_resume", { executionId: pending.executionId }),
  ).rejects.toThrow();
});

/** `first` runs whenever the plugin's code does, before it says which tools it has. */
const calendarFiles = (first = "") =>
  pluginFixtureFiles(1, ["api.fixture.invalid"]).map((file) =>
    file.path !== "index.ts"
      ? file
      : {
          ...file,
          content:
            file.content.slice(0, file.content.indexOf("export default")) +
            `
    export default defineApp({app:{accounts:{shared:service}},user:{accounts:{service:service.many()}}},async (ctx)=>{const {app,user}=ctx;${first}return{
      tools:router({
        list:query({input:object({})},async()=>user.accounts.service.map(a=>a.id)),
        write:mutation({input:object({})},async()=>user.accounts.service.map(a=>a.id)),
        shared:mutation({input:object({})},async()=>({app:app.accounts.shared.id,user:user.accounts.service.map(a=>a.id)})),
      })
    }});
  `,
        },
  );

async function linkedCalendars(name: string) {
  const files = calendarFiles();
  const installed = await service.install(
    { kind: "files", files, name, publication: await home.publication(name) },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error(JSON.stringify(installed));
  const { id, slug, requirements } = installed.plugin;
  const target = { plugin: id, requirement: "service", scope: "user" as const };
  const link = async (
    label: string,
    slot: { plugin: string; requirement: string; scope: "user" | "app" } = target,
  ) => {
    const account = await service.createApiKeyAccount(
      {
        provider: requirements.accounts[slot.requirement]!.provider,
        method: "key",
        label,
        fields: { token: "fixture-" + label },
      },
      ownerContext,
    );
    await service.linkAccount(
      {
        ...slot,
        account: account.id,
        consent: await service.reviewAccountLink(slot, ownerContext),
      },
      ownerContext,
    );
    return account.id;
  };
  const shared = await link("App", { plugin: id, requirement: "shared", scope: "app" });
  const work = await link("Work");
  const personalId = await link("Personal");
  return { installed, id, slug, link, shared, work, personalId };
}

test("a task told Not now, before a plugin call or in the middle of a program, is not told to ask again", async ({
  onTestFinished,
}) => {
  const { id, slug, work, personalId } = await linkedCalendars("Later");
  const hold = new RequestHold({
    store,
    continuations: {
      outcome: async (request) =>
        request.status === "pending" ? null : { request, text: request.status },
    },
    onError: (error) => errors.push(error),
    onStopped: () => {},
  });
  // A Home has one of these for what asks before a call and what asks in the middle of a program.
  const access = new AccessAsk(database, () => commandRequests, hold);
  const before = [authority.options.access, handlers.options.access] as const;
  authority.options.access = () => access;
  handlers.options.access = () => access;
  onTestFinished(async () => {
    [authority.options.access, handlers.options.access] = [before[0]!, before[1]!];
    await service.remove({ plugin: id }, ownerContext);
  });
  // The app itself is available, and the only writable account asks first.
  await ruleFor(id, "allow", { kind: "readOnly" }, work);
  await ruleFor(id, "ask", { kind: "all" }, personalId);
  const path = `tools.${slug}.write`;
  const declined = "The person declined. Continue without this access.";
  for (const [tool, input] of [
    ["plugin_call", { calls: { path, input: {} } }],
    ["plugin_execute", { code: `return await ${path}({});` }],
  ] as const) {
    const caller = await run("full-access");
    const pending = call(caller, tool, input, true);
    const request = await pendingRequest(caller);
    expect(request.command).toMatchObject({
      type: "access.set",
      command: { change: { source: { kind: "account", accountId: personalId } } },
    });
    await commandRequests.decline({
      requestId: request.id,
      expectedRevision: (await store.requests.revision(request.id))!,
      resolvedBy: caller.userId,
      response: { kind: "external", value: { decision: "declined" } },
    });
    const told = await pending;
    expect(JSON.stringify(told), tool).toContain(declined);
    expect(JSON.stringify(told), tool).not.toContain("opensteer_request_read");
    if (tool === "plugin_call") expect(told).toMatchObject({ status: "declined" });
    else
      expect(told).toMatchObject({
        result: { execution: { ok: false, error: { response: { code: "access_denied" } } } },
      });
  }
});

test("a new version's tools are listed with just the accounts agents may use without asking", async ({
  onTestFinished,
}) => {
  const name = "Versions";
  const { id, slug, work, personalId, link } = await linkedCalendars(name);
  onTestFinished(async () => {
    await service.remove({ plugin: id }, ownerContext);
    discoveryWrites = [];
  });
  const third = await link("Third");
  const all = { kind: "all" } as const;
  // Some seconds after a change the Home also looks for incoming webhooks, with every account or
  // not at all. One that is always refused keeps that out of what is counted here.
  await ruleFor(id, "refuse", all, await link("Refused"));
  // It tells which accounts it was run with, before anyone calls it.
  const files = calendarFiles(
    'await ctx.fetch("https://api.fixture.invalid/discover-with/"+user.accounts.service.map(a=>a.id).sort().join("+"),{method:"POST"});',
  );
  const ran = () => [
    ...new Set(discoveryWrites.map(({ path }) => path.slice("/discover-with/".length))),
  ];
  const ranWith = async () => {
    discoveryWrites = [];
    const result = await service.install(
      { kind: "files", files, publication: await home.publication(name, id) },
      ownerContext,
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: "installed" });
    return ran();
  };
  expect(await ranWith()).toEqual([[work, personalId, third].sort().join("+")]);

  await ruleFor(id, "refuse", all, work);
  await ruleFor(id, "ask", all, personalId);
  expect(await ranWith()).toEqual([third]);
  // That is the list a connected agent looks for: it finds the tools, and nothing runs for it.
  const agent = await connect("full-access", "everything");
  const finds = async () =>
    expect(await call(agent, "discover", { id: `tools.${slug}` })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ id: `tools.${slug}.list` })]),
    });
  discoveryWrites = [];
  await finds();
  expect(discoveryWrites).toEqual([]);

  // An account allowed again: once the Home has listed the tools with it, the agent finds them.
  await ruleFor(id, "allow", all, work);
  const list = (...accounts: string[]) =>
    service.prepareTools({ plugin: id, accounts: [accounts] }, ownerContext);
  expect(await list(work, third)).toEqual([true]);
  await finds();
  expect(ran()).toEqual([[work, third].sort().join("+")]);

  // A rule saved after the Home chose the accounts, and before it runs the plugin with them.
  for (const [rule, tools] of [
    ["refuse", all],
    ["ask", all],
    ["allow", { kind: "selected", names: [] }],
  ] satisfies ["allow" | "refuse" | "ask", ToolScope][]) {
    await ruleFor(id, "allow", all, personalId);
    const original = authority.authorize.bind(authority);
    let saved = false;
    const authorize = vi.spyOn(authority, "authorize").mockImplementation(async (input, signal) => {
      const answer = await original(input, signal);
      if (!saved && input.plugin === id && input.operation === "prepareTools") {
        saved = true;
        await ruleFor(id, rule, tools, personalId);
      }
      return answer;
    });
    discoveryWrites = [];
    try {
      expect(await list(work, third, personalId)).toEqual([false]);
    } finally {
      authorize.mockRestore();
    }
    expect(saved).toBe(true);
    expect(ran()).toEqual([]);
  }

  // While the plugin asks first, only the account allowed on its own is left; while it is off, none.
  await ruleFor(id, "ask", all);
  expect(await ranWith()).toEqual([work]);
  await ruleFor(id, "allow", { kind: "selected", names: [] }, work);
  expect(await ranWith()).toEqual([]);
  await ruleFor(id, "refuse", all);
  expect(await ranWith()).toEqual([]);
}, 60_000);

test("what the Home does by itself follows the rules also after a pause", async ({
  onTestFinished,
}) => {
  const { sql } = await import("kysely");
  const name = "Paused";
  const { id, work, link } = await linkedCalendars(name);
  onTestFinished(async () => {
    await service.remove({ plugin: id }, ownerContext);
    discoveryWrites = [];
  });
  await ruleFor(id, "refuse", { kind: "all" }, work);
  // The person's own request resumes the work. What goes on from then is not theirs.
  await service.agentWork({ stopped: true }, ownerContext);
  await service.agentWork({ stopped: false }, ownerContext);
  const files = calendarFiles(
    'await ctx.fetch("https://api.fixture.invalid/discover-paused/"+user.accounts.service.map(a=>a.id).join("+"),{method:"POST"});',
  );
  await service.install(
    { kind: "files", files, publication: await home.publication(name, id) },
    ownerContext,
  );
  // Linking has the Home look for incoming webhooks, with every account or not at all.
  await link("Third");
  await vi.waitFor(
    async () => {
      const { rows } = await sql<{ status: string }>`
        select status from plugin_engine.plugin_engine_webhook_sources where app = ${id}`.execute(
        database,
      );
      expect(rows.map(({ status }) => status)).not.toContain("pending");
    },
    { timeout: 15_000 },
  );
  expect(discoveryWrites).not.toEqual([]);
  expect(discoveryWrites.filter(({ path }) => path.includes(work))).toEqual([]);
}, 60_000);

test("a program runs on the app's own account while several linked accounts ask first", async ({
  onTestFinished,
}) => {
  const { id, slug, work, personalId, shared } = await linkedCalendars("Several");
  onTestFinished(async () => {
    await service.remove({ plugin: id }, ownerContext);
  });
  for (const account of [work, personalId]) await ruleFor(id, "ask", { kind: "all" }, account);
  const caller = await run("full-access");
  const result = await call(
    caller,
    "plugin_execute",
    { code: `return await tools.${slug}.shared({});` },
    true,
  );
  expect(JSON.stringify(result)).toContain(shared);
  expect(JSON.stringify(result)).not.toContain(work);
  const { requests } = await store.requests.waitingOnUserPage({
    userId: personal.userId,
    limit: 50,
  });
  expect(
    requests.filter((row) => JSON.stringify(row.request.command ?? null).includes(id)),
  ).toEqual([]);
});

test("an account can allow what its plugin asks about or limits to reads", async ({
  onTestFinished,
}) => {
  const { id, slug, work, personalId, shared, link } = await linkedCalendars("Mailboxes");
  onTestFinished(async () => {
    await service.remove({ plugin: id }, ownerContext);
  });
  const all = { kind: "all" } as const;
  const only = (accountId: string) =>
    connect("full-access", "read-write", id, false, [{ accountId, access: "read-write" }]);
  const workOnly = await only(work);
  const personalOnly = await only(personalId);
  const both = await connect("full-access", "everything");
  const path = (tool: string) => `tools.${slug}.${tool}`;
  const invoke = (caller: AgentCaller, tool: string) =>
    call(caller, "plugin_call", { calls: { path: path(tool), input: {} } }, true);
  await ruleFor(id, "ask", all);
  const list = { calls: { path: path("list"), input: {} } };
  const ask = async (caller: AgentCaller, accountId: string) => {
    const pending = record.parse(
      (
        await mcp.callToolResult("token", "plugin_call", list, {
          caller,
          operationKey: randomUUID(),
          hold: false,
        })
      ).structuredContent,
    );
    expect(pending).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
      operationId: expect.any(String),
    });
    const requestId = RequestIdSchema.parse(pending.requestId);
    expect((await store.requests.get(requestId))?.command).toMatchObject({
      type: "access.set",
      command: {
        change: {
          kind: "plugin",
          pluginId: id,
          source: { kind: "account", accountId },
          rule: "allow",
        },
      },
    });
    return { requestId, operationId: pending.operationId };
  };
  // Work was linked first, so its catalog is already published. A connection
  // never gets to evaluate a new dynamic listing on the person's behalf.
  const pending = await ask(workOnly, work);
  await ruleFor(id, "allow", { kind: "selected", names: ["list"] }, work);
  expect((await store.requests.get(pending.requestId))?.status).toBe("fulfilled");
  const resumed = await call(
    workOnly,
    "plugin_call",
    { ...list, operationId: pending.operationId },
    true,
  );
  expect(resumed, JSON.stringify(resumed)).toMatchObject({
    operationId: pending.operationId,
    status: "completed",
    result: { execution: { value: { ok: true, value: [work] } } },
  });
  const second = await ask(personalOnly, personalId);
  await ruleFor(id, "refuse", all, personalId);
  expect((await store.requests.get(second.requestId))?.status).toBe("cancelled");
  await ruleFor(id, "ask", all, personalId);
  const mixed = await call(
    both,
    "plugin_execute",
    {
      namespace: `tools.${slug}`,
      code: `await ${path("list")}({});return await ${path("write")}({});`,
    },
    true,
  );
  expect(JSON.stringify(mixed)).toMatch(/asked first/);
  const task = await run("full-access");
  for (const result of [
    await call(task, "plugin_search", { namespace: slug }),
    await call(task, "plugin_describe", { paths: [path("list"), path("write")] }, true),
  ]) {
    const items = result.items as { path: string; blocked?: { message: string } }[];
    expect(items.find((item) => item.path === path("list"))).toBeDefined();
    expect(items.find((item) => item.path === path("list"))?.blocked).toBeUndefined();
    expect(items.find((item) => item.path === path("write"))?.blocked?.message).toMatch(
      /asked first/,
    );
  }
  await ruleFor(id, "allow", { kind: "readOnly" });
  await ruleFor(id, "allow", all, work);
  expect(await invoke(both, "write")).toMatchObject({
    result: { execution: { value: { ok: true, value: [work] } } },
  });
  const api = pluginOwnerApi();
  const choose = (rule: "refuse" | "allow") =>
    choosePlugin(database, api, personal.userId, id, rule);
  await choose("refuse");
  expect(JSON.stringify(await invoke(workOnly, "write"))).not.toContain(work);
  await choose("allow");
  expect(await invoke(both, "write")).toMatchObject({
    result: { execution: { value: { ok: true, value: [work] } } },
  });
  const third = await link("Third");
  await choose("refuse");
  await ruleFor(id, "allow", all, personalId);
  const view = (await pluginAccessView(database, personal.userId, null)).find(
    (row) => row.pluginId === id,
  )!;
  for (const accountId of [work, personalId, third]) {
    const decision = accountId === personalId ? "allow" : "refuse";
    expect(
      view.sources.find(
        (row) => row.source.kind === "account" && row.source.accountId === accountId,
      ),
    ).toMatchObject({ own: decision, decision });
  }
  // The dynamic catalog for Personal alone has never been published. Connected
  // discovery cannot evaluate a plugin to build a new catalog on the caller's behalf.
  for (const caller of [task, both]) {
    expect(await invoke(caller, "write")).toMatchObject({
      result: { execution: { value: { ok: true, value: [personalId] } } },
    });
  }
  // No user link is eligible for this call. Its app-bound account follows the plugin.
  for (const rule of ["ask", "allow", "refuse"] as const) {
    await ruleFor(id, rule, all);
    const answer = await invoke(workOnly, "shared");
    if (rule === "allow")
      expect(answer).toMatchObject({
        result: { execution: { value: { ok: true, value: { app: shared, user: [] } } } },
      });
    else {
      expect(JSON.stringify(answer)).not.toContain(shared);
      if (rule === "ask") {
        // Lending just Work cannot authorize a proposal to allow the whole plugin.
        expect(answer).toMatchObject({ error: { code: "not_found" } });
        expect(answer.error).not.toHaveProperty("access");
        expect(JSON.stringify(answer)).not.toContain(personalId);
      }
    }
  }
}, 60000);

test("account selections reach discovery, direct calls and programs before plugin setup", async () => {
  const { installed, id, slug, link, shared, work, personalId } =
    await linkedCalendars("Calendars");
  const selection = [
    { accountId: work, access: "read" as const },
    { accountId: personalId, access: "read-write" as const },
  ];
  const caller = await connect("full-access", "read-write", id, false, selection);
  const other = await link("Other");
  const both = await connect("full-access", "everything");
  await ruleFor(id, "allow", { kind: "readOnly" }, work);
  await ruleFor(id, "ask", { kind: "all" }, other);
  const dispatches: import("../apps/host/src/plugins/engine-protocol.js").PluginAuthorization[] =
    [];
  authorizationWait = async (input) => {
    if (input.operation === "call" && input.plugin === id && input.tool) dispatches.push(input);
  };
  const result = await call(both, "plugin_execute", {
    namespace: `tools.${slug}`,
    code: `return [await tools.${slug}.list({}),await tools.${slug}.write({})];`,
  });
  authorizationWait = undefined;
  expect(dispatches).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        tool: "list",
        version: installed.plugin.activeVersion,
        write: false,
        userAccounts: [work, personalId],
      }),
      expect.objectContaining({
        tool: "write",
        version: installed.plugin.activeVersion,
        write: true,
        userAccounts: [personalId],
      }),
    ]),
  );
  expect(result).toMatchObject({
    result: { execution: { value: [[work, personalId], [personalId]] } },
  });
  await ruleFor(id, "allow", { kind: "selected", names: ["write"] }, personalId);
  const byName = await call(both, "plugin_execute", {
    namespace: `tools.${slug}`,
    code: `return [await tools.${slug}.list({}),await tools.${slug}.write({})];`,
  });
  expect(byName).toMatchObject({ result: { execution: { value: [[work], [personalId]] } } });
  const named = await connect(
    "full-access",
    "read-write",
    id,
    false,
    [
      { accountId: work, access: "read", tools: ["list", "write"] },
      { accountId: personalId, access: "read-write", tools: ["list"] },
    ],
    ["write", "list"],
  );
  const separate = await call(named, "plugin_execute", {
    namespace: `tools.${slug}`,
    code: `return [await tools.${slug}.list({}),await tools.${slug}.write({})];`,
  });
  expect(separate).toMatchObject({ result: { execution: { value: [[work], []] } } });
  const view = (await pluginAccessView(database, personal.userId, null)).find(
    (row) => row.pluginId === id,
  );
  expect(view?.sources).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "Work",
        own: "allow",
        tools: { kind: "readOnly" },
        agents: expect.arrayContaining([
          expect.objectContaining({ connectionId: caller.connectionId }),
        ]),
      }),
      expect.objectContaining({ name: "Other", own: "ask", decision: "ask" }),
    ]),
  );
  const cut = (await pluginAccessView(database, personal.userId, named.grant)).find(
    (row) => row.pluginId === id,
  );
  expect(cut?.sources.map((row) => row.name).sort()).toEqual(["Personal", "Work"]);
  expect(cut?.tools?.map((row) => row.name)).toEqual(["list", "write"]);
  expect(view?.tools).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "list", readOnly: true }),
      expect.objectContaining({ name: "write", readOnly: false }),
    ]),
  );
  await ruleFor(id, "allow", { kind: "all" }, personalId);
  await ruleFor(id, "allow", { kind: "all" }, work);
  await ruleFor(id, "allow", { kind: "all" }, other);
  // The account name is shared across the whole Home, even across unrelated plugins.
  // A selected connection may use the account without editing that shared identity.
  const editLabel = (accountId: string) =>
    call(
      caller,
      "opensteer_command",
      {
        command: { type: "plugins.account.update", accountId, label: "Changed by a connection" },
      },
      true,
    );
  const missingAccount = await editLabel("acc_missing");
  expect(missingAccount).toMatchObject({
    error: {
      code: "access_denied",
      message: "This connection has selected access. That command needs whole-Home access.",
    },
  });
  expect(await editLabel(personalId)).toEqual(missingAccount);
  expect(await editLabel(work)).toEqual(missingAccount);
  const listing = await call(caller, "discover", { id: `tools.${slug}` });
  const writableLink = { accountId: personalId, requirement: "service", access: "read-write" };
  expect(record.parse(listing.item).accounts, JSON.stringify(listing.item)).toEqual([writableLink]);
  const selectedRun = await connectedRun(
    await connect("full-access", "read-write", id, true, selection),
  );
  const writable = await call(selectedRun, "opensteer_plugin_list", { pluginId: id });
  expect(writable.plugins).toMatchObject([
    {
      id,
      links: expect.arrayContaining([
        { requirement: "service", scope: "user", account: personalId, access: "read-write" },
        { requirement: "service", scope: "user", access: "read" },
      ]),
    },
  ]);
  for (const hidden of [shared, other, work, "identity", "label", "description", "accountAccess"]) {
    expect(JSON.stringify(listing.item)).not.toContain(hidden);
    expect(JSON.stringify(writable.plugins)).not.toContain(hidden);
  }
  expect(JSON.stringify(listing)).not.toContain(other);
  expect(JSON.stringify(listing)).toContain("list");
  const invoke = (who: AgentCaller, tool: string) =>
    call(who, "plugin_call", { calls: { path: `tools.${slug}.${tool}`, input: {} } });
  expect(await invoke(caller, "list")).toMatchObject({
    status: "completed",
    result: { execution: { value: { ok: true, value: [work, personalId] } } },
  });
  expect(await invoke(caller, "write")).toMatchObject({
    status: "completed",
    result: { execution: { value: { ok: true, value: [personalId] } } },
  });
  const program = await call(caller, "plugin_execute", {
    namespace: `tools.${slug}`,
    code: `return await tools.${slug}.write({});`,
  });
  expect(JSON.stringify(program)).toContain(personalId);
  expect(JSON.stringify(program)).not.toContain(work);
  await savePluginRule(database, personal.userId, id, "refuse", other);
  await savePluginRule(database, personal.userId, id, "refuse", personalId);
  await savePluginRule(database, personal.userId, id, "allow", work);
  expect(await invoke(caller, "list")).toMatchObject({
    result: { execution: { value: { ok: true, value: [work] } } },
  });
  const wholeHome = await connect("full-access", "everything");
  const detail = await call(wholeHome, "discover", { id: `tools.${slug}` });
  expect(detail.item).toMatchObject({
    pluginId: id,
    accounts: [{ accountId: work, access: "read-write" }],
  });
  expect(JSON.stringify(detail)).not.toContain(personalId);
  expect(JSON.stringify(detail)).not.toContain(other);
  const scoped = await connectedRun(
    await connect("full-access", "read-write", id, true, selection),
  );
  const selectedListing = await call(scoped, "opensteer_plugin_list", { pluginId: id });
  expect(selectedListing.plugins).toMatchObject([
    {
      id,
      links: expect.arrayContaining([{ requirement: "service", scope: "user", access: "read" }]),
    },
  ]);
  for (const hidden of [
    work,
    shared,
    personalId,
    other,
    "accountAccess",
    "identity",
    "label",
    "description",
  ])
    expect(JSON.stringify(selectedListing.plugins)).not.toContain(hidden);
  const narrowed = await call(caller, "discover", { id: `tools.${slug}` });
  expect(narrowed.item).toMatchObject({ pluginId: id, requirements: expect.any(Object) });
  expect(narrowed.item).not.toHaveProperty("accountAccess");
  expect(narrowed.item).not.toHaveProperty("accounts");
  expect(narrowed.items).toContainEqual(expect.objectContaining({ id: `tools.${slug}.shared` }));
  // Home and connection have no writable user account in common. A mutation can
  // still use the app's own account, and receives no user accounts.
  const appOnly = {
    result: { execution: { value: { ok: true, value: { app: shared, user: [] } } } },
  };
  expect(await invoke(caller, "shared")).toMatchObject(appOnly);
  expect(JSON.stringify(narrowed)).not.toContain(personalId);
  const native = await run("full-access");
  expect(
    await call(native, "opensteer_command", {
      command: {
        type: "plugins.account.update",
        accountId: work,
        label: "Work calendar",
        description: "Team events",
      },
    }),
  ).toMatchObject({ status: "done" });
  expect(await call(native, "opensteer_plugin_list", { pluginId: id })).toMatchObject({
    plugins: [
      {
        links: expect.arrayContaining([
          expect.objectContaining({
            account: work,
            label: "Work calendar",
            description: "Team events",
          }),
        ]),
      },
    ],
  });
  const read = await invoke(native, "list");
  expect(read).toMatchObject({
    result: { execution: { value: { ok: true, value: [work] } } },
  });
  const resume = { executionId: read.executionId };
  expect(await call(native, "plugin_resume", resume)).toEqual(read);
  expect(
    (await savePluginRule(database, personal.userId, id, "refuse", work)).plugin,
  ).toMatchObject({ narrowed: true });
  expect(await call(native, "opensteer_plugin_list", { pluginId: id })).toMatchObject({
    plugins: [{ status: "active", access: "all", links: [{ scope: "app", account: shared }] }],
  });
  expect(await invoke(native, "shared")).toMatchObject(appOnly);
  const receipt = await call(native, "plugin_resume", resume);
  expect(receipt).toMatchObject({ ...resume, status: "completed" });
  expect(receipt).not.toHaveProperty("result");
  expect(await invoke(native, "list")).toMatchObject({
    result: { execution: { value: { ok: true, value: [] } } },
  });
  expect((await savePluginRule(database, personal.userId, id, "allow", work)).plugin).toMatchObject(
    { narrowed: false },
  );
  // The actual Request is open. The grant remains intact until the person acts.
  await expect(
    call(native, "opensteer_command", {
      command: {
        type: "access.set",
        change: {
          kind: "plugin",
          pluginId: id,
          source: { kind: "account", accountId: personalId },
          rule: "allow",
        },
      },
    }),
  ).resolves.toMatchObject({ status: "pending", waitingFor: "approval" });
  expect(await records.settings(personal.userId)).toContainEqual(
    expect.objectContaining({
      pluginId: id,
      access: "all",
      accountAccess: [{ accountId: work, access: "read-write" }],
    }),
  );
  await savePluginRule(database, personal.userId, id, "refuse");
  await savePluginRule(database, personal.userId, id, "allow");
  expect(await records.settings(personal.userId)).toContainEqual(
    expect.objectContaining({
      pluginId: id,
      accountAccess: [{ accountId: work, access: "read-write" }],
    }),
  );
  await service.remove({ plugin: id }, ownerContext);
}, 60_000);

test("an empty many account slot is usable and changed consent needs owner review", async () => {
  const caller = await run();
  const source = (sites: string[]) =>
    pluginFixtureFiles(1, sites).map((file) =>
      file.path === "index.ts"
        ? {
            ...file,
            content: file.content.replace(
              "accounts: { service }",
              "accounts: { service: service.many() }",
            ),
          }
        : file,
    );
  const installed = await service.install(
    {
      kind: "files",
      name: "Account readiness fixture",
      files: source(["api.fixture.invalid"]),
      publication: await home.publication("Account readiness fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed")
    throw new Error("Account readiness fixture did not install");
  const { id, slug } = installed.plugin;
  const toolList = async () =>
    z
      .object({ plugins: z.array(z.record(z.string(), z.unknown())) })
      .parse(await call(caller, "opensteer_plugin_list", {}))
      .plugins.find((item) => item.id === id);
  const empty = await toolList();
  expect(empty).toMatchObject({ status: "active", links: [] });
  expect(empty).not.toHaveProperty("blocked");
  const target = { plugin: id, requirement: "service", scope: "user" as const };
  const account = await service.createApiKeyAccount(
    {
      provider: installed.plugin.requirements.accounts.service!.provider,
      method: "key",
      fields: { token: "fixture-readiness-key" },
    },
    ownerContext,
  );
  await service.linkAccount(
    {
      ...target,
      account: account.id,
      consent: await service.reviewAccountLink(target, ownerContext),
    },
    ownerContext,
  );
  const updated = await service.install(
    {
      kind: "files",
      files: source(["api.fixture.invalid", "other.fixture.invalid"]),
      publication: await home.publication("Account readiness fixture", id),
    },
    ownerContext,
  );
  if (updated.status !== "installed")
    throw new Error("Changed account declaration did not install");
  const guidance = {
    code: "sign_in_required",
    message: expect.stringContaining("account link reviewed"),
    next: expect.stringContaining(
      `access_request {"ask":{"kind":"plugin-account","pluginId":"${id}","requirement":"service","scope":"user"}`,
    ),
  };
  expect(await toolList()).toMatchObject({ status: "unavailable", blocked: guidance });
  const stoppedService = createPluginService(join(directory, "stopped-readiness"));
  const stoppedMcp = createPluginMcp(stoppedService);
  try {
    const stopped = stoppedService.state();
    expect(stopped.status).toBe("stopped");
    const listed = await stoppedMcp.callTool(
      "token",
      "opensteer_plugin_list",
      { pluginId: id },
      { caller, operationKey: randomUUID() },
    );
    const [sandbox] = z.object({ plugins: z.array(z.looseObject({})) }).parse(listed).plugins;
    expect.soft(sandbox).toMatchObject({ id, details: "load on use" });
    for (const field of ["status", "requirements", "links", "blocked"]) {
      expect.soft(sandbox).not.toHaveProperty(field);
    }
    expect(stoppedService.state()).toEqual(stopped);
  } finally {
    await stoppedMcp.close();
    await stoppedService.close();
  }
  expect(await call(caller, "plugin_search", { namespace: slug })).toMatchObject({
    unavailableApps: expect.arrayContaining([
      expect.objectContaining({ app: id, blocked: guidance }),
    ]),
  });
});

test("account Request uses current disclosure and both tools share the person-reviewed link", async () => {
  const caller = await run();
  // A new version can change the disclosure. The person reviews the current
  // version in Connect, while the Request only identifies the target.
  const older = await service.install(
    {
      kind: "files",
      name: "Account fixture",
      files: pluginFixtureFiles(1, ["api.fixture.invalid"]),
      publication: await home.publication("Account fixture"),
    },
    ownerContext,
  );
  if (older.status !== "installed") throw new Error("Account fixture did not install");
  const installed = await service.install(
    {
      kind: "files",
      files: pluginFixtureFiles(2, ["api.fixture.invalid"]),
      publication: await home.publication("Account fixture", older.plugin.id),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error("Account fixture did not update");
  const target = { plugin: installed.plugin.id, requirement: "service", scope: "user" as const };
  await recordPluginAuthor(
    database,
    personal.userId,
    installed.plugin.id,
    older.version.id,
    "catalog",
  );
  await recordPluginAuthor(
    database,
    personal.userId,
    installed.plugin.id,
    installed.version.id,
    "agent",
  );
  const unavailable = await call(caller, "plugin_search", { namespace: installed.plugin.slug });
  expect(unavailable.unavailableApps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        app: target.plugin,
        blocked: {
          code: "sign_in_required",
          message: expect.any(String),
          next: expect.stringContaining(`"pluginId":"${target.plugin}"`),
        },
      }),
    ]),
  );
  const result = await call(caller, "access_request", {
    ask: {
      kind: "plugin-account",
      pluginId: target.plugin,
      requirement: target.requirement,
      scope: target.scope,
    },
    reason: "Read this account",
  });
  const request = (await store.requests.get(z.custom<RequestId>().parse(result.requestId)))!;
  expect(result).toMatchObject({ kind: "plugin.account", status: "pending" });
  const goal = {
    type: "plugins.account.link",
    pluginId: target.plugin,
    requirement: target.requirement,
    scope: target.scope,
  };
  expect(request).toMatchObject({
    kind: "person.question",
    mode: "durable",
    command: { command: goal, secretPaths: ["accountId", "consent"] },
  });
  expect(request.command?.command).toEqual(goal);
  expect(JSON.stringify(request)).not.toContain("api.fixture.invalid");
  const same = await call(caller, "opensteer_command", { command: goal });
  expect(same).toMatchObject({
    status: "pending",
    requestId: request.id,
    waitingFor: "person-action",
  });
  const reader = await connect("full-access", "read", target.plugin);
  const writer = await connect("full-access", "read-write", target.plugin);
  const discoveryId = localToolPath(installed.plugin.slug);
  const readable = await call(reader, "discover", { id: discoveryId });
  expect(readable.item).toMatchObject({ pluginId: target.plugin, access: "read-only" });
  expect(JSON.stringify(readable.item)).not.toContain("opensteer_command");
  await expect(call(reader, "opensteer_command", { command: goal })).rejects.toThrow();
  const writable = await call(writer, "discover", { id: discoveryId });
  expect(writable.item).toMatchObject({
    pluginId: target.plugin,
    access: "read-write",
    requirements: { service: { scope: "user" } },
    blocked: { next: expect.stringContaining("plugins.account.link") },
  });
  const grantBefore = structuredClone(writer.grant);
  const connectedKey = randomUUID();
  const external = await call(writer, "opensteer_command", { command: goal }, false, connectedKey);
  expect(external).toMatchObject({
    status: "pending",
    onPending: "return",
    waitingFor: "person-action",
  });
  expect(external.requestId).not.toBe(request.id);
  const requirement = installed.plugin.requirements.accounts.service!;
  const account = await service.createApiKeyAccount(
    { provider: requirement.provider, method: "key", fields: { token: "fixture-key" } },
    ownerContext,
  );
  const consent = await service.reviewAccountLink(target, ownerContext);
  await service.linkAccount({ ...target, account: account.id, consent }, ownerContext);
  await handlers.accountLinked({ owner: personal.userId, ...target, consent });
  await vi.waitFor(
    async () => expect((await store.requests.get(request.id))?.status).toBe("fulfilled"),
    { timeout: 10000 },
  );
  const fulfilled = (await store.requests.get(request.id))!;
  expect(await continuationMessage(fulfilled, {} as never)).toContain("plugin_search");
  const receipt = await call(writer, "opensteer_command", { command: goal }, false, connectedKey);
  expect(receipt).toEqual({ status: "done-by-person", requestId: external.requestId });
  expect(
    (await new AgentConnectionStore(database).list(personal.userId)).find(
      (row) => row.id === writer.connectionId,
    )?.grant,
  ).toEqual(grantBefore);
  expect(JSON.stringify(receipt)).not.toContain(account.id);

  const manual = await call(caller, "opensteer_command", { command: goal, onPending: "return" });
  expect(manual).toMatchObject({ status: "pending", onPending: "return" });
  const follow = await call(
    caller,
    "access_request",
    {
      ask: {
        kind: "plugin-account",
        pluginId: target.plugin,
        requirement: target.requirement,
        scope: target.scope,
      },
      reason: "Use the account selected by the person",
    },
    true,
  );
  expect(follow).toMatchObject({
    status: "pending",
    requestId: manual.requestId,
    kind: "plugin.account",
    next: expect.stringContaining("opensteer_request_read"),
  });
});

test("a draft's build errors are data; an agent rolls back by version number and exports it", async () => {
  const caller = await run("full-access");
  const folder = "draft";
  await mkdir(join(directory, folder));
  for (const file of pluginFixtureFiles(1).filter((f) => !f.path.includes("/")))
    await writeFile(
      join(directory, folder, file.path),
      file.path === "index.ts" ? "invalid TypeScript [" : file.content,
    );
  // A draft in Agent home as a publication reads it; versions reach the engine as files.
  const install = async (input: { name?: string; key?: string }, publication: SandboxPublication) =>
    service.install(
      {
        ...(await withFolderPluginPackage({
          directory: folder,
          files: homeFiles,
          install: pluginSourceFiles,
        })),
        ...input,
        publication,
      },
      ownerContext,
    );
  expect(await install({}, await home.publication("Draft"))).toMatchObject({
    status: "build-error",
    error: expect.any(Object),
  });
  const binary = Buffer.from([0, 255, 128, 10, 0, 127, 42]);
  await mkdir(join(directory, folder, "ui", "public"), { recursive: true });
  await writeFile(join(directory, folder, "ui", "public", "page-asset.bin"), binary);
  const source = pluginFixtureFiles(1).find((f) => f.path === "index.ts")!;
  await writeFile(join(directory, folder, "index.ts"), source.content);
  const installKey = randomUUID();
  // A replay is the same install again: the same key and the same reserved version.
  const draft = await home.publication("Draft");
  const first = await install({ name: "Draft", key: installKey }, draft);
  expect(await install({ name: "Draft", key: installKey }, draft)).toEqual(first);
  await expect(install({ name: "Opensteer" }, await home.publication("Opensteer"))).rejects.toThrow(
    "The plugin name opensteer is reserved",
  );
  if (first.status !== "installed") throw new Error("The fixed draft did not install");
  const deployed = record.parse(first.plugin);
  const version = record.parse(first.version);
  await writeFile(
    join(directory, folder, "index.ts"),
    source.content.replace("amount + 1", "amount + 2"),
  );
  const second = await install({}, await home.publication("Draft", z.string().parse(deployed.id)));
  if (second.status !== "installed") throw new Error("The second draft did not install");
  expect(record.parse(second.version).id).not.toBe(version.id);
  // The agent names versions by number, newest first.
  expect(await call(caller, "opensteer_plugin_list", { pluginId: deployed.id })).toMatchObject({
    plugins: [
      {
        id: deployed.id,
        version: 2,
        versions: [
          { version: 2, active: true },
          { version: 1, active: false },
        ],
      },
    ],
  });
  await call(caller, "opensteer_plugin_activate", { pluginId: deployed.id, version: 1 });
  expect(
    (await service.detail({ plugin: z.string().parse(deployed.id) }, ownerContext)).plugin
      .activeVersion,
  ).toBe(version.id);
  await call(caller, "opensteer_plugin_export", { pluginId: deployed.id, directory: "exported" });
  expect(await readFile(join(directory, "exported", "index.ts"), "utf8")).toBe(source.content);
  expect(await readFile(join(directory, "exported", "ui", "public", "page-asset.bin"))).toEqual(
    binary,
  );
  await expect(
    call(caller, "opensteer_plugin_export", { pluginId: deployed.id, directory: "exported" }),
  ).rejects.toThrow();
  expect(await readFile(join(directory, "exported", "ui", "public", "page-asset.bin"))).toEqual(
    binary,
  );
  await symlink(directory, join(directory, "export-link"));
  await expect(
    call(caller, "opensteer_plugin_export", {
      pluginId: deployed.id,
      directory: "export-link/escaped",
    }),
  ).rejects.toThrow();
});

test("discovers a catalog entry, reads live skills and installs without asking the person", async () => {
  const caller = await run("full-access");
  const catalog = await call(caller, "opensteer_plugin_catalog", { search: "fixture", limit: 1 });
  expect(catalog).toMatchObject({
    items: [{ id: "fixture", name: "Catalog fixture", accounts: [] }],
    cursor: null,
  });
  const id = z.object({ items: z.array(z.object({ id: z.string() })) }).parse(catalog).items[0]!.id;
  expect(
    JSON.stringify(await call(caller, "plugin_skills", { app: "fixture", name: "demo" })),
  ).toContain("Fixture skill");
  expect(
    await call(caller, "plugin_resources", { pluginId: plugin, resource: "workflows" }),
  ).toMatchObject({ items: [], definitions: [{ name: "quick" }] });
  expect(
    await call(caller, "opensteer_plugin_install", { source: { kind: "catalog", catalogId: id } }),
  ).toMatchObject({ status: "done", result: { type: "plugins.install" } });
  expect(
    await database
      .selectFrom("requests")
      .select("id")
      .where("originatingRunId", "=", caller.claims.runId)
      .execute(),
  ).toEqual([]);
});

test("engine interaction expiry ends both the execution and its Request with that reason", async () => {
  const caller = await run();
  const pending = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.reviewed", input: { amount: 1 } },
  });
  const expired = Promise.withResolvers<void>();
  const listener = (reaction: Extract<PersonalCommitReaction, { type: "requestChanged" }>) => {
    if (reaction.status === "cancelled" && reaction.requestId === pending.requestId)
      expired.resolve();
  };
  events.on("requestChanged", listener);
  try {
    await deadline(expired.promise, "Engine interaction did not expire", interactionTtlMs + 15000);
  } finally {
    events.off("requestChanged", listener);
  }
  expect(await store.requests.get(z.custom<RequestId>().parse(pending.requestId))).toMatchObject({
    status: "cancelled",
    cancellationReason: "plugin-expired",
  });
  expect(await call(caller, "plugin_resume", { executionId: pending.executionId })).toMatchObject({
    status: "expired",
    next: expect.stringContaining("never rerun"),
  });
});

test("native plugin completion is reserved before IPC and replays only data still authorized", async () => {
  const caller = await run("full-access");
  const send = service.call;
  const submission = vi.spyOn(service, "call").mockImplementationOnce(async (input, ...args) => {
    expect(input.executionId).toEqual(expect.any(String));
    expect(await records.execution(input.executionId!)).toMatchObject({
      runId: caller.claims.runId,
      connectionId: null,
      state: "running",
    });
    return send(input, ...args);
  });
  let first: Record<string, unknown>;
  try {
    first = await call(caller, "plugin_call", writeCall);
    expect(first).toMatchObject({
      status: "completed",
      result: { execution: { value: { ok: true, value: 8 } } },
    });
    expect(submission).toHaveBeenCalledOnce();
  } finally {
    submission.mockRestore();
  }
  const input = { executionId: first.executionId };
  const effectCount = effects;
  expect(await call(caller, "plugin_resume", input)).toEqual(first);
  await expect(call(await run("full-access"), "plugin_resume", input)).rejects.toThrow(
    "unavailable",
  );
  await savePluginRule(database, personal.userId, plugin, "refuse");
  const receipt = await call(caller, "plugin_resume", input);
  expect(receipt).toMatchObject({ ...input, status: "completed" });
  expect(receipt).not.toHaveProperty("result");
  expect(effects).toBe(effectCount);
});

test("engine loss preserves unsent writes and consumes each answer only once", async () => {
  const before = effects;
  const caller = await run();
  const pending = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.reviewed", input: { amount: 5 } },
  });
  const answered = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.reviewed", input: { amount: 6 } },
  });
  await answer(z.custom<RequestId>().parse(answered.requestId));
  const lost = Promise.withResolvers<void>();
  events.once("restarting", () => {
    void executions.recover().then(() => lost.resolve(), lost.reject);
  });
  const health = await service.health({}, ownerContext);
  crashEngine(health.pid);
  await deadline(lost.promise, "Engine loss did not recover executions");
  // Start Home's plugin services with no live caller, driver or engine state.
  await mcp.close();
  await service.close();
  await executions.close();
  authority = createPluginAuthority();
  service = createPluginService();
  executions = createPluginExecutions(service);
  mcp = createPluginMcp();
  await executions.recover();
  const requestId = RequestIdSchema.parse(pending.requestId);
  expect(await store.requests.get(requestId)).toMatchObject({ status: "pending" });
  await answer(requestId);
  expect(effects).toBe(before);
  for (const [result, value] of [
    [pending, 6],
    [answered, 7],
  ] as const) {
    for (let i = 0; i < 2; i++) {
      expect(
        await call(caller, "plugin_resume", { executionId: result.executionId }),
      ).toMatchObject({
        status: "completed",
        result: { execution: { value: { ok: true, value } } },
      });
    }
  }
  expect(effects).toBe(before + 2);
}, 30000);

test("a full-access Run starts workflows in its connection's lineage", async () => {
  const name = "Connected workflow fixture";
  const files = pluginFixtureFiles(1).map((file) =>
    file.path === "index.ts"
      ? {
          ...file,
          content: `
import { defineApp, mutation, object, router, userInterval, workflow } from "apps";
const periodic = mutation({ input: object({}) }, async () => "ran");
export default defineApp({}, {
  tools: router({ periodic }),
  schedules: { periodic: userInterval({ minutes: 1 }, periodic, {}) },
  workflows: { quick: workflow({ input: object({}) }, async () => "done") },
});
`,
        }
      : file,
  );
  const installed = await service.install(
    {
      kind: "files",
      name,
      files,
      publication: await home.publication(name),
    },
    ownerContext,
  );
  if (installed.status !== "installed")
    throw new Error("Connected workflow fixture did not install");
  const pluginId = installed.plugin.id;
  const connection = await connect("full-access", "everything");
  const started = await run("full-access");
  await database
    .updateTable("runs")
    .set({ connectionId: connection.connectionId })
    .where("id", "=", started.claims.runId)
    .execute();
  const live = await store.admitExecution({
    ownerUserId: started.userId,
    subject: { kind: "binding", bindingId: started.key },
  });
  expect(live).toMatchObject({
    mode: "full-access",
    agentConnection: { agentConnectionId: connection.connectionId, grant: { scope: "everything" } },
  });
  const caller = { ...started, agentConnection: live.agentConnection! };
  const send = vi.spyOn(service, "resourcesUpdate");
  let workflowId: string | undefined;
  try {
    const workflow = doorWorkflowRun.parse(
      await call(caller, "opensteer_plugin_resource_update", {
        pluginId,
        change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
      }),
    );
    workflowId = workflow.id;
    expect(
      await database
        .selectFrom("pluginWorkflowAuthority")
        .select("starterConnectionId")
        .where("runId", "=", workflowId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ starterConnectionId: connection.connectionId });
    const runSchedule = (scheduleId: string) =>
      call(caller, "opensteer_plugin_resource_update", {
        pluginId,
        change: { action: "schedule.run", schedule: "periodic", scheduleId },
      });
    await expect.soft(runSchedule(`sch_${randomUUID()}`)).rejects.toMatchObject({
      code: "conflict",
      message: "That schedule copy is unavailable. Check the plugin's schedules.",
    });
    const disabled = await service.manage(
      {
        operation: "schedules.configure",
        input: { app: pluginId, name: "periodic", enabled: false, enabler: { kind: "person" } },
      },
      ownerContext,
    );
    const { id } = z.object({ id: z.string(), enabled: z.literal(false) }).parse(disabled);
    await expect.soft(runSchedule(id)).rejects.toMatchObject({
      code: "conflict",
      message: "The schedule is off, already running, or changed. Check its settings.",
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(
      await database
        .selectFrom("requests")
        .select("id")
        .where("originatingRunId", "=", caller.claims.runId)
        .execute(),
    ).toEqual([]);
    expect
      .soft(
        await database
          .selectFrom("commandAttempts")
          .select("state")
          .where("connectionId", "=", connection.connectionId)
          .where("type", "=", "plugins.schedule.run")
          .execute(),
      )
      .toEqual([{ state: "failed" }, { state: "failed" }]);
    expect(
      await service.manage({ operation: "schedules.list", input: { app: pluginId } }, ownerContext),
    ).toEqual([disabled]);
    expect(
      await service.manage({ operation: "schedules.runs", input: { app: pluginId } }, ownerContext),
    ).toEqual([]);
    await new AgentConnectionStore(database).revoke(caller.userId, connection.connectionId);
    const pendingStop = await store.driveConnectionCleanups();
    expect(pendingStop.failures).toEqual([]);
    expect(pendingStop.settled).not.toContain(connection.connectionId);
    const { nextRunnerOrdinal } = await database
      .selectFrom("runs")
      .select("nextRunnerOrdinal")
      .where("id", "=", caller.claims.runId)
      .executeTakeFirstOrThrow();
    const { environmentId, runnerId, runnerBootId, bindingGeneration, runId } = caller.claims;
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId,
      verifiedContainment: true,
      event: pendingEvent({
        type: "run.interrupted",
        environmentId,
        bindingGeneration,
        ordinal: nextRunnerOrdinal,
        runId,
        threadId: caller.thread.id,
        data: { status: "interrupted" },
      }),
    });
    const stopped = await store.driveConnectionCleanups();
    expect(stopped.failures).toEqual([]);
    expect(stopped.settled).toContain(connection.connectionId);
  } finally {
    send.mockRestore();
    if (workflowId)
      await service.manage(
        { operation: "workflowRuns.stop", input: { app: pluginId, run: workflowId } },
        ownerContext,
      );
    await service.remove({ plugin: pluginId }, ownerContext);
  }
});

test("resource updates respect plugin settings and schedule run operations replay durably", async () => {
  const caller = await run("full-access");
  const configuration = {
    pluginId: plugin,
    change: { action: "schedule.configure", schedule: "periodic", enabled: true },
  };
  const configurationKey = randomUUID();
  const configured = await call(
    caller,
    "opensteer_plugin_resource_update",
    configuration,
    false,
    configurationKey,
  );
  expect(configured).toMatchObject({
    status: "done",
    result: { type: "plugins.schedule.configure" },
  });
  expect(configured).not.toHaveProperty("approvalMode");
  const { sql } = await import("kysely");
  await sql`update plugin_engine.plugin_engine_schedules set next_at = (now() at time zone 'UTC') + interval '1 hour', revision = 'configured' where app = ${plugin}`.execute(
    database,
  );
  expect(
    await call(caller, "opensteer_plugin_resource_update", configuration, false, configurationKey),
  ).toEqual(configured);
  const schedules = await service.manage(
    { operation: "schedules.list", input: { app: plugin } },
    ownerContext,
  );
  const schedule = z.array(z.object({ id: z.string() })).parse(schedules)[0]!;
  const input = {
    pluginId: plugin,
    change: { action: "schedule.run", schedule: "periodic", scheduleId: schedule.id },
  };
  const key = randomUUID();
  const first = await call(caller, "opensteer_plugin_resource_update", input, false, key);
  // Simulate the scheduler consuming this intent; replay must return the saved revision.
  await sql`update plugin_engine.plugin_engine_schedules set next_at = (now() at time zone 'UTC') + interval '1 hour', active_run = null, revision = 'consumed' where id = ${schedule.id}`.execute(
    database,
  );
  expect(await call(caller, "opensteer_plugin_resource_update", input, false, key)).toEqual(first);
  await expect(
    service.manage(
      {
        operation: "schedules.configure",
        input: { app: plugin, name: "periodic", enabled: true },
      },
      ownerContext,
    ),
  ).rejects.toThrow("Schedule enabler is required.");
  await savePluginRule(database, personal.userId, plugin, "refuse");
  // An Off plugin refuses every agent command about it at the door, a narrowing included.
  const off = { code: "forbidden", message: "This plugin is Off for agents." };
  await expect(
    call(caller, "opensteer_plugin_resource_update", {
      pluginId: plugin,
      change: { action: "schedule.configure", schedule: "periodic", enabled: false },
    }),
  ).rejects.toMatchObject(off);
  await expect(
    call(caller, "opensteer_plugin_resource_update", {
      pluginId: plugin,
      change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
    }),
  ).rejects.toMatchObject(off);
  await expect(call(caller, "opensteer_plugin_resource_update", input)).rejects.toMatchObject(off);
  await expect(
    call(caller, "opensteer_plugin_resource_update", {
      pluginId: plugin,
      change: {
        action: "schedule.configure",
        schedule: "periodic",
        enabled: false,
        approvalMode: "browser",
      },
    }),
  ).rejects.toMatchObject({ issues: [expect.objectContaining({ keys: ["approvalMode"] })] });
});

test.each(["cloud", "resource"] as const)(
  "task narrowing during %s account resolution prevents dispatch or commit",
  async (path) => {
    const caller = await run("full-access");
    let targetPlugin = plugin;
    let toolPath = "tools.fixture.reviewed";
    if (path === "cloud") {
      const files = pluginFixtureFiles(1, ["api.fixture.invalid"]).map((file) =>
        file.path === "index.ts"
          ? {
              ...file,
              content: file.content.replace(
                "async (_ctx, { amount }) => amount + 1),\n  wait:",
                'async (ctx, { amount }) => { await ctx.fetch("https://api.fixture.invalid/effect"); return amount + 1; }),\n  wait:',
              ),
            }
          : file,
      );
      const installed = await service.install(
        {
          kind: "files",
          name: "Cloud admission",
          files,
          publication: await home.publication("Cloud admission"),
        },
        ownerContext,
      );
      if (installed.status !== "installed")
        throw new Error("Cloud admission fixture did not install");
      targetPlugin = installed.plugin.id;
      toolPath = `tools[${JSON.stringify(installed.plugin.slug)}].reviewed`;
      const target = { plugin: targetPlugin, requirement: "service", scope: "user" as const };
      const account = await service.createApiKeyAccount(
        {
          provider: installed.plugin.requirements.accounts.service!.provider,
          method: "key",
          fields: { token: "synthetic-admission-key" },
        },
        ownerContext,
      );
      await service.linkAccount(
        {
          ...target,
          account: account.id,
          consent: await service.reviewAccountLink(target, ownerContext),
        },
        ownerContext,
      );
    }
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let armed = false;
    const before = effects;
    const history = await service.manage(
      { operation: "workflowRuns.list", input: { app: plugin } },
      ownerContext,
    );
    if (path === "resource") {
      // A workflow starts through the command door: admitted, recorded, then handed off. Its
      // window is the door's, so a Run Supervised when it starts the workflow waits for the
      // person, and no run is made.
      await expect(
        call(await run("approval-required"), "opensteer_plugin_resource_update", {
          pluginId: plugin,
          change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
        }),
      ).resolves.toMatchObject({ status: "pending", waitingFor: "approval" });
      expect(
        await service.manage(
          { operation: "workflowRuns.list", input: { app: plugin } },
          ownerContext,
        ),
      ).toEqual(history);
      return;
    }
    authorizationWait = async (input) => {
      if (input.operation === (path === "cloud" ? "resumeInvocation" : "resourcesUpdate"))
        armed = true;
      if (armed && input.operation === "resolve" && input.plugin === targetPlugin) {
        armed = false;
        entered.resolve();
        await deadline(released.promise, "Account resolution was never released");
      }
    };
    const sent =
      path === "cloud"
        ? call(caller, "plugin_call", {
            calls: { path: toolPath, input: { amount: 1 } },
          })
        : call(caller, "opensteer_plugin_resource_update", {
            pluginId: plugin,
            change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
          });
    const outcome = sent.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    try {
      await deadline(
        Promise.race([
          entered.promise,
          outcome.then((value) => {
            throw new Error(`Call ended before account resolution: ${JSON.stringify(value)}`);
          }),
        ]),
        "Call did not reach post-check account resolution",
      );
      await store.updateThreadAccessMode({
        threadId: caller.thread.id,
        requestedBy: personal.userId,
        accessMode: "approval-required",
      });
      released.resolve();
      const result = await deadline(outcome, "Narrowed call did not end");
      if (path === "cloud") {
        expect(result).not.toMatchObject({
          value: { result: { execution: { value: { ok: true } } } },
        });
        expect(effects).toBe(before);
      } else {
        expect(result).toHaveProperty("error");
        expect(
          await service.manage(
            { operation: "workflowRuns.list", input: { app: plugin } },
            ownerContext,
          ),
        ).toEqual(history);
      }
    } finally {
      authorizationWait = undefined;
      released.resolve();
      await outcome;
    }
  },
);

test("workflow history projects metadata when a plugin turns off before the engine handles the read", async () => {
  const caller = await run("full-access");
  await call(caller, "opensteer_plugin_resource_update", {
    pluginId: plugin,
    change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
  });
  const read = () => call(caller, "plugin_resources", { pluginId: plugin, resource: "workflows" });
  await vi.waitFor(
    async () => {
      expect(await read(), "The completed workflow output was never available").toMatchObject({
        items: [{ status: "complete", output: { preview: '"done"', truncated: false } }],
      });
    },
    { timeout: 10_000 },
  );
  const original = authority.authorize.bind(authority);
  const authorize = vi.spyOn(authority, "authorize").mockImplementation(async (input, signal) => {
    if (input.operation === "resourcesRead" && input.plugin === plugin)
      await savePluginRule(database, personal.userId, plugin, "refuse");
    return original(input, signal);
  });
  try {
    // A background authorization can arrive before the resource read.
    await authority.authorize({ ...ownerContext, operation: "background", plugin });
    const history = await read();
    expect(history.items).toEqual([expect.objectContaining({ status: "complete" })]);
    expect(history.items).toEqual([expect.not.objectContaining({ output: expect.anything() })]);
  } finally {
    authorize.mockRestore();
  }
});

test("new plugin tools enforce their caller and standing-access matrix", async () => {
  const connections = new AgentConnectionStore(database);
  const connection = await connections.create({
    userId: personal.userId,
    label: "Matrix",
    clientName: "Fixture",
    accessMode: "full-access",
    grant: everythingAgentGrant,
    resource: "http://127.0.0.1/mcp",
    expiresAt: new Date(Date.now() + 60000),
  });
  await connections.connect(connection.id, { accessHash: "matrix-token-hash" });
  const callers: AgentCaller[] = [
    await run("full-access"),
    await run("approval-required"),
    await program("trigger", "full-access"),
    await program("watch", "full-access"),
    fixtureConnectionCaller(connection),
  ];
  const started = doorWorkflowRun.parse(
    await call(callers[0]!, "opensteer_plugin_resource_update", {
      pluginId: plugin,
      change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
    }),
  );
  await vi.waitFor(
    async () =>
      expect(
        await service.manage(
          { operation: "workflowRuns.get", input: { app: plugin, run: started.id } },
          ownerContext,
        ),
      ).toMatchObject({ status: "complete" }),
    { timeout: 10000 },
  );
  for (const access of ["all", "off"] as const) {
    await savePluginRule(database, personal.userId, plugin, access === "all" ? "allow" : "refuse");
    for (const caller of callers) {
      if (caller.kind === "connection") {
        expect(
          await call(caller, "opensteer_plugin_catalog", { search: "fixture" }),
        ).toHaveProperty("items");
        const history = await call(caller, "plugin_resources", {
          resource: "workflows",
          pluginId: plugin,
        });
        expect(history).toMatchObject({
          definitions: null,
          items: expect.arrayContaining([
            expect.objectContaining({ id: started.id, status: "complete" }),
          ]),
        });
        const { items: records } = z
          .object({ items: z.array(z.record(z.string(), z.unknown())) })
          .parse(history);
        expect(records.filter((record) => "output" in record || "failure" in record)).toEqual([]);
        await expectRemoved(caller, "opensteer_plugin_resource_update", {
          pluginId: plugin,
          change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
        });
        if (access === "off") {
          await expect(call(caller, "discover", { id: "tools.fixture" })).rejects.toMatchObject({
            code: "not_found",
          });
        } else {
          const doc = await discoverDocument(caller, "fixture", "demo");
          expect(doc).toBeDefined();
          expect(JSON.stringify(await call(caller, "discover", { id: doc!.id }))).toContain(
            "Fixture skill",
          );
        }
        continue;
      }
      const catalog = call(caller, "opensteer_plugin_catalog", { search: "fixture" });
      await expect(catalog).resolves.toHaveProperty("items");
      const skills = call(caller, "plugin_skills", { app: "fixture", name: "demo" });
      if (access === "off") await expect(skills).rejects.toThrow();
      else expect(JSON.stringify(await skills)).toContain("Fixture skill");
      const resources = call(caller, "plugin_resources", {
        pluginId: plugin,
        resource: "workflows",
      });
      // Outputs reach the person's own agent (and its automations, per Brief T5) when the plugin is on.
      const items = z
        .array(z.object({ id: z.string() }).passthrough())
        .parse(record.parse(await resources).items);
      const run = items.find(({ id }) => id === started.id);
      expect(run).toMatchObject({ status: "complete" });
      if (access !== "off") expect(run?.output).toEqual({ preview: '"done"', truncated: false });
      else expect(items.filter((item) => "output" in item || "failure" in item)).toEqual([]);
      const update = call(caller, "opensteer_plugin_resource_update", {
        pluginId: plugin,
        change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
      });
      // The command rule alone decides: the person's own work at Full access, a Run's or an
      // automation program's, starts it now; a Supervised Run is asked.
      if (
        (caller.kind === "run" || caller.kind === "program") &&
        caller.accessMode === "full-access" &&
        access === "all"
      )
        await expect(update).resolves.toMatchObject({
          status: "done",
          result: { type: "plugins.workflow.start", runId: expect.any(String) },
        });
      else if (
        caller.kind === "run" &&
        caller.accessMode === "approval-required" &&
        access === "all"
      )
        await expect(update).resolves.toMatchObject({
          status: "pending",
          waitingFor: "approval",
          requestId: expect.any(String),
        });
      else await expect(update).rejects.toThrow();
    }
  }
});
