import { savePluginRule } from "../packages/database/src/plugin-agent-store.test-support.js";
/**
 * A workflow run goes on under whoever started it, as they stand now: every step is admitted
 * under the starter, it never asks, and a starter whose access narrowed is refused at its next
 * step. Real engine, the real command door, and the person's real approval of an asked start.
 */
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { sql } from "kysely";
import { z } from "zod";
import {
  createId,
  type AgentGrant,
  type AuthenticatedSession,
  type RequestId,
  type ThreadAccessMode,
} from "../packages/core/src/index.js";
import {
  admitPluginSchedule,
  setPluginRule,
  AgentConnectionStore,
  CommandRequestStore,
  createDatabase,
  OpensteerStore,
  PluginAgentStore,
  recordWorkflowStart,
  requirePersonalOwner,
  scheduleRequestsDecided,
  settlePluginSchedule,
  TriggerStore,
  workflowStarterRefusedMessage,
} from "../packages/database/src/index.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
  type TestDatabase,
} from "../packages/database/src/test-database.test-support.js";
import { seedPersonalFixture } from "../packages/database/src/personal-fixture.test-support.js";
import { createPersonalRunFixturePort } from "../packages/database/src/personal-run-fixture.test-support.js";
import type { HostApiServerContext } from "../packages/protocol/src/index.js";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";
import { PluginService } from "../apps/host/src/plugins/plugin-service.js";
import {
  PluginOwnerApi,
  type PluginOwnerApiOptions,
} from "../apps/host/src/plugins/plugin-owner-api.js";
import { PluginAuthority } from "../apps/host/src/plugins/plugin-authority.js";
import { EngineHome } from "../apps/host/src/plugins/plugin-publish.test-support.js";
import type { PluginAuthorization } from "../apps/host/src/plugins/engine-protocol.js";
import { personActor } from "../apps/host/src/commands/actor.js";
import { CommandRequestService } from "../apps/host/src/commands/requests.js";
import { pluginCommandHandler, type CommandRegistry } from "../apps/host/src/commands/registry.js";
import { CommandTools } from "../apps/host/src/mcp/handlers/commands.js";
import type { AdministrationToolHandlers } from "../apps/host/src/mcp/handlers/administration.js";
import type { AgentCaller, RunCaller } from "../apps/host/src/mcp/agent-caller.js";
import { fixtureConnectionCaller } from "./connection-caller.test-support.js";

const owner = { caller: "personal", mode: "automatic" } as const;
const deadline = <T>(work: Promise<T>, message: string) =>
  withTimeout(work, 20_000, { timeoutError: () => new Error(message) });

const source = `
import { defineApp, object, mutation, router, userInterval, workflow } from "apps";
const begin = mutation({ input: object({}) }, async (ctx) => {
  const run = await ctx.workflows.start({ workflow: "steps", input: {} });
  return run.id;
});
export default defineApp({}, {
  tools: router({ begin }),
  schedules: { begin: userInterval({ minutes: 1 }, begin, {}) },
  workflows: {
    steps: workflow({ input: object({}) }, async (ctx) => {
      const first = await ctx.step.do("first", async () => "first");
      const second = await ctx.step.do("second", async () => "second");
      return first + " " + second;
    }),
  },
});
`;

let database: ReturnType<typeof createDatabase>;
let store: OpensteerStore;
let service: PluginService;
let authority: PluginAuthority;
let api: PluginOwnerApi;
let door: CommandTools;
let requests: CommandRequestService;
let personal: Awaited<ReturnType<typeof seedPersonalFixture>>;
let context: HostApiServerContext;
let plugin: string;
/** Every authorization of a workflow run the engine asked for, in order. */
let checks: PluginAuthorization[];
/** Runs once, before the first step of a run is admitted (its second check: the start is first). */
let beforeFirstStep: (() => Promise<unknown>) | undefined;
/** Runs once, when the given check of a run has been admitted. */
let afterCheck: { number: number; change: () => Promise<unknown> } | undefined;

const files = pluginFixtureFiles(1).map((file) =>
  file.path === "index.ts" ? { ...file, content: source } : file,
);
let registry: Awaited<ReturnType<typeof pluginFixtureRegistry>>;
/** A Home with the plugin installed, made once: each test starts its own engine on its own copy. */
let installedHome: { readonly database: TestDatabase; readonly directory: string };
let installedPlugin: string;

function openHome(url: string, directory: string) {
  database = createDatabase({ connectionString: url });
  store = new OpensteerStore(database);
  authority = new PluginAuthority({
    store,
    settings: new PluginAgentStore(database),
    owner: async () => personal.userId,
  });
  checks = [];
  beforeFirstStep = undefined;
  afterCheck = undefined;
  service = new PluginService({
    releaseVersion: "1.0.0",
    databaseUrl: url,
    dataDirectory: directory,
    owner: "personal",
    credentialKey: new Uint8Array(32).fill(7),
    origin: "https://fixture.invalid",
    npmRegistry: registry.origin,
    selfOrigin: { origin: registry.origin, address: registry.address },
    processEntry: new URL("../apps/host/dist/plugin-engine.js", import.meta.url),
    bridge: fileURLToPath(new URL("../apps/host/dist/plugin-engine-bridge.json", import.meta.url)),
    authorize: async (input, signal) => {
      if (input.workflowRun) {
        checks.push(input);
        const run = checks.filter((check) => check.workflowRun === input.workflowRun);
        if (run.length === 2 && beforeFirstStep) {
          const change = beforeFirstStep;
          beforeFirstStep = undefined;
          await change();
        }
        if (run.length === afterCheck?.number) {
          const { change } = afterCheck;
          afterCheck = undefined;
          const admitted = await authority.authorize(input, signal);
          await change();
          return admitted;
        }
      }
      return authority.authorize(input, signal);
    },
    schedules: {
      admit: (input, process) => admitPluginSchedule(database, personal.userId, input, process),
      decided: (runs) => scheduleRequestsDecided(database, runs),
      settled: ({ runId, outcome, answered, reason }) =>
        settlePluginSchedule(database, runId, outcome, answered, reason),
    },
    idleMs: 0,
  });
}

beforeAll(async () => {
  registry = await pluginFixtureRegistry(undefined, files);
  const directory = await mkdtemp(join(tmpdir(), "opensteer-workflow-lineage-installed-"));
  installedHome = { database: await cloneTestDatabase("host"), directory };
  const seeding = createDatabase({ connectionString: installedHome.database.url });
  try {
    personal = await seedPersonalFixture(seeding, directory);
  } finally {
    await seeding.destroy();
  }
  openHome(installedHome.database.url, directory);
  try {
    await service.start();
    const installed = await service.install(
      {
        kind: "files",
        name: "Workflow lineage",
        files,
        publication: await new EngineHome(database, personal.userId).publication(
          "Workflow lineage",
        ),
      },
      owner,
    );
    if (installed.status !== "installed")
      throw new Error(`Fixture did not install: ${JSON.stringify(installed)}`);
    installedPlugin = installed.plugin.id;
  } finally {
    await service.close();
    await database.destroy();
  }
});
afterAll(async () => {
  await registry?.close();
  await installedHome?.database.drop();
  if (installedHome) await rm(installedHome.directory, { recursive: true, force: true });
});

beforeEach(async (testContext) => {
  const clone = await cloneTestDatabase("host", { fromSnapshotOf: installedHome.database });
  const directory = await mkdtemp(join(tmpdir(), "opensteer-workflow-lineage-"));
  testContext.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await cp(installedHome.directory, directory, { recursive: true });
  plugin = installedPlugin;
  openHome(clone.url, directory);
  testContext.onTestFinished(() => database.destroy());
  testContext.onTestFinished(() => service.close());
  await ownTestDatabaseProducer(clone.url, async () => ({ close: () => service.close() }));
  // Only the commands this file sends reach the owner API; the rest of it is not exercised.
  const ownerApi: Partial<PluginOwnerApiOptions> = {
    service,
    settings: new PluginAgentStore(database),
    assertOwner: (user) => requirePersonalOwner(database, user),
    accountLinked: async () => {},
    changed: () => {},
    recordWorkflowStart: (ownerId, subject, pluginId, key) =>
      recordWorkflowStart(database, ownerId, subject, pluginId, key),
  };
  api = new PluginOwnerApi(ownerApi as PluginOwnerApiOptions);
  requests = new CommandRequestService({
    store: new CommandRequestStore(database, store.requests),
    database,
    requests: store.requests,
    homeKind: "mac",
  });
  door = new CommandTools({
    database,
    registry: Object.fromEntries(
      (
        ["plugins.workflow.start", "plugins.schedule.configure", "plugins.schedule.run"] as const
      ).map((type) => [type, pluginCommandHandler(type, api)]),
    ) as unknown as CommandRegistry,
    requests: () => requests,
    administration: {} as AdministrationToolHandlers,
    secretDigestKey: Buffer.alloc(32, 0x33),
  });
  const sessionId = createId("authSession");
  await database
    .insertInto("authSessions")
    .values({
      id: sessionId as never,
      userId: personal.userId,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000),
      absoluteExpiresAt: new Date(Date.now() + 3_600_000),
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSeenAt: new Date(),
      deviceLabel: "Owner phone",
      ipAddress: null,
      userAgent: null,
    })
    .execute();
  const session = {
    id: sessionId,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    absoluteExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    user: {
      id: personal.userId,
      displayName: "Person",
      email: "fixture@example.test",
      emailVerified: true,
      disabledAt: null,
      image: null,
    },
  } as AuthenticatedSession;
  context = {
    session,
    headers: { host: "localhost:8799" },
    requestId: "fixture",
    requestUrl: "/",
    signal: new AbortController().signal,
    surface: "canonical",
    setHeader: () => {},
  } as HostApiServerContext;
  await service.start();
});

async function run(mode: ThreadAccessMode): Promise<RunCaller> {
  const port = createPersonalRunFixturePort(store);
  const task = await port.createTask({ ownerId: personal.userId, suffix: randomUUID() });
  await database
    .updateTable("threads")
    .set({ accessMode: mode })
    .where("id", "=", task.threadId)
    .execute();
  const started = await port.startTask(task.threadId, "Use plugins");
  const claims = await store.runCapabilityScope(started.run.id);
  const thread = await store.getThreadForOwner(task.threadId, personal.userId);
  if (!claims || !thread) throw new Error("Run fixture is incomplete");
  return {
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
}

async function connect(mode: ThreadAccessMode, grant: AgentGrant = { scope: "everything" }) {
  const connections = new AgentConnectionStore(database);
  const connection = await connections.create({
    userId: personal.userId,
    label: "External",
    clientName: "Fixture",
    accessMode: mode,
    resource: "http://127.0.0.1/mcp",
    expiresAt: new Date(Date.now() + 60_000),
    grant,
  });
  await connections.connect(connection.id, { accessHash: randomUUID() });
  return fixtureConnectionCaller(connection);
}

/** A trigger program anchored on a Run's task, as the runner signs it in. */
async function program(mode: ThreadAccessMode) {
  const anchor = await run(mode);
  const triggers = new TriggerStore(database);
  const created = await triggers.create({
    actorThreadId: null,
    anchorThreadId: anchor.thread.id,
    createdBy: personal.userId,
    idempotencyKey: randomUUID(),
    name: "trigger",
    source: {
      kind: "schedule",
      schedule: { kind: "cron", expression: "0 0 * * *", timezone: "UTC" },
    },
    script: { interpreter: null, text: "console.log('ok');" },
  });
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
  const caller = {
    kind: "program",
    userId: personal.userId,
    accessMode: anchor.accessMode,
    anchor: anchor.thread,
    key: `trigger:${occurrence.id}`,
    program: {
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      iss: "opensteer-host",
      jti: randomUUID(),
      kind: "trigger",
      aud: "opensteer-trigger-control",
      environmentId: personal.environmentId,
      executionGeneration: started.executionGeneration,
      occurrenceId: occurrence.id,
      requestedBy: personal.userId,
      runnerBootId: "fixture-boot",
      runnerId: personal.runnerId,
      threadId: anchor.thread.id,
    },
  } as AgentCaller;
  return { caller, anchor };
}

const commandAnswer = z.union([
  z.object({ status: z.literal("done"), result: z.record(z.string(), z.unknown()) }),
  z.object({ status: z.literal("pending"), requestId: z.string() }),
]);

/** The command through the agents' door: what it answered, and the Request if it asked. */
async function send(caller: AgentCaller, command: Record<string, unknown>) {
  return commandAnswer.parse(
    await door.opensteer_command({
      caller,
      input: { command },
      operationKey: randomUUID(),
    } as never),
  );
}

async function approve(requestId: string) {
  const row = await database
    .selectFrom("requests")
    .select("revision")
    .where("id", "=", requestId as RequestId)
    .executeTakeFirstOrThrow();
  return requests.approve(
    personActor(context),
    {
      requestId: requestId as RequestId,
      expectedRevision: String(row.revision),
      idempotencyKey: `approve-${requestId}`,
    },
    (approver, command) => api.command(command as never, context, approver.proposal),
    (proposal) => personActor(context, proposal),
  );
}

const startCommand = () => ({
  type: "plugins.workflow.start",
  pluginId: plugin,
  workflow: "steps",
  input: {},
});

async function runIds() {
  const page = z
    .object({ items: z.array(z.object({ id: z.string() })) })
    .parse(await service.manage({ operation: "workflowRuns.list", input: { app: plugin } }, owner));
  return page.items.map(({ id }) => id);
}

const ended = z.union([
  z.object({ id: z.string(), status: z.literal("complete"), output: z.unknown() }),
  z.object({
    id: z.string(),
    status: z.literal("errored"),
    error: z.string(),
    failure: z.object({ message: z.string().optional() }).loose().optional(),
  }),
  z.object({ id: z.string(), status: z.literal("terminated") }),
]);

/** The run once it has ended. */
async function settled(runId: string) {
  return vi.waitFor(
    async () => {
      const view = await service.manage(
        { operation: "workflowRuns.get", input: { app: plugin, run: runId } },
        owner,
      );
      const parsed = ended.safeParse(view);
      expect(parsed.success, `Run ${runId} has not ended: ${JSON.stringify(view)}`).toBe(true);
      return parsed.data!;
    },
    { timeout: 60_000, interval: 200 },
  );
}

async function onlyRun() {
  const ids = await vi.waitFor(
    async () => {
      const ids = await runIds();
      expect(ids).toHaveLength(1);
      return ids;
    },
    { timeout: 20_000 },
  );
  return ids[0]!;
}

async function openRequests() {
  return database
    .selectFrom("requests")
    .select(["id", "kind"])
    .where("status", "=", "pending")
    .execute();
}

const refused = {
  status: "errored",
  error: "approval",
  failure: expect.objectContaining({ message: workflowStarterRefusedMessage }),
};

test("narrowing the starter's task after the start refuses the run's next step, never asks", async () => {
  const caller = await run("full-access");
  beforeFirstStep = () =>
    store.updateThreadAccessMode({
      threadId: caller.thread.id,
      requestedBy: personal.userId,
      accessMode: "approval-required",
    });
  const answer = await send(caller, startCommand());
  expect(answer).toMatchObject({ status: "done", result: { type: "plugins.workflow.start" } });
  const runId = z
    .object({ runId: z.string() })
    .parse(answer.status === "done" ? answer.result : null).runId;
  expect(await deadline(settled(runId), "The refused run never ended")).toMatchObject(refused);
  expect(await openRequests()).toEqual([]);
});

function changeAccess(rule: "ask" | "refuse") {
  return setPluginRule(
    database,
    {
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId: plugin, source: { kind: "plugin" }, rule },
    },
    { ownerUserId: personal.userId },
  );
}

test.each(["ask", "refuse"] as const)(
  "%s stops the next workflow step without a request",
  async (decision) => {
    const caller = await run("full-access");
    beforeFirstStep = () => changeAccess(decision);
    const answer = await send(caller, startCommand());
    if (answer.status !== "done") throw new Error("The start asked");
    const { runId } = z.object({ runId: z.string() }).parse(answer.result);
    expect(await deadline(settled(runId), "Workflow still running")).toMatchObject({
      status: "errored",
      error: "approval",
      failure: {
        message:
          decision === "ask" ? expect.stringMatching(/asked first/) : workflowStarterRefusedMessage,
      },
    });
    expect(await openRequests()).toEqual([]);
  },
);

test.each(
  // The start is the first check; reading the step's accounts and supplying them are the next two.
  (["ask", "refuse"] as const).flatMap((decision) =>
    [1, 2, 3].map((number) => ({ decision, number })),
  ),
)(
  "$decision set after check $number of a run names why the run stopped",
  async ({ decision, number }) => {
    const caller = await run("full-access");
    afterCheck = { number, change: () => changeAccess(decision) };
    const answer = await send(caller, startCommand());
    if (answer.status !== "done") throw new Error("The start asked");
    const { runId } = z.object({ runId: z.string() }).parse(answer.result);
    expect(await deadline(settled(runId), "Workflow still running")).toMatchObject({
      status: "errored",
      error: "approval",
      failure: {
        message:
          decision === "ask" ? expect.stringMatching(/asked first/) : workflowStarterRefusedMessage,
      },
    });
    expect(await openRequests()).toEqual([]);
  },
);

test("a step refused during reconciliation names the rule at admission", async () => {
  const caller = await run("full-access");
  const retryAdmitted = Promise.withResolvers<void>();
  const ruleChanged = Promise.withResolvers<void>();
  const authorize = authority.authorize.bind(authority);
  const settings = authority.options.settings;
  const read = settings.settings.bind(settings);
  let checksStarted = 0;
  vi.spyOn(authority, "authorize").mockImplementation(async (input, ...args) => {
    if (!input.workflowRun) return authorize(input, ...args);
    const check = ++checksStarted;
    if (check === 3) {
      // The first step reads Allow. Change only the plugin before it is admitted.
      vi.spyOn(settings, "settings").mockImplementationOnce(async (ownerId) => {
        const rows = await read(ownerId);
        expect(rows.find((row) => row.pluginId === plugin)?.decision).toBe("allow");
        await changeAccess("ask");
        ruleChanged.resolve();
        return rows;
      });
    }
    const result = await authorize(input, ...args);
    // Hold the first start in the queue until reconciliation admits another start.
    // Let the first start reach the step while the second reply is still in flight.
    if (check === 1) await deadline(retryAdmitted.promise, "The queued run was not reconciled");
    if (check === 2) {
      retryAdmitted.resolve();
      await deadline(ruleChanged.promise, "The step did not read the plugin rule");
    }
    return result;
  });

  const answer = await send(caller, startCommand());
  if (answer.status !== "done") throw new Error("The start asked");
  const { runId } = z.object({ runId: z.string() }).parse(answer.result);
  expect(await deadline(settled(runId), "Workflow still running")).toMatchObject({
    status: "errored",
    error: "approval",
    failure: { message: expect.stringMatching(/asked first/) },
  });
  expect(await openRequests()).toEqual([]);
});

test.each(["ask", "refuse"] as const)(
  "%s skips a due schedule and refuses webhooks",
  async (decision) => {
    const caller = await run("full-access");
    const enabled = await send(caller, {
      type: "plugins.schedule.configure",
      pluginId: plugin,
      schedule: "begin",
      enabled: true,
    });
    if (enabled.status === "pending") await approve(enabled.requestId);
    await changeAccess(decision);
    await expect(
      service.webhook(
        {
          plugin,
          subscription: "whk_skipped_fixture",
          request: { url: "https://example.com/", method: "GET", headers: {}, body: "" },
        },
        owner,
      ),
    ).rejects.toMatchObject({
      message:
        decision === "ask"
          ? expect.stringMatching(/asked first/)
          : "Plugin operation is not authorized",
    });
    await sql`update plugin_engine.plugin_engine_schedules set next_at=now() at time zone 'UTC' where app=${plugin} and name='begin'`.execute(
      database,
    );
    await vi.waitFor(
      async () => {
        const { rows } = await sql<{
          skipped: boolean;
        }>`select next_at > (now() at time zone 'UTC') as skipped from plugin_engine.plugin_engine_schedules where app=${plugin} and name='begin'`.execute(
          database,
        );
        expect(rows).toEqual([{ skipped: true }]);
      },
      { timeout: 20000 },
    );
    expect(await openRequests()).toEqual([]);
    expect(await runIds()).toEqual([]);
  },
);

test("an unchanged start the door ran now runs every step", async () => {
  const caller = await run("full-access");
  const answer = await send(caller, startCommand());
  if (answer.status !== "done") throw new Error("The start asked");
  const runId = z.object({ runId: z.string() }).parse(answer.result).runId;
  expect(await settled(runId)).toMatchObject({ status: "complete", output: "first second" });
  // The start and at least one step were each admitted under the starter.
  expect(checks.filter((check) => check.workflowRun === runId).length).toBeGreaterThan(1);
});

test("an unchanged Supervised start the person approved runs every step without asking", async () => {
  const caller = await run("approval-required");
  const answer = await send(caller, startCommand());
  expect(answer).toMatchObject({ status: "pending" });
  if (answer.status !== "pending") throw new Error("The start did not ask");
  await approve(answer.requestId);
  const runId = await onlyRun();
  expect(
    await database
      .selectFrom("pluginWorkflowAuthority")
      .select(["runId", "modeCeiling", "starterThreadId"])
      .execute(),
  ).toEqual([{ runId, modeCeiling: "approval-required", starterThreadId: caller.thread.id }]);
  expect(await settled(runId)).toMatchObject({ status: "complete", output: "first second" });
  expect(await openRequests()).toEqual([]);
});

test("Disconnecting the starter refuses the run's next step", async () => {
  const caller = await connect("full-access");
  beforeFirstStep = async () => {
    await new AgentConnectionStore(database).revoke(caller.userId, caller.connectionId);
  };
  const answer = await send(caller, startCommand());
  expect(answer).toMatchObject({ status: "done", result: { type: "plugins.workflow.start" } });
  const runId = z
    .object({ runId: z.string() })
    .parse(answer.status === "done" ? answer.result : null).runId;
  expect(await deadline(settled(runId), "The refused run never ended")).toMatchObject(refused);
  expect(await openRequests()).toEqual([]);
});

test("a program's start follows its anchor task: narrowing it refuses the next step", async () => {
  const { caller, anchor } = await program("full-access");
  beforeFirstStep = () =>
    store.updateThreadAccessMode({
      threadId: anchor.thread.id,
      requestedBy: personal.userId,
      accessMode: "approval-required",
    });
  const answer = await send(caller, startCommand());
  if (answer.status === "pending") await approve(answer.requestId);
  const runId = await onlyRun();
  expect(await deadline(settled(runId), "The refused run never ended")).toMatchObject(refused);
});

test("a schedule and a workflow use only their starter's writable accounts", async () => {
  const name = "Scheduled calendars";
  const files = pluginFixtureFiles(1, ["api.fixture.invalid"]).map((file) =>
    file.path !== "index.ts"
      ? file
      : {
          ...file,
          content:
            file.content.slice(0, file.content.indexOf("export default")) +
            `
      import { userInterval, workflow } from "apps";
      export default defineApp({user:{accounts:{ calendars: service.many() }}}, async ({user}) => {
        const begin = mutation({ input: object({}) }, async ctx =>
          (await ctx.workflows.start({ workflow: "steps", input: {} })).id);
        return {
          tools: router({begin}),
          schedules: { begin: userInterval({minutes: 1}, begin, {}) },
          workflows: {steps: workflow({input: object({})}, async ctx =>
            ctx.step.do("accounts", async () => user.accounts.calendars.map(a => a.id)))},
        };
      });`,
        },
  );
  const installed = await service.install(
    {
      kind: "files",
      name,
      files,
      publication: await new EngineHome(database, personal.userId).publication(name),
    },
    owner,
  );
  if (installed.status !== "installed") throw new Error(JSON.stringify(installed));
  plugin = installed.plugin.id;
  const target = { plugin, requirement: "calendars", scope: "user" as const };
  const link = async (label: string) => {
    const account = await service.createApiKeyAccount(
      {
        provider: installed.plugin.requirements.accounts.calendars!.provider,
        method: "key",
        label,
        fields: { token: "fixture-" + label },
      },
      owner,
    );
    await service.linkAccount(
      { ...target, account: account.id, consent: await service.reviewAccountLink(target, owner) },
      owner,
    );
    return account.id;
  };
  const work = await link("Work");
  const personalAccount = await link("Personal");
  const caller = await connect("full-access", {
    scope: "selected",
    tasks: true,
    resources: [
      {
        kind: "plugin",
        target: { kind: "installed", pluginId: plugin },
        access: "read-write",
        accounts: [
          { accountId: work, access: "read" },
          { accountId: personalAccount, access: "read-write" },
        ],
      },
    ],
  });
  const enabled = await send(caller, {
    type: "plugins.schedule.configure",
    pluginId: plugin,
    schedule: "begin",
    enabled: true,
  });
  if (enabled.status === "pending") await approve(enabled.requestId);
  await sql`UPDATE plugin_engine.plugin_engine_schedules SET next_at = (now() AT TIME ZONE 'UTC') WHERE app = ${plugin} AND name = 'begin'`.execute(
    database,
  );
  const scheduled = await onlyRun();
  expect(await settled(scheduled)).toMatchObject({ status: "complete", output: [personalAccount] });
  const started = await send(caller, startCommand());
  if (started.status === "pending") await approve(started.requestId);
  const direct = (await runIds()).find((id) => id !== scheduled);
  expect(direct).toBeDefined();
  expect(await settled(direct!)).toMatchObject({ status: "complete", output: [personalAccount] });

  const native = await run("full-access");
  const history = (subject: AgentCaller) =>
    authority.scoped(subject, () =>
      service.resourcesRead(
        { pluginId: plugin, resource: "workflows", outputs: true },
        authority.admit(subject),
      ),
    );
  const preview = { output: { preview: JSON.stringify([personalAccount]), truncated: false } };
  await savePluginRule(database, personal.userId, plugin, "refuse", work);
  await savePluginRule(database, personal.userId, plugin, "allow", personalAccount, {
    kind: "readOnly",
  });
  expect(await history(native)).toMatchObject({ items: [preview, preview] });
  expect(JSON.stringify(await history(caller))).not.toContain(personalAccount);
  await savePluginRule(database, personal.userId, plugin, "refuse", personalAccount);
  await savePluginRule(database, personal.userId, plugin, "allow", work, { kind: "readOnly" });
  expect(JSON.stringify(await history(native))).not.toContain(personalAccount);

  // Losing permission to run a schedule must not break the owner's schedule list.
  const list = () => service.manage({ operation: "schedules.list", input: { app: plugin } }, owner);
  const checkUpdate = async (minutes: number) => {
    expect(await list()).toContainEqual(expect.objectContaining({ name: "begin" }));
    const update = await service.install(
      {
        kind: "files",
        files: files.map((file) =>
          file.path !== "index.ts"
            ? file
            : {
                ...file,
                content: file.content.replace("minutes: 1", "minutes: " + minutes),
              },
        ),
        publication: await new EngineHome(database, personal.userId).publication(name, plugin),
      },
      owner,
    );
    expect(update.status).toBe("installed");
    expect(await list()).toContainEqual(expect.objectContaining({ name: "begin" }));
  };
  await savePluginRule(database, personal.userId, plugin, "refuse");
  await checkUpdate(5);
  await savePluginRule(database, personal.userId, plugin, "allow");
  await new AgentConnectionStore(database).revoke(caller.userId, caller.connectionId);
  await checkUpdate(10);
}, 90_000);

test("a run a schedule's firing starts follows the schedule's enabler", async () => {
  const caller = await run("full-access");
  const enabled = await send(caller, {
    type: "plugins.schedule.configure",
    pluginId: plugin,
    schedule: "begin",
    enabled: true,
  });
  if (enabled.status === "pending") await approve(enabled.requestId);
  beforeFirstStep = () =>
    store.updateThreadAccessMode({
      threadId: caller.thread.id,
      requestedBy: personal.userId,
      accessMode: "approval-required",
    });
  await sql`UPDATE plugin_engine.plugin_engine_schedules SET next_at = (now() AT TIME ZONE 'UTC') WHERE app = ${plugin} AND name = 'begin'`.execute(
    database,
  );
  const runId = await onlyRun();
  expect(
    await database
      .selectFrom("pluginWorkflowAuthority")
      .select(["runId", "starterThreadId", "starterConnectionId"])
      .execute(),
  ).toEqual([{ runId, starterThreadId: caller.thread.id, starterConnectionId: null }]);
  expect(await deadline(settled(runId), "The refused run never ended")).toMatchObject(refused);
});

test("a manual firing keeps the schedule's enabler after the requester disconnects", async () => {
  const caller = await connect("full-access");
  await api.command(
    {
      type: "plugins.schedule.configure",
      pluginId: plugin,
      schedule: "begin",
      enabled: true,
      idempotencyKey: randomUUID(),
    },
    context,
  );
  const {
    rows: [copy],
  } = await sql<{ id: string }>`
    select id from plugin_engine.plugin_engine_schedules where app = ${plugin} and name = 'begin'
  `.execute(database);
  beforeFirstStep = async () => {
    await new AgentConnectionStore(database).revoke(caller.userId, caller.connectionId);
  };
  const answer = await send(caller, {
    type: "plugins.schedule.run",
    pluginId: plugin,
    schedule: "begin",
    scheduleId: copy!.id,
  });
  expect(answer).toMatchObject({ status: "pending" });
  if (answer.status !== "pending") throw new Error("The person's schedule ran without approval");
  await approve(answer.requestId);
  const runId = await onlyRun();
  expect(await settled(runId)).toMatchObject({ status: "complete", output: "first second" });
  expect(
    await database
      .selectFrom("pluginWorkflowAuthority")
      .select("starterConnectionId")
      .where("runId", "=", runId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ starterConnectionId: null });
  expect(beforeFirstStep).toBeUndefined();
});

test("a schedule's firing reads its enabler's task as it stands now: narrowed, the firing asks", async () => {
  const caller = await run("full-access");
  const enabled = await send(caller, {
    type: "plugins.schedule.configure",
    pluginId: plugin,
    schedule: "begin",
    enabled: true,
  });
  if (enabled.status === "pending") await approve(enabled.requestId);
  await store.updateThreadAccessMode({
    threadId: caller.thread.id,
    requestedBy: personal.userId,
    accessMode: "approval-required",
  });
  await sql`UPDATE plugin_engine.plugin_engine_schedules SET next_at = (now() AT TIME ZONE 'UTC') WHERE app = ${plugin} AND name = 'begin'`.execute(
    database,
  );
  await vi.waitFor(
    async () =>
      expect(await openRequests()).toEqual([expect.objectContaining({ kind: "plugin.approval" })]),
    { timeout: 20_000 },
  );
  expect(await runIds()).toEqual([]);
});

test("the person's own start records its starter and runs as it always has", async () => {
  beforeFirstStep = async () => {
    // Nothing an agent holds narrows the person's own run.
    const caller = await run("approval-required");
    await store.updateThreadAccessMode({
      threadId: caller.thread.id,
      requestedBy: personal.userId,
      accessMode: "approval-required",
    });
  };
  const started = await api.command(
    { ...startCommand(), idempotencyKey: randomUUID() } as never,
    context,
  );
  const runId = z.object({ runId: z.string() }).parse(started).runId;
  expect(await settled(runId)).toMatchObject({ status: "complete", output: "first second" });
  expect(await database.selectFrom("pluginWorkflowAuthority").selectAll().execute()).toEqual([
    expect.objectContaining({ runId, starterConnectionId: null, starterThreadId: null }),
  ]);
});

test.each(["missing", "steps"])(
  "separates the person's start of %s from the agent's start with the same key",
  async (workflow) => {
    const caller = await connect("approval-required");
    const answer = await send(caller, startCommand());
    if (answer.status !== "pending") throw new Error("The start did not ask");
    const idempotencyKey = `command-request:${answer.requestId}`;
    const personStart = api.command(
      { ...startCommand(), workflow, idempotencyKey } as never,
      context,
    );
    let personalRun: string | null = null;
    if (workflow === "missing") await expect(personStart).rejects.toThrow();
    else personalRun = z.object({ runId: z.string() }).parse(await personStart).runId;
    const starters = () =>
      database
        .selectFrom("pluginWorkflowAuthority")
        .select(["startKey", "runId", "starterConnectionId"])
        .where("pluginId", "=", plugin)
        .execute();
    expect(await starters()).toEqual([
      expect.objectContaining({ runId: personalRun, starterConnectionId: null }),
    ]);

    await approve(answer.requestId);
    const runId = (await runIds()).find((id) => id !== personalRun);
    expect.soft(runId).toBeDefined();
    expect(await starters()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ runId: personalRun, starterConnectionId: null }),
        expect.objectContaining({ runId, starterConnectionId: caller.connectionId }),
      ]),
    );
    const rows = await starters();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(({ startKey }) => startKey)).size).toBe(2);
  },
);

test("a saved run with no starter is refused when the engine tries its next step", async () => {
  const caller = await run("full-access");
  beforeFirstStep = async () => {
    await database.deleteFrom("pluginWorkflowAuthority").where("pluginId", "=", plugin).execute();
  };
  const answer = await send(caller, startCommand());
  if (answer.status !== "done") throw new Error("The start asked");
  const runId = z.object({ runId: z.string() }).parse(answer.result).runId;
  expect(await settled(runId)).toMatchObject(refused);
});

function setStarterMode(caller: RunCaller, accessMode: ThreadAccessMode) {
  return store.updateThreadAccessMode({
    threadId: caller.thread.id,
    requestedBy: personal.userId,
    accessMode,
  });
}

test("a queued start refused during reconciliation stays refused when access returns", async () => {
  const caller = await run("full-access");
  // Hold the first dispatch until the reconciler checks the same queued run with narrower access.
  const checked = Promise.withResolvers<void>();
  const authorize = authority.authorize.bind(authority);
  beforeFirstStep = () => setStarterMode(caller, "approval-required");
  vi.spyOn(authority, "authorize").mockImplementation(async (input, ...args) => {
    if (!input.workflowRun) return authorize(input, ...args);
    const check = checks.length;
    if (check === 1) await deadline(checked.promise, "The queued run was not reconciled");
    const result = await authorize(input, ...args);
    if (check === 2) checked.resolve();
    return result;
  });

  const answer = await send(caller, startCommand());
  if (answer.status !== "done") throw new Error("The start asked");
  const { runId } = z.object({ runId: z.string() }).parse(answer.result);
  await setStarterMode(caller, "full-access");
  expect(await settled(runId)).toMatchObject(refused);
  expect(await openRequests()).toEqual([]);
});

test("a late dispatch refusal leaves a running workflow alone", async () => {
  const caller = await run("full-access");
  // The first refusal is in flight when the retry admits the run and reaches its first step.
  const restored = Promise.withResolvers<void>();
  const running = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const authorize = authority.authorize.bind(authority);
  vi.spyOn(authority, "authorize").mockImplementation(async (input, ...args) => {
    if (!input.workflowRun) return authorize(input, ...args);
    const check = checks.length;
    if (check === 1) {
      await setStarterMode(caller, "approval-required");
      const refusedStart = await authorize(input, ...args);
      expect(refusedStart.allowed).toBe(false);
      await setStarterMode(caller, "full-access");
      restored.resolve();
      await deadline(running.promise, "The retry did not reach the first step");
      return refusedStart;
    }
    if (check === 2) await deadline(restored.promise, "Access was not restored");
    if (check === 3) {
      running.resolve();
      await deadline(answered.promise, "The original start did not return");
    }
    return authorize(input, ...args);
  });
  const answer = await send(caller, startCommand()).finally(() => answered.resolve());
  if (answer.status !== "done") throw new Error("The start asked");
  const { runId } = z.object({ runId: z.string() }).parse(answer.result);
  expect(await settled(runId)).toMatchObject({ status: "complete", output: "first second" });
});
