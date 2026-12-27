import { ofNoCompany } from "../packages/database/src/company.test-support.js";
import { AccessAsk } from "../apps/host/src/access/access-ask.js";
import { pluginCommands } from "./plugin-command.test-support.js";
import type { CommandRequestService } from "../apps/host/src/commands/requests.js";
import { discoverHandler } from "../apps/host/src/mcp/handlers/discover.js";
import { localToolPath } from "../apps/host/src/plugins/provider-names.js";
import { installPersonalMutationHooks } from "../packages/database/src/personal-mutation.js";
import { beforeAll, afterAll, afterEach, expect, vi } from "vitest";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  createId,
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
  TriggerStore,
  AgentConnectionStore,
  recordWorkflowStart,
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
import { createPersonalRunFixturePort } from "../packages/database/src/personal-run-fixture.test-support.js";
import { AgentHomeFiles } from "../apps/host/src/threads/agent-home-files.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "../apps/host/src/threads/home-files.test-support.js";
import { EngineHome, sandboxHome } from "../apps/host/src/plugins/plugin-publish.test-support.js";
import { PluginOwnerApi } from "../apps/host/src/plugins/plugin-owner-api.js";
import { PluginService } from "../apps/host/src/plugins/plugin-service.js";
import { PluginCatalog } from "../apps/host/src/plugins/plugin-catalog.js";
import { CatalogFeed } from "@opensteer/plugin-engine-catalog/feed";
import { RealtimeHub } from "../packages/orchestration/src/index.js";
import { PluginAuthority } from "../apps/host/src/plugins/plugin-authority.js";
import { AgentWorkService } from "../apps/host/src/agent-work/agent-work-service.js";
import { PluginExecutions } from "../apps/host/src/plugins/plugin-executions.js";
import { PluginToolHandlers } from "../apps/host/src/mcp/handlers/plugins.js";
import type { ToolCall } from "../apps/host/src/mcp/handlers/index.js";
import { OpensteerMcpService } from "../apps/host/src/mcp/opensteer-mcp-service.js";
import { exportPluginSource } from "../apps/host/src/plugins/plugin-source.js";
import type { AgentCaller, RunCaller } from "../apps/host/src/mcp/agent-caller.js";
import { fixtureConnectionCaller } from "./connection-caller.test-support.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";
import { processSupervisorExecutableVariable } from "@opensteer/shared/processControl";
import { withTimeout } from "@opensteer/shared/withTimeout";

/** What a test replaces, or a hook puts in place anew: an import cannot be assigned to. */
export const wired = {
  discoveryWrites: [] as Array<{ path: string; method: string }>,
  hostingMacStopped: false,
} as {
  authority: PluginAuthority;
  service: PluginService;
  executions: PluginExecutions;
  mcp: OpensteerMcpService;
  effectObserved: (() => void) | undefined;
  discoveryWrites: Array<{ path: string; method: string }>;
  waitingForPlugin: (() => void) | undefined;
  hostingMacStopped: boolean;
  holdWorkflowStep: ((respond: () => void) => void) | undefined;
  exportWait: (() => Promise<void>) | undefined;
  current: AgentCaller;
  authorizationWait:
    | ((
        input: import("../apps/host/src/plugins/engine-protocol.js").PluginAuthorization,
      ) => Promise<void>)
    | undefined;
};
export const deadline = <T>(promise: Promise<T>, message: string, ms = 15000) =>
  withTimeout(promise, ms, { timeoutError: () => new Error(message) });
/**
 * How long a plugin's open question waits for its answer and resumption. Long enough that a
 * handoff to a later Run (the person answers, the task wakes, a new Run resumes) fits on a loaded
 * machine; the expiry test waits it out.
 */
export const interactionTtlMs = 10_000;
export const ownerContext = { caller: "personal", mode: "automatic" as const };
export let directory: string;
let databaseUrl: string;
export let database: ReturnType<typeof createDatabase>;
export let store: OpensteerStore;
export let records: PluginAgentStore;
export let handlers: PluginToolHandlers;
export let commandRequests: CommandRequestService;
export let agentWork: AgentWorkService;
export let registry: Awaited<ReturnType<typeof pluginFixtureRegistry>>;
export let personal: Awaited<ReturnType<typeof seedPersonalFixture>>;
export let plugin: string;
export let homeFiles: AgentHomeFiles;
export let home: EngineHome;
export const events = new EventEmitter();
/** Tells what each commit changed, as a Home does. */
export const realtime = new RealtimeHub();
export const errors: unknown[] = [];
const enginePhases: string[] = [];
export let effects = 0;
export let workStop: Promise<void> | undefined;
// Independent tasks share this Home's ready native harness, just as they do in the app.
let parentTask: RunCaller["thread"];
export async function run(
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
export const record = z.record(z.string(), z.unknown());
/** A workflow an agent started through the command door: its run's id is the result's. */
export const doorWorkflowRun = z
  .object({ status: z.literal("done"), result: z.object({ runId: z.string() }) })
  .transform(({ result }) => ({ id: result.runId }));
export async function call(
  caller: AgentCaller,
  name: string,
  input: unknown,
  held = false,
  operationKey: string = randomUUID(),
) {
  wired.current = caller;
  const result = held
    ? await wired.mcp.callToolResult("token", name, input, {
        operationKey,
        caller,
        longRequestHold: false,
      })
    : await wired.mcp.callTool("token", name, input, { operationKey, caller });
  return record.parse(held ? record.parse(result).structuredContent : result);
}
export async function expectRemoved(caller: AgentCaller, name: string, input: unknown) {
  const unknown = await call(caller, "unknown_fixture_tool", input, true);
  const removed = await call(caller, name, input, true);
  expect(JSON.stringify(removed)).toBe(JSON.stringify(unknown));
  expect(removed).toMatchObject({ error: { code: "not_found" } });
}
export async function discoverDocument(caller: AgentCaller, slug: string, name: string) {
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
export async function pendingRequest(caller: RunCaller) {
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
export async function answer(
  id: RequestId,
  accept = true,
  content?: Record<string, z.infer<ReturnType<typeof z.json>>>,
) {
  const request = await store.requests.get(id);
  return wired.executions.respond({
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
export function createPluginService(dataDirectory = directory) {
  return new PluginService({
    limits: { interactionTtlMs },
    databaseUrl,
    dataDirectory,
    owner: "personal",
    credentialKey: new Uint8Array(32).fill(2),
    origin: "https://fixture.invalid",
    // Windows says what became of an engine only when its supervisor started it, as in the app.
    ...(process.platform === "win32"
      ? { processSupervisorPath: process.env[processSupervisorExecutableVariable]! }
      : {}),
    npmRegistry: registry.origin,
    selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
    processEntry: new URL("../apps/host/dist/plugin-engine.js", import.meta.url),
    bridge: fileURLToPath(new URL("../apps/host/dist/plugin-engine-bridge.json", import.meta.url)),
    authorize: async (input, signal) => {
      const result = await wired.authority.authorize(input, signal);
      await wired.authorizationWait?.(input);
      return result;
    },
    onExecution: (e) => wired.executions?.report(e),
    purgeAccountData: (plugins) => wired.executions.purgeAccountData(personal.userId, plugins),
    scrubRemovedWorkspacePlugin: (plugin) => wired.executions.scrubRemovedWorkspacePlugin(plugin),
    onDiagnostic: (phase) => enginePhases.push(phase),
    onState: (s) => events.emit(s.status),
  });
}
export function createPluginAuthority() {
  return new PluginAuthority({
    store,
    settings: records,
    owner: async () => personal.userId,
    // Like the Host, wait for the execution report before checking its authority.
    beforeAuthorize: () => wired.executions.settled(),
    computerStopped: () => wired.hostingMacStopped,
    // As the Host wires it, a program's own tool call can ask the person.
    access: () => new AccessAsk(store.database, () => commandRequests),
  });
}
export function createPluginExecutions(service: PluginService) {
  return new PluginExecutions({
    service,
    store,
    records,
    authority: wired.authority,
    onError: (e) => errors.push(e),
  });
}
/**
 * The registry's side of the agent's plugin list: every plugin here is one the engine runs, so
 * an agent's removal goes through the engine and version numbers map to the engine's versions.
 */
export function pluginOwnerApi() {
  return new PluginOwnerApi({
    service: wired.service,
    ...sandboxHome({
      database,
      service: wired.service,
      agentHome: async () => personal.agentHome,
      catalogUrl: `${registry.origin}/catalog`,
      cancelPlugin: (owner, plugin) => wired.executions.cancelPlugin(owner, plugin),
    }),
    settings: records,
    assertOwner: async () => {},
    accountLinked: async () => {},
    cancelPlugin: (owner, plugin, reason) => wired.executions.cancelPlugin(owner, plugin, reason),
    changed: () => {},
    recordWorkflowStart: (owner, subject, pluginId, key) =>
      recordWorkflowStart(database, owner, subject, pluginId, key),
  });
}
export function ownerCommandContext(): Parameters<PluginOwnerApi["command"]>[1] {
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
export function createPluginMcp(pluginService = wired.service) {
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
    authority: wired.authority,
    executions: wired.executions,
    store,
    settings: records,
    owner: () => pluginOwner(),
    catalog: new PluginCatalog(new CatalogFeed({ url: `${registry.origin}/catalog` }), []),
    exportFiles: async (_c, d, f, authorize, signal) => {
      await wired.exportWait?.();
      return exportPluginSource(homeFiles, d, f.files, authorize, signal);
    },
  });
  if (pluginService === wired.service) {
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
    callers: { authenticate: async () => wired.current },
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
    pluginExecutions: wired.executions,
  });
}
export async function program(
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
export async function connect(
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
export async function connectedRun(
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
export const readCall = { calls: { path: "tools.fixture.read", input: { amount: 1 } } };
export const writeCall = { calls: { path: "tools.fixture.reviewed", input: { amount: 7 } } };
export const ruleFor = (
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
// SIGUSR2 terminates the test engine without its shutdown handler. These cases
// need crash recovery. SIGKILL has its own test for suppressing a restart.
export function crashEngine(pid: number) {
  // Windows knows no such signal: there an engine that was ended just exits.
  process.kill(pid, process.platform === "win32" ? "SIGKILL" : "SIGUSR2");
}
/** Gives a test file its own Home with the fixture plugin installed. */
export function usePluginAgentHome() {
  beforeAll(async () => {
    const clone = await cloneTestDatabase("host");
    databaseUrl = clone.url;
    database = ofNoCompany(createDatabase({ connectionString: databaseUrl }));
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
    wired.authority = createPluginAuthority();
    registry = await pluginFixtureRegistry(
      () => wired.waitingForPlugin?.(),
      pluginFixtureFiles(1),
      (request, response) => {
        if (request.url === "/workflow-stop-hold" && wired.holdWorkflowStep) {
          wired.holdWorkflowStep(() => response.end("released"));
          return true;
        }
        if (request.url?.startsWith("/workflow-stop-")) {
          response.end("ok");
          return true;
        }
        if (request.url?.startsWith("/discover-")) {
          wired.discoveryWrites.push({ path: request.url, method: request.method ?? "" });
          response.end("ok");
          return true;
        }
        if (request.url !== "/effect") return false;
        effects++;
        if (wired.effectObserved) wired.effectObserved();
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
    wired.service = createPluginService();
    await ownTestDatabaseProducer(clone.url, async () => ({ close: () => wired.service.close() }));
    wired.executions = createPluginExecutions(wired.service);
    installPersonalMutationHooks(database, {
      wake: (notice) => realtime.wake(notice.head, notice.changedScopes),
      onFailure: (error) => errors.push(error),
      react: (reaction) => {
        if (
          reaction.type === "requestChanged" ||
          reaction.type === "runChanged" ||
          reaction.type === "runFinished"
        ) {
          events.emit(reaction.type, reaction);
          wired.executions.observe(reaction);
        }
      },
    });
    await wired.executions.recover();
    await deadline(wired.service.start(), "Plugin engine did not start").catch((cause: unknown) => {
      throw new Error(
        `Plugin engine did not start: ${JSON.stringify({ state: wired.service.state(), phases: enginePhases })}`,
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
    const installed = await wired.service.install(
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
        workStop = wired.executions.stopForBinding(bindingId).catch((error: unknown) => {
          errors.push(error);
        });
      },
    });
    wired.mcp = createPluginMcp();
  }, 60000);
  afterEach(async () => {
    await savePluginRule(database, personal.userId, plugin, "allow");
    await wired.executions.settled();
    expect(errors.splice(0)).toEqual([]);
  });
  afterAll(async () => {
    agentWork?.shutdown();
    await agentWork?.drain();
    homeFiles?.close();
    await wired.mcp?.close();
    await wired.executions?.close();
    await wired.service?.close();
    await registry?.close();
    await database?.destroy();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
}
