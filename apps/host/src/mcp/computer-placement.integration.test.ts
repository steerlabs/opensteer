import { commandActivity } from "../commands/activity.js";
import { macAppTarget } from "./device-things.test-support.js";
import {
  createId,
  AppIdSchema,
  DeviceIdSchema,
  HarnessIdSchema,
  ThreadIdSchema,
  type AgentGrant,
  type HarnessInstanceId,
  type RunnerId,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  admitCommand,
  admitServerPlacement,
  AgentConnectionStore,
  commandHolds,
  OpensteerStore,
  personalComputerGrant,
} from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { startPersonalQueuedRunFixture } from "@opensteer/database/test-support/personal-run";
import {
  describeStore,
  enrollTestRunner,
  testReadyHarnessCatalog,
} from "@opensteer/database/test-support/store";
import { createIntegrationId } from "@opensteer/integration-core";
import {
  machineAccessPolicyDefault,
  type LiveMachineFacts,
  type RunnerMachineFacts,
  type RunnerModuleName,
} from "@opensteer/protocol";
import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  AdministrationService,
  type AdministrationDependencies,
} from "../administration/administration-service.js";
import {
  connectCallerMachine,
  startMachineAccessWireHost,
  type MachineAccessWireHost,
} from "../runtime/machine-access-protocol.test-support.js";
import {
  connection,
  fixtureRunScope,
  queuedRun,
  runClient,
  serveMcp,
} from "./connection-caller.test-support.js";
import type { RunToolScope } from "../agents/run-tool-tokens.js";
import { seedDeviceApproval } from "./device-approvals.test-support.js";
import { seedServerPlugin } from "../plugins/plugin-publish.test-support.js";
import { AdministrationToolHandlers } from "./handlers/administration.js";
import { CommandTools } from "./handlers/commands.js";
import { ProductToolHandlers } from "./handlers/product.js";

const gb = 1024 ** 3;
const laptopLive: LiveMachineFacts = {
  cpuCount: 10,
  loadAverage1m: 0.75,
  memoryAvailableBytes: 12 * gb,
  memoryTotalBytes: 24 * gb,
  power: { batteryPercent: 64, source: "battery" },
  runningTasks: 2,
};
const homeHeartbeat: RunnerMachineFacts = {
  cpuCount: 16,
  loadAverage1m: 1.2,
  memoryAvailableBytes: 41 * gb,
  memoryTotalBytes: 64 * gb,
  power: { source: "ac" },
};
const homeLive: LiveMachineFacts = { ...homeHeartbeat, runningTasks: 1 };
/** A connection and its Runs get the same answer for every concealed target. */
const connectionNotFound = {
  error: {
    code: "not_found",
    message: "That item doesn't exist or isn't shared with you.",
    next: null,
  },
};
/** A personal Run's answer for a computer it may not use. */
const computerUnavailable = {
  error: { code: "not_found", message: "That computer is not available", next: null },
};

async function seedComputer(
  store: OpensteerStore,
  input: {
    readonly ownerId: ReturnType<typeof createId<"user">>;
    readonly name: string;
    /** Enrolled as a personal computer, then held to these modules (no `agents`: runs no tasks). */
    readonly allowedModules?: readonly RunnerModuleName[];
    readonly agentsOn?: boolean;
    readonly removed?: boolean;
    readonly withEngine?: boolean;
  },
) {
  const runnerId = createId("runner");
  const environmentId = createId("environment");
  const allowedModules = input.allowedModules ?? personalComputerGrant;
  await store.database
    .updateTable("personalRemoteAccess")
    .set({ generation: 1, mode: "private", routeOrigin: "https://personal.placement.test" })
    .execute();
  await enrollTestRunner(store, {
    allowedModules: personalComputerGrant,
    createdBy: input.ownerId,
    environmentId,
    name: input.name,
    runnerId,
    runnerKind: "local",
    tokenSuffix: runnerId,
  });
  if (!allowedModules.includes("agents"))
    await store.database
      .updateTable("runners")
      .set({ allowedModules: sql`${JSON.stringify(allowedModules)}::jsonb` })
      .where("id", "=", runnerId)
      .execute();
  const deviceId = await store.requireSelfDeviceId(runnerId);
  // A new device starts with "Let agents use" off; adding it is where the person turns it on.
  await store.database
    .updateTable("devices")
    .set({
      accessPolicy: sql`${JSON.stringify({
        ...machineAccessPolicyDefault,
        ...(input.agentsOn === false ? { agents: false } : {}),
      })}::jsonb`,
    })
    .where("id", "=", deviceId)
    .execute();
  if (input.removed) {
    await store.database
      .updateTable("devices")
      .set({ removedAt: new Date() })
      .where("id", "=", deviceId)
      .execute();
  }
  let harnessInstanceId: HarnessInstanceId | undefined;
  if (input.withEngine && allowedModules.includes("agents")) {
    // The same engine and sign-in as the fixture's own task, so a child placed here without a
    // named account finds this computer's account of it.
    const created = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      enabled: true,
      environmentId,
      name: `${input.name} engine`,
      stateKind: "isolated",
    });
    harnessInstanceId = created.id;
    await store.recordHarnessCatalogs({
      catalogs: [testReadyHarnessCatalog(harnessInstanceId)],
      environmentId,
      expectedRevisions: new Map([[harnessInstanceId, created.runtimeRevision]]),
    });
  }
  return { deviceId, environmentId, harnessInstanceId, runnerId };
}

describeStore("computerId placement and live facts", (it) => {
  it("requires shell authority for server placement, including the Home exception", async ({
    storeFixture,
  }) => {
    const home = await storeFixture.startRunFixture("server-placement");
    const { store, database } = storeFixture;
    const laptop = await seedComputer(store, { name: "Server laptop", ownerId: home.userId });
    const homeDevice = await store.requireSelfDeviceId(home.runnerId);
    const admit = (runnerId: RunnerId, grant: AgentGrant, mode: ThreadAccessMode = "full-access") =>
      admitServerPlacement(
        database,
        {
          actor: "agent",
          ownerUserId: home.userId,
          mode,
          agentConnection: {
            agentConnectionId: "server-placement",
            grant,
            grantRevision: 1,
            consentVersion: 1,
            accessMode: mode,
          },
        },
        runnerId,
      );
    const devices: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [homeDevice, laptop.deviceId].map((deviceId) => ({ kind: "device", deviceId })),
    };
    expect(await admit(laptop.runnerId, devices)).toEqual({ answer: "now" });
    expect(await admit(laptop.runnerId, devices, "approval-required")).toEqual({
      answer: "ask",
      reason: "mode",
    });
    expect(await admit(home.runnerId, devices)).toEqual({ answer: "not_found" });
    expect(await admit(home.runnerId, { scope: "everything" })).toEqual({ answer: "now" });
    expect(await admit(laptop.runnerId, { scope: "selected", tasks: true, resources: [] })).toEqual(
      {
        answer: "not_found",
      },
    );
  });

  it("refuses server placement when Let agents use, Run tasks, or Screen & apps is off on the target device", async ({
    storeFixture,
  }) => {
    const home = await storeFixture.startRunFixture("server-placement-switches");
    const { store, database } = storeFixture;
    const laptop = await seedComputer(store, { name: "Switch laptop", ownerId: home.userId });
    const execution = {
      actor: "agent" as const,
      ownerUserId: home.userId,
      mode: "full-access" as const,
      agentConnection: {
        agentConnectionId: "server-placement-switches",
        grant: { scope: "everything" as const },
        grantRevision: 1,
        consentVersion: 2,
        accessMode: "full-access" as const,
      },
    };
    const setPolicy = (overrides: Record<string, unknown>) =>
      database
        .updateTable("devices")
        .set({
          accessPolicy: sql`${JSON.stringify({ ...machineAccessPolicyDefault, ...overrides })}::jsonb`,
        })
        .where("id", "=", laptop.deviceId)
        .execute();

    expect(await admitServerPlacement(database, execution, laptop.runnerId)).toEqual({
      answer: "now",
    });
    for (const [label, overrides] of [
      ["Let agents use", { use: false }],
      ["Run tasks", { agents: false }],
      ["Screen & apps", { apps: false }],
    ] as const) {
      await setPolicy(overrides);
      expect(
        await admitServerPlacement(database, execution, laptop.runnerId),
        `${label} off refuses server placement`,
      ).toEqual({ answer: "not_found" });
      // Stopping an existing server stays reachable even while placement switches are off.
      expect(
        await admitServerPlacement(database, execution, laptop.runnerId, { purpose: "stop" }),
        `${label} off still allows stop`,
      ).toEqual({ answer: "now" });
    }
  });

  it("requires current plugin reach and source Files authority before proposing publication or placement", async ({
    storeFixture,
  }) => {
    const home = await storeFixture.startRunFixture("plugin-source-authority");
    const { store, database } = storeFixture;
    const remote = await seedComputer(store, { name: "Build computer", ownerId: home.userId });
    await database
      .updateTable("devices")
      .set({
        accessPolicy: sql`${JSON.stringify({ ...machineAccessPolicyDefault, reach: "owner" })}::jsonb`,
      })
      .where("id", "=", remote.deviceId)
      .execute();
    const reserved = {
      appId: await seedServerPlugin(database, {
        ownerId: home.userId,
        runnerId: home.runnerId,
        name: "Source app",
        descriptor: { kind: "start", spec: { folder: home.agentHome, command: "serve" } },
      }),
    };
    const ownDevice: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "device", deviceId: remote.deviceId }],
    };
    const devicesAndPlugin: AgentGrant = {
      ...ownDevice,
      resources: [
        ...ownDevice.resources,
        {
          kind: "plugin",
          target: { kind: "installed", pluginId: reserved.appId },
          access: "read-write",
        },
      ],
    };
    const connect = async (grant: AgentGrant) => {
      const created = await new AgentConnectionStore(database).create({
        accessMode: "full-access",
        clientName: "Publisher",
        expiresAt: new Date(Date.now() + 60_000),
        grant,
        label: "Publisher",
        resource: "https://host.test/mcp",
        userId: home.userId,
      });
      await new AgentConnectionStore(database).connect(created.id, { accessHash: randomUUID() });
      return { kind: "connection" as const, agentConnectionId: created.id };
    };
    const deviceOnly = await connect(ownDevice);
    const installed = await connect(devicesAndPlugin);
    const everything = await connect({ scope: "everything" });
    const publish = {
      type: "plugins.publish" as const,
      idempotencyKey: "publish",
      pluginId: reserved.appId,
      name: "Replacement",
      parts: {
        server: {
          kind: "start" as const,
          sourceOnTarget: true as const,
          source: "/tmp/project",
          start: "serve",
          targetDeviceId: remote.deviceId,
          page: true,
        },
      },
    };
    const decision = (
      subject: Parameters<typeof admitCommand>[1]["subject"],
      command: Parameters<typeof admitCommand>[1]["command"],
    ) => admitCommand(database, { ownerUserId: home.userId, subject, command });
    const missing = AppIdSchema.parse(`app_${randomUUID()}`);
    expect((await decision(deviceOnly, publish)).answer).toBe("not_found");
    expect((await decision(deviceOnly, { ...publish, pluginId: missing })).answer).toBe(
      "not_found",
    );
    expect((await decision(installed, publish)).answer).toBe("ask");
    const byName = (name: string) => ({
      type: "plugins.publish" as const,
      idempotencyKey: name,
      name,
      parts: {
        server: {
          kind: "attach" as const,
          url: "http://127.0.0.1:4100/mcp",
          targetDeviceId: remote.deviceId,
        },
      },
    });
    // A publish that names no plugin makes a new one, whatever it is called: the name of a
    // plugin this caller cannot see reads exactly as a name nobody has used.
    expect((await decision(deviceOnly, byName("Source app"))).answer).toBe("now");
    expect((await decision(deviceOnly, byName("new-package"))).answer).toBe("now");
    // Nothing holds a server's name unique: publishing under the hidden plugin's name commits a
    // second plugin with its own ID, so the hidden one cannot be told apart from none.
    const namesake = await seedServerPlugin(database, {
      ownerId: home.userId,
      runnerId: remote.runnerId,
      name: "Source app",
      descriptor: {
        kind: "attach",
        launch: { type: "streamable-http", url: "http://127.0.0.1:4100/mcp", headers: {} },
      },
    });
    expect(namesake).not.toBe(reserved.appId);
    expect(
      (
        await database
          .selectFrom("plugins")
          .select("id")
          .where("ownerId", "=", home.userId)
          .where("name", "=", "Source app")
          .where("activeVersion", "is not", null)
          .execute()
      )
        .map(({ id }) => id)
        .sort(),
    ).toEqual([namesake, reserved.appId].sort());
    const pages = { ...publish, parts: { pages: { path: "index.html", bundle: false } } };
    expect((await decision(everything, { ...pages, pluginId: missing })).answer).toBe("not_found");
    expect((await decision(everything, pages)).answer).toBe("ask");
    const install = {
      type: "plugins.server.install" as const,
      idempotencyKey: "place",
      pluginId: reserved.appId,
      deviceId: remote.deviceId,
    };
    expect((await decision(installed, install)).answer).toBe("not_found");
    const homeDevice = await store.requireSelfDeviceId(home.runnerId);
    await database
      .updateTable("devices")
      .set({
        accessPolicy: sql`${JSON.stringify({ ...machineAccessPolicyDefault, reach: "nobody" })}::jsonb`,
      })
      .where("id", "=", homeDevice)
      .execute();
    expect((await decision(everything, install)).answer).toBe("not_found");
    expect((await decision(everything, pages)).answer).toBe("not_found");
    expect(
      (await decision({ kind: "binding", bindingId: `run:${home.runId}` }, pages)).answer,
    ).toBe("not_found");
    expect(
      commandHolds("plugins.server.stop", {
        scope: "selected",
        grant: ownDevice,
        mode: "full-access",
      }),
    ).toBe(true);
  });

  it("delegates and creates tasks on a named computerId, defaults to caller's computer, and refuses foreign accounts", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("computer-placement");
    const { store } = storeFixture;
    const laptop = await seedComputer(store, {
      name: "Laptop",
      ownerId: f.userId,
      withEngine: true,
    });
    const studio = await seedComputer(store, {
      name: "Studio",
      ownerId: f.userId,
      withEngine: true,
    });
    const url = await serveMcp(storeFixture, { runScope: fixtureRunScope(f) });
    const caller = await runClient(url);
    try {
      // Delegating without computerId places the child on the caller's own computer.
      const defaultChild = await caller.callTool({
        name: "opensteer_task_delegate",
        arguments: { message: "Work here", title: "Local child" },
      });
      expect(defaultChild.isError, JSON.stringify(defaultChild.content)).not.toBe(true);
      const defaultChildId = ThreadIdSchema.parse(
        (defaultChild.structuredContent as { taskId: string }).taskId,
      );
      const defaultRow = await store.database
        .selectFrom("threads")
        .select(["environmentId", "harnessInstanceId"])
        .where("id", "=", defaultChildId)
        .executeTakeFirstOrThrow();
      expect(defaultRow.environmentId).toBe(f.environmentId);

      // Delegating with computerId places the child on that computer and picks its matching engine account.
      const awayChild = await caller.callTool({
        name: "opensteer_task_delegate",
        arguments: {
          computerId: laptop.deviceId,
          message: "Work on laptop",
          title: "Laptop child",
        },
      });
      expect(awayChild.isError, JSON.stringify(awayChild.content)).not.toBe(true);
      const awayChildId = ThreadIdSchema.parse(
        (awayChild.structuredContent as { taskId: string }).taskId,
      );
      const awayRow = await store.database
        .selectFrom("threads")
        .select(["environmentId", "harnessInstanceId"])
        .where("id", "=", awayChildId)
        .executeTakeFirstOrThrow();
      expect(awayRow.environmentId).toBe(laptop.environmentId);
      expect(awayRow.harnessInstanceId).toBe(laptop.harnessInstanceId);

      // Standalone create from a Run with computerId also places the task on that computer.
      const standalone = await caller.callTool({
        name: "opensteer_task_create",
        arguments: {
          computerId: studio.deviceId,
          message: "Standalone on studio",
          title: "Studio standalone",
        },
      });
      expect(standalone.isError, JSON.stringify(standalone.content)).not.toBe(true);
      const standaloneId = ThreadIdSchema.parse(
        (standalone.structuredContent as { taskId: string }).taskId,
      );
      const standaloneRow = await store.database
        .selectFrom("threads")
        .select(["environmentId", "harnessInstanceId"])
        .where("id", "=", standaloneId)
        .executeTakeFirstOrThrow();
      expect(standaloneRow.environmentId).toBe(studio.environmentId);
      expect(standaloneRow.harnessInstanceId).toBe(studio.harnessInstanceId);

      // computerId paired with an aiAccountId from a different computer is refused.
      const mismatched = await caller.callTool({
        name: "opensteer_task_delegate",
        arguments: {
          aiAccountId: studio.harnessInstanceId,
          computerId: laptop.deviceId,
          message: "Wrong account for laptop",
        },
      });
      expect(mismatched.isError).toBe(true);
      expect(mismatched.structuredContent).toMatchObject({
        error: {
          message: expect.stringContaining(
            `${studio.harnessInstanceId} is not an enabled AI account on Laptop`,
          ),
        },
      });
    } finally {
      await caller.close();
    }
  });

  it("refuses unknown, unheld, removed, switched-off and non-task computers identically for connections", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("connection-computer-id");
    const { store } = storeFixture;
    const heldLaptop = await seedComputer(store, {
      name: "Held Laptop",
      ownerId: f.userId,
      withEngine: true,
    });
    const unheldLaptop = await seedComputer(store, {
      name: "Unheld Laptop",
      ownerId: f.userId,
      withEngine: true,
    });
    const switchedOff = await seedComputer(store, {
      agentsOn: false,
      name: "Switched Off",
      ownerId: f.userId,
      withEngine: true,
    });
    const removed = await seedComputer(store, {
      name: "Removed Mac",
      ownerId: f.userId,
      removed: true,
      withEngine: true,
    });
    const nonTask = await seedComputer(store, {
      allowedModules: ["browser", "integrations", "messaging", "shell"],
      name: "No Agents Mac",
      ownerId: f.userId,
    });
    const url = await serveMcp(storeFixture);
    const selected = await connection(store, url, {
      accessMode: "full-access",
      grant: {
        scope: "selected",
        tasks: true,
        resources: [{ kind: "device", deviceId: heldLaptop.deviceId }],
      },
      userId: f.userId,
    });
    // Omitted computerId defaults to the Home computer.
    const onHome = await selected.client.callTool({
      name: "opensteer_task_create",
      arguments: { message: "Home task" },
    });
    expect(onHome.isError, JSON.stringify(onHome.content)).not.toBe(true);
    const homeTaskId = ThreadIdSchema.parse(
      (onHome.structuredContent as { taskId: string }).taskId,
    );
    const sent = await selected.client.callTool({
      name: "opensteer_task_send",
      arguments: { taskId: homeTaskId, message: "Check the time", delivery: "queue" },
    });
    expect(sent.isError, JSON.stringify(sent.content)).not.toBe(true);
    const history = await commandActivity(
      store.database,
      { name: async () => null },
      {
        userId: f.userId,
        connectionId: selected.id,
      },
    );
    const task = { id: homeTaskId, title: "Home task" };
    expect(history.entries).toMatchObject([
      { type: "thread.sendMessage", task },
      { type: "thread.start", task },
    ]);
    const message = await store.database
      .selectFrom("threadInputs")
      .select(["messageId"])
      .where("threadId", "=", homeTaskId)
      .where("state", "=", "pending")
      .orderBy("createdAt", "desc")
      .executeTakeFirstOrThrow();
    const queued = {
      threadId: homeTaskId,
      requestedBy: f.userId,
      messageId: message.messageId,
      beforeMessageId: null,
    };
    await store.moveThreadInput({ ...queued, idempotencyKey: "person-moved" });
    await store.moveThreadInput({
      ...queued,
      idempotencyKey: "agent-moved",
      authority: {
        kind: "connection",
        connectionId: selected.id,
        userId: f.userId,
        accessMode: "full-access",
      },
    });
    await store.cancelThreadInput({
      threadId: homeTaskId,
      requestedBy: f.userId,
      messageId: message.messageId,
      idempotencyKey: "person-cancelled",
    });
    const after = await commandActivity(
      store.database,
      { name: async () => null },
      { userId: f.userId, connectionId: selected.id },
    );
    expect(after.entries).toMatchObject([
      { type: "thread.input.move", task },
      { type: "thread.start", task },
    ]);
    const receipts = await store.database
      .selectFrom("commands")
      .select("authoritySource")
      .where("idempotencyKey", "in", ["person-moved", "person-cancelled"])
      .execute();
    expect(receipts.map((row) => row.authoritySource.kind)).toEqual([
      "user-session",
      "user-session",
    ]);
    // An older receipt that copied the input's original sender is not evidence of a move.
    await store.database
      .updateTable("commands")
      .set({
        authoritySource: sql`jsonb_build_object('kind','connection','connectionId',${selected.id}::text)`,
      })
      .where("idempotencyKey", "=", "person-moved")
      .execute();
    expect(
      (
        await commandActivity(
          store.database,
          { name: async () => null },
          { userId: f.userId, connectionId: selected.id },
        )
      ).entries,
    ).toEqual(after.entries);
    expect(
      (
        await store.database
          .selectFrom("threads")
          .select("environmentId")
          .where("id", "=", homeTaskId)
          .executeTakeFirstOrThrow()
      ).environmentId,
    ).toBe(f.environmentId);

    // Held computerId succeeds and places the task there.
    const onHeld = await selected.client.callTool({
      name: "opensteer_task_create",
      arguments: { computerId: heldLaptop.deviceId, message: "Held laptop task" },
    });
    expect(onHeld.isError, JSON.stringify(onHeld.content)).not.toBe(true);
    const heldTaskId = ThreadIdSchema.parse(
      (onHeld.structuredContent as { taskId: string }).taskId,
    );
    expect(
      (
        await store.database
          .selectFrom("threads")
          .select("environmentId")
          .where("id", "=", heldTaskId)
          .executeTakeFirstOrThrow()
      ).environmentId,
    ).toBe(heldLaptop.environmentId);

    // Rule 5: unknown, unheld, removed, switched-off and non-task all read identically.
    const unknownId = DeviceIdSchema.parse(createId("device"));
    const unknownResult = await selected.client.callTool({
      name: "opensteer_task_create",
      arguments: { computerId: unknownId, message: "Try unknown" },
    });
    expect(unknownResult.isError).toBe(true);
    // A connection reads every not-found of a task tool in the same words a missing task gets.
    expect(unknownResult.structuredContent).toEqual(connectionNotFound);
    for (const [label, targetId] of [
      ["unheld", unheldLaptop.deviceId],
      ["removed", removed.deviceId],
      ["switched-off", switchedOff.deviceId],
      ["non-task", nonTask.deviceId],
    ] as const) {
      const result = await selected.client.callTool({
        name: "opensteer_task_create",
        arguments: { computerId: targetId, message: `Try ${label}` },
      });
      expect(JSON.stringify(result), label).toBe(JSON.stringify(unknownResult));
    }
  });

  it("admits the computer before reading anything about it, for a Run and a connection alike", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("computer-admission-order");
    const { store } = storeFixture;
    const laptop = await seedComputer(store, {
      name: "Laptop",
      ownerId: f.userId,
      withEngine: true,
    });
    const other = await seedComputer(store, { name: "Other", ownerId: f.userId, withEngine: true });
    let connected = true;
    const runScopes: Record<string, RunToolScope> = {};
    const url = await serveMcp(storeFixture, { connected: () => connected, runScopes });
    const agent = await connection(store, url, {
      accessMode: "full-access",
      grant: {
        scope: "selected",
        tasks: true,
        resources: [{ kind: "device", deviceId: laptop.deviceId }],
      },
      userId: f.userId,
    });
    const taskId = (result: Awaited<ReturnType<typeof agent.client.callTool>>) => {
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      return ThreadIdSchema.parse((result.structuredContent as { taskId: string }).taskId);
    };
    // The connection's task on the laptop it holds, and a Run of it there.
    const onLaptop = taskId(
      await agent.client.callTool({
        name: "opensteer_task_create",
        arguments: { computerId: laptop.deviceId, message: "Work on the laptop" },
      }),
    );
    const run = await startPersonalQueuedRunFixture(
      store,
      (await queuedRun(storeFixture, onLaptop)).id,
    );
    runScopes["laptop-run"] = {
      ...fixtureRunScope({ ...f, ...run, threadId: onLaptop }),
      environmentId: laptop.environmentId,
      runnerId: laptop.runnerId,
    };
    const caller = await runClient(url, "laptop-run");
    // The person narrows the grant: the laptop is no longer held. The Run admitted before the
    // narrowing loses its authority immediately (below the narrowed revision floor), so MCP
    // refuses it at authentication; a live Run admitted on Home after the narrowing still runs
    // for the same connection, while the laptop is offline and unheld and the other computer's
    // account cannot run there — neither is said before the answer that the computer is not
    // available.
    await new AgentConnectionStore(store.database).update(f.userId, {
      connectionId: agent.id,
      expectedRevision: 1,
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    const onHome = taskId(
      await agent.client.callTool({
        name: "opensteer_task_create",
        arguments: { message: "Work on Home after narrowing" },
      }),
    );
    const homeRun = await startPersonalQueuedRunFixture(
      store,
      (await queuedRun(storeFixture, onHome)).id,
    );
    runScopes["home-run"] = fixtureRunScope({ ...f, ...homeRun, threadId: onHome });
    const homeCaller = await runClient(url, "home-run");
    connected = false;
    await expect(
      caller.callTool({
        name: "opensteer_task_delegate",
        arguments: { message: "Again on this computer" },
      }),
    ).rejects.toThrow("Agent tools authorization is invalid or expired");
    // Its task there is still its own to read: what is refused below is work on that computer.
    const read = await agent.client.callTool({
      name: "opensteer_task_read",
      arguments: { taskId: onLaptop },
    });
    expect(read.isError, JSON.stringify(read.content)).not.toBe(true);
    const unknown = DeviceIdSchema.parse(createId("device"));
    const refusals = {
      // A Run delegating to its lineage's existing task on the unheld computer (no computerId).
      "run existing task": await homeCaller.callTool({
        name: "opensteer_task_delegate",
        arguments: { message: "Again on that laptop task", taskId: onLaptop },
      }),
      // A Run naming the unheld computer and an account, before the account is checked.
      "run account": await homeCaller.callTool({
        name: "opensteer_task_delegate",
        arguments: {
          aiAccountId: other.harnessInstanceId,
          computerId: laptop.deviceId,
          message: "With another account",
        },
      }),
      // A Run naming the computer.
      "run named": await homeCaller.callTool({
        name: "opensteer_task_delegate",
        arguments: { computerId: laptop.deviceId, message: "Named laptop" },
      }),
      // A Run's standalone task naming the computer.
      "run standalone": await homeCaller.callTool({
        name: "opensteer_task_create",
        arguments: { computerId: laptop.deviceId, message: "Standalone here" },
      }),
      // The connection, sending more work to its task there (the door's own computer term).
      "connection send": await agent.client.callTool({
        name: "opensteer_task_send",
        arguments: { delivery: "queue", message: "More for the task", taskId: onLaptop },
      }),
      // The connection, naming the computer.
      "connection named": await agent.client.callTool({
        name: "opensteer_task_create",
        arguments: { computerId: laptop.deviceId, message: "Named laptop" },
      }),
    };
    // Each reads exactly as a computer that does not exist reads to that caller.
    const runUnknown = await homeCaller.callTool({
      name: "opensteer_task_delegate",
      arguments: { computerId: unknown, message: "Nowhere" },
    });
    const connectionUnknown = await agent.client.callTool({
      name: "opensteer_task_create",
      arguments: { computerId: unknown, message: "Nowhere" },
    });
    expect(runUnknown.structuredContent).toEqual(connectionNotFound);
    expect(connectionUnknown.structuredContent).toEqual(connectionNotFound);
    for (const [label, result] of Object.entries(refusals)) {
      expect(result.isError, label).toBe(true);
      expect(result.structuredContent, label).toEqual(connectionNotFound);
    }
    // The Home computer still needs only Tasks.
    connected = true;
    taskId(
      await agent.client.callTool({
        name: "opensteer_task_create",
        arguments: { message: "On the Home computer" },
      }),
    );
  });

  it("projects live facts in computer_list and scopes opensteer_state devices live facts by grant", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("live-facts-projection");
    const { store } = storeFixture;
    const homeDeviceId = await store.requireSelfDeviceId(f.runnerId);
    // The fixture's Home computer was seeded without the enrollment a listing reads.
    const now = new Date();
    await store.database
      .insertInto("runnerEnrollments")
      .values({
        id: `ren_${randomUUID()}`,
        name: "Home",
        runnerId: f.runnerId,
        tokenHash: "sha256:placement-home",
        allowedModules: sql`'["agents"]'::jsonb`,
        createdBy: null,
        ownerKind: "deployment",
        ownerUserId: null,
        idempotencyKey: "placement-home",
        requestFingerprint: "sha256:placement-home",
        runnerKind: "main",
        expiresAt: now,
        consumedAt: now,
        createdAt: now,
      })
      .execute();
    const laptop = await seedComputer(store, { name: "Laptop", ownerId: f.userId });
    const appOnlyMac = await seedComputer(store, { name: "App Only Mac", ownerId: f.userId });
    // Its Apps switch on, so the approval on it is one the grant can hold.
    await store.database
      .updateTable("devices")
      .set({
        accessPolicy: sql`${JSON.stringify({ ...machineAccessPolicyDefault, apps: true })}::jsonb`,
      })
      .where("id", "=", appOnlyMac.deviceId)
      .execute();
    const approvalId = createIntegrationId("connection");
    await seedDeviceApproval(store.database, {
      app: { bundleId: "com.apple.Notes", displayName: "Notes" },
      deviceId: appOnlyMac.deviceId,
      id: approvalId,
      name: "Notes",
      ownerUserId: f.userId,
    });
    const liveByRunner = new Map<RunnerId, LiveMachineFacts>([
      [f.runnerId, homeLive],
      [laptop.runnerId, laptopLive],
      [appOnlyMac.runnerId, laptopLive],
    ]);
    const admin = new AdministrationToolHandlers(
      new AdministrationService(
        {
          computerApps: { attached: () => false, deviceStatus: () => null, status: () => [] },
          integrations: { devices: { deviceConnections: async () => [] } },
          runners: {
            agentsStoppedSince: () => null,
            asleepSince: () => null,
            identityForRunner: () => undefined,
            isRunnerConnected: () => true,
            liveMachineFacts: (runnerId: RunnerId) => liveByRunner.get(runnerId),
            moduleReadiness: () => "ready",
          },
          store,
        } as unknown as AdministrationDependencies,
        vi.fn(),
      ),
    );
    const listed = await admin.computer_list({
      caller: {
        accessMode: "full-access",
        claims: {} as never,
        key: `run:${f.runId}`,
        kind: "run",
        thread: { id: f.threadId } as never,
        userId: f.userId,
      },
      input: {},
      operationKey: "list-live",
    });
    expect(listed.computers.find((row) => row.computerId === homeDeviceId)?.live).toEqual(homeLive);
    expect(listed.computers.find((row) => row.computerId === laptop.deviceId)?.live).toEqual(
      laptopLive,
    );

    // opensteer_state area `devices` delegates to machines.list:
    const machinesListPayload = {
      machines: [
        {
          access: { policy: { apps: true } },
          apps: [],
          id: homeDeviceId,
          kind: "home",
          live: homeLive,
          name: "Home",
          status: "online",
        },
        {
          access: { policy: { apps: true } },
          apps: [],
          id: laptop.deviceId,
          kind: "computer",
          live: laptopLive,
          name: "Laptop",
          status: "online",
        },
        {
          access: { policy: { apps: true } },
          apps: [{ definitionId: "macos-app" }],
          id: appOnlyMac.deviceId,
          kind: "computer",
          live: laptopLive,
          name: "App Only Mac",
          status: "online",
        },
      ],
    };
    const commandTools = new CommandTools({
      administration: admin,
      database: store.database,
      reads: () => ({
        machines: async () => machinesListPayload,
      }),
      registry: {} as never,
      requests: () => undefined,
      secretDigestKey: Buffer.alloc(0),
    });
    const connections = new AgentConnectionStore(store.database);
    const makeConnectionCaller = async (grant: AgentGrant) => {
      const created = await connections.create({
        accessMode: "full-access",
        clientName: "State test",
        expiresAt: new Date(Date.now() + 60_000),
        grant,
        label: "State test",
        resource: "https://host.test/mcp",
        userId: f.userId,
      });
      await connections.connect(created.id, { accessHash: `hash-${created.id}` });
      return {
        accessMode: "full-access" as const,
        connectionId: created.id,
        grant,
        grantRevision: 1,
        key: `connection:${created.id}`,
        kind: "connection" as const,
        userId: f.userId,
      };
    };

    const everythingState = await commandTools.opensteer_state({
      caller: await makeConnectionCaller({ scope: "everything" }),
      input: { area: "devices" },
      operationKey: "state-everything",
    });
    const everythingMachines = (
      everythingState.view as { machines: Array<{ id: string; live?: unknown }> }
    ).machines;
    expect(everythingMachines.find((m) => m.id === homeDeviceId)?.live).toEqual(homeLive);
    expect(everythingMachines.find((m) => m.id === laptop.deviceId)?.live).toEqual(laptopLive);

    const selectedState = await commandTools.opensteer_state({
      caller: await makeConnectionCaller({
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "device", deviceId: laptop.deviceId },
          {
            ...macAppTarget(appOnlyMac.deviceId, "com.apple.notes"),
            access: "read-write",
          },
        ],
      }),
      input: { area: "devices" },
      operationKey: "state-selected",
    });
    const selectedMachines = (
      selectedState.view as { machines: Array<{ id: string; live?: unknown }> }
    ).machines;
    expect(selectedMachines.map((m) => m.id).sort()).toEqual(
      [appOnlyMac.deviceId, laptop.deviceId].sort(),
    );
    // Held whole device gets live facts; app-only device does not; unheld Home is absent.
    expect(selectedMachines.find((m) => m.id === laptop.deviceId)?.live).toEqual(laptopLive);
    expect(selectedMachines.find((m) => m.id === appOnlyMac.deviceId)?.live).toBeUndefined();
    expect(selectedMachines.some((m) => m.id === homeDeviceId)).toBe(false);

    // The person turns "Let agents use" off on the Laptop the grant holds whole: it is still
    // listed, named and said to be off, with none of what it reports now.
    const laptopGrant = await makeConnectionCaller({
      scope: "selected",
      tasks: true,
      resources: [{ kind: "device", deviceId: laptop.deviceId }],
    });
    const laptopRow = async () =>
      (
        await admin.computer_list({ caller: laptopGrant, input: {}, operationKey: "list-laptop" })
      ).computers.find((row) => row.computerId === laptop.deviceId);
    const laptopSwitch = (use: boolean) =>
      store.database
        .updateTable("devices")
        .set({
          accessPolicy: sql`${JSON.stringify({ ...machineAccessPolicyDefault, use })}::jsonb`,
        })
        .where("id", "=", laptop.deviceId)
        .execute();
    await laptopSwitch(true);
    expect(await laptopRow()).toMatchObject({
      live: laptopLive,
      visibility: "limited",
      agentsMayUse: true,
    });
    await laptopSwitch(false);
    const off = await laptopRow();
    expect(off).toMatchObject({
      name: "Laptop",
      canRunTasks: false,
      visibility: "limited",
      agentsMayUse: false,
    });
    expect(off).not.toHaveProperty("live");
    expect(off).not.toHaveProperty("access");
    machinesListPayload.machines[1]!.access = { policy: { apps: true, use: false } as never };
    const offState = await commandTools.opensteer_state({
      caller: laptopGrant,
      input: { area: "devices" },
      operationKey: "state-laptop-off",
    });
    expect((offState.view as { machines: unknown[] }).machines).toEqual([
      {
        id: laptop.deviceId,
        name: "Laptop",
        kind: "computer",
        status: "online",
        access: { policy: { use: false, apps: true } },
      },
    ]);
  });

  it("gives the same empty discovery with no computer and with another agent's computer", async ({
    storeFixture,
  }) => {
    const home = await storeFixture.startRunFixture("discovery-placement");
    const { store } = storeFixture;
    const connected = new Set<RunnerId>();
    const administration = new AdministrationToolHandlers(
      new AdministrationService(
        {
          store,
          runners: {
            isRunnerConnected: (id: RunnerId) => connected.has(id),
            wakesForWork: () => false,
          },
        } as unknown as AdministrationDependencies,
        vi.fn(),
      ),
    );
    const url = await serveMcp(storeFixture, { administration });
    const agent = await connection(store, url, {
      userId: home.userId,
      accessMode: "full-access",
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    const discover = async (client: typeof agent.client) =>
      (await client.callTool({ name: "discover", arguments: {} })).structuredContent;
    const empty = await discover(agent.client);
    expect(empty).toEqual({
      items: [],
      nextCursor: null,
      next: "No browser, app or plugin is listed here. No computer can run tasks right now.",
    });

    const laptop = await seedComputer(store, {
      name: "Laptop",
      ownerId: home.userId,
      withEngine: true,
    });
    connected.add(laptop.runnerId);
    const other = await connection(store, url, {
      userId: home.userId,
      accessMode: "full-access",
      grant: { scope: "selected", tasks: true, resources: [], files: [laptop.deviceId] },
    });
    expect(await discover(other.client)).toHaveProperty(
      "next",
      "No browser, app or plugin is listed here. You can start tasks with opensteer_task_create.",
    );
    expect(await discover(agent.client)).toEqual(empty);
    connected.add(home.runnerId);
    expect(await discover(agent.client)).toHaveProperty(
      "next",
      "No browser, app or plugin is listed here. You can start tasks with opensteer_task_create.",
    );
  });

  it("says canRunTasks exactly where naming the computer is admitted, and refuses a temporary computer while it is gone", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("can-run-tasks");
    const { store } = storeFixture;
    const homeDeviceId = await store.requireSelfDeviceId(f.runnerId);
    const now = new Date();
    // The fixture's Home computer was seeded without the enrollment a listing reads.
    await store.database
      .insertInto("runnerEnrollments")
      .values({
        id: `ren_${randomUUID()}`,
        name: "Home",
        runnerId: f.runnerId,
        tokenHash: "sha256:can-run-home",
        allowedModules: sql`'["agents"]'::jsonb`,
        createdBy: null,
        ownerKind: "deployment",
        ownerUserId: null,
        idempotencyKey: "can-run-home",
        requestFingerprint: "sha256:can-run-home",
        runnerKind: "main",
        expiresAt: now,
        consumedAt: now,
        createdAt: now,
      })
      .execute();
    const laptop = await seedComputer(store, {
      name: "Laptop",
      ownerId: f.userId,
      withEngine: true,
    });
    const switchedOff = await seedComputer(store, {
      agentsOn: false,
      name: "Switched Off",
      ownerId: f.userId,
      withEngine: true,
    });
    // A temporary computer in its grace, and a permanent one, both disconnected.
    const temporary = await seedComputer(store, {
      name: "Temporary",
      ownerId: f.userId,
      withEngine: true,
    });
    await store.database
      .updateTable("runners")
      .set({ ephemeral: true })
      .where("id", "=", temporary.runnerId)
      .execute();
    const offline = await seedComputer(store, {
      name: "Offline",
      ownerId: f.userId,
      withEngine: true,
    });
    // Both sleep: the Home can wake the Cloud Computer, and only its person the Mac.
    const cloud = await seedComputer(store, { name: "Cloud", ownerId: f.userId, withEngine: true });
    const mac = await seedComputer(store, { name: "Mac", ownerId: f.userId, withEngine: true });
    const asleep = new Set<string>([cloud.runnerId, mac.runnerId]);
    const gone = new Set<string>([temporary.runnerId, offline.runnerId, ...asleep]);
    const goneEnvironments = new Set<string>([temporary.environmentId, offline.environmentId]);
    const admin = new AdministrationToolHandlers(
      new AdministrationService(
        {
          computerApps: { attached: () => false, deviceStatus: () => null, status: () => [] },
          integrations: { devices: { deviceConnections: async () => [] } },
          runners: {
            agentsStoppedSince: () => null,
            asleepSince: (runnerId: RunnerId) => (asleep.has(runnerId) ? now : null),
            identityForRunner: () => undefined,
            isRunnerConnected: (runnerId: RunnerId) => !gone.has(runnerId),
            wakesForWork: (runnerId: RunnerId) => runnerId === cloud.runnerId,
            liveMachineFacts: () => undefined,
            moduleReadiness: () => "ready",
          },
          store,
        } as unknown as AdministrationDependencies,
        vi.fn(),
      ),
      async () => ({
        runnerId: cloud.runnerId,
        environmentId: cloud.environmentId,
        workspaceReturn: {
          reason: "waking",
          expectedAt: "2026-12-26T12:00:15.000Z",
          expiresAt: "2026-12-26T12:04:00.000Z",
        },
      }),
    );
    const runCaller = (agentConnection?: {
      grant: AgentGrant;
      bridgeSenders: "anyone" | null;
    }) => ({
      accessMode: "full-access" as const,
      claims: {} as never,
      key: `run:${f.runId}`,
      kind: "run" as const,
      thread: { id: f.threadId } as never,
      userId: f.userId,
      ...(agentConnection
        ? {
            agentConnection: {
              accessMode: "full-access" as const,
              agentConnectionId: "acn_listing",
              consentVersion: 2,
              grantRevision: 1,
              ...agentConnection,
            },
          }
        : {}),
    });
    const canRunTasks = async (caller: ReturnType<typeof runCaller>) =>
      Object.fromEntries(
        (
          await admin.computer_list({ caller, input: {}, operationKey: "can-run-tasks" })
        ).computers.map((row) => [row.computerId, row.canRunTasks]),
      );

    // The person's own Run: only computers whose Run tasks switch is on and that are connected,
    // or that their Home can wake, report canRunTasks: true. Offline computers (permanent or
    // temporary) and a sleeping Mac remain listed with canRunTasks: false.
    expect(await canRunTasks(runCaller())).toEqual({
      [homeDeviceId]: true,
      [laptop.deviceId]: true,
      [switchedOff.deviceId]: false,
      [temporary.deviceId]: false,
      [offline.deviceId]: false,
      [cloud.deviceId]: true,
      [mac.deviceId]: false,
    });
    const listed = await admin.computer_list({
      caller: runCaller(),
      input: {},
      operationKey: "asleep",
    });
    for (const { deviceId } of [cloud, mac])
      expect(listed.computers.find(({ computerId }) => computerId === deviceId)).toMatchObject({
        online: false,
        asleep: true,
        asleepSince: now.toISOString(),
      });
    expect(listed.computers.filter((row) => "workspaceReturn" in row)).toMatchObject([
      { computerId: cloud.deviceId, workspaceReturn: { reason: "waking" } },
    ]);
    const limited = await admin.computer_list({
      caller: runCaller({
        bridgeSenders: null,
        grant: {
          scope: "selected",
          tasks: true,
          resources: [{ kind: "device", deviceId: cloud.deviceId }],
        },
      }),
      input: {},
      operationKey: "limited",
    });
    expect(limited.computers).toHaveLength(1);
    expect(limited.computers[0]).not.toHaveProperty("workspaceReturn");
    // A selected grant naming the laptop whole may run tasks there; it is told of no other.
    expect(
      await canRunTasks(
        runCaller({
          bridgeSenders: null,
          grant: {
            scope: "selected",
            tasks: true,
            resources: [{ kind: "device", deviceId: laptop.deviceId }],
          },
        }),
      ),
    ).toEqual({ [laptop.deviceId]: true });
    // A chat anyone may message holds only the Home's computer, whatever its row stores.
    const anyone = await canRunTasks(
      runCaller({ bridgeSenders: "anyone", grant: { scope: "everything" } }),
    );
    expect(anyone[homeDeviceId]).toBe(true);
    expect(anyone[laptop.deviceId]).toBe(false);
    expect(anyone[offline.deviceId]).toBe(false);

    // Naming them is answered the same way.
    const url = await serveMcp(storeFixture, {
      connected: (environmentId) => !goneEnvironments.has(environmentId),
      runScope: fixtureRunScope(f),
    });
    const caller = await runClient(url);
    for (const refused of [temporary.deviceId, switchedOff.deviceId]) {
      const result = await caller.callTool({
        name: "opensteer_task_delegate",
        arguments: { computerId: refused, message: "Work there", title: "Refused" },
      });
      expect(result.structuredContent, refused).toEqual(computerUnavailable);
    }
    // A permanent computer that is offline is still one that takes tasks: an agent is told it is
    // not connected now (a retryable conflict), not that it does not exist.
    const offlineNow = await caller.callTool({
      name: "opensteer_task_delegate",
      arguments: { computerId: offline.deviceId, message: "Wait for it", title: "Offline" },
    });
    expect(offlineNow.structuredContent).toMatchObject({
      error: { code: "conflict", message: "Selected computer is not connected" },
    });
    // Back again, both the temporary and permanent computers report canRunTasks: true.
    gone.delete(temporary.runnerId);
    goneEnvironments.delete(temporary.environmentId);
    gone.delete(offline.runnerId);
    goneEnvironments.delete(offline.environmentId);
    expect((await canRunTasks(runCaller()))[temporary.deviceId]).toBe(true);
    expect((await canRunTasks(runCaller()))[offline.deviceId]).toBe(true);
    const back = await caller.callTool({
      name: "opensteer_task_delegate",
      arguments: { computerId: temporary.deviceId, message: "Work there", title: "Back" },
    });
    expect(back.isError, JSON.stringify(back.content)).not.toBe(true);
  });

  it("lets opensteer_ai_account_list inspect another authorized computerId and refuses ungranted computers", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("ai-account-list-computer-id");
    const { store } = storeFixture;
    const heldLaptop = await seedComputer(store, {
      name: "Held Laptop",
      ownerId: f.userId,
      withEngine: true,
    });
    const unheldLaptop = await seedComputer(store, {
      name: "Unheld Laptop",
      ownerId: f.userId,
      withEngine: true,
    });
    const switchedOff = await seedComputer(store, {
      agentsOn: false,
      name: "Switched Off",
      ownerId: f.userId,
      withEngine: true,
    });
    const url = await serveMcp(storeFixture, { runScope: fixtureRunScope(f) });
    const caller = await runClient(url);

    // Omitted computerId lists this task's (Home) accounts with delegationDefault.
    const onHome = await caller.callTool({
      name: "opensteer_ai_account_list",
      arguments: {},
    });
    expect(onHome.isError, JSON.stringify(onHome.content)).not.toBe(true);
    expect(onHome.structuredContent).toMatchObject({
      accounts: [{ aiAccountId: f.harnessInstance.id }],
      delegationDefault: { aiAccountId: f.harnessInstance.id },
    });

    // Named computerId lists that computer's accounts without Home's delegationDefault.
    const onLaptop = await caller.callTool({
      name: "opensteer_ai_account_list",
      arguments: { computerId: heldLaptop.deviceId },
    });
    expect(onLaptop.isError, JSON.stringify(onLaptop.content)).not.toBe(true);
    expect(onLaptop.structuredContent).toMatchObject({
      accounts: [{ aiAccountId: heldLaptop.harnessInstanceId, computerId: heldLaptop.deviceId }],
    });
    expect(onLaptop.structuredContent).not.toHaveProperty("delegationDefault");

    // Switched-off or unknown computerId is refused identically.
    const onSwitchedOff = await caller.callTool({
      name: "opensteer_ai_account_list",
      arguments: { computerId: switchedOff.deviceId },
    });
    expect(onSwitchedOff.structuredContent).toEqual(computerUnavailable);

    // A selected-grant connected agent cannot enumerate accounts on a computer outside its grant,
    // even when invoking the handler directly.
    const connections = new AgentConnectionStore(store.database);
    const created = await connections.create({
      accessMode: "full-access",
      clientName: "Selected Agent",
      expiresAt: new Date(Date.now() + 60_000),
      grant: {
        scope: "selected",
        tasks: true,
        resources: [{ kind: "device", deviceId: heldLaptop.deviceId }],
      },
      label: "Selected Agent",
      resource: "https://host.test/mcp",
      userId: f.userId,
    });
    await connections.connect(created.id, { accessHash: `hash-${created.id}` });
    await store.database
      .updateTable("runs")
      .set({ connectionId: created.id })
      .where("id", "=", f.runId)
      .execute();

    // Re-serving for the selected-grant Run: unheldLaptop is refused, heldLaptop succeeds if called.
    const product = new ProductToolHandlers({
      browser: {} as never,
      browserSources: {} as never,
      canRunHarness: () => true,
      assertAccessMode: () => {},
      commands: {} as never,
      deploymentId: createId("deployment"),
      execution: { homeEnvironmentFor: async () => f.environmentId } as never,
      isEnvironmentConnected: () => true,
      takesWork: () => true,
      needAsk: {} as never,
      realtime: {} as never,
      savedLogins: {} as never,
      store,
      threads: {} as never,
    });
    const selectedCaller = {
      accessMode: "full-access" as const,
      agentConnection: {
        accessMode: "full-access" as const,
        agentConnectionId: created.id,
        bridgeSenders: null,
        consentVersion: 2,
        grant: {
          scope: "selected" as const,
          tasks: true,
          resources: [{ kind: "device" as const, deviceId: heldLaptop.deviceId }],
        },
        grantRevision: 1,
      },
      claims: fixtureRunScope(f),
      key: `run:${f.runId}`,
      kind: "run" as const,
      thread: f.thread,
      userId: f.userId,
    };
    await expect(
      product.opensteer_ai_account_list({
        caller: selectedCaller,
        input: { computerId: unheldLaptop.deviceId },
        operationKey: "unheld-accounts",
      }),
    ).rejects.toMatchObject({ code: "not_found", message: "That computer is not available" });
    await expect(
      product.opensteer_ai_account_list({
        caller: selectedCaller,
        input: { computerId: heldLaptop.deviceId },
        operationKey: "held-accounts",
      }),
    ).resolves.toMatchObject({
      accounts: [{ aiAccountId: heldLaptop.harnessInstanceId, computerId: heldLaptop.deviceId }],
    });
  });

  it("tells a connection, in opensteer_state devices, the computerId it may name and whether a task can start there", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("state-can-run-tasks");
    const { store } = storeFixture;
    const homeDeviceId = await store.requireSelfDeviceId(f.runnerId);
    const laptop = await seedComputer(store, {
      name: "Laptop",
      ownerId: f.userId,
      withEngine: true,
    });
    const switchedOff = await seedComputer(store, {
      agentsOn: false,
      name: "Switched Off",
      ownerId: f.userId,
      withEngine: true,
    });
    const other = await seedComputer(store, { name: "Other", ownerId: f.userId, withEngine: true });
    const admin = new AdministrationToolHandlers(
      new AdministrationService(
        {
          runners: { isRunnerConnected: () => true },
          store,
        } as unknown as AdministrationDependencies,
        vi.fn(),
      ),
    );
    const machine = (id: string, name: string) => ({
      access: { policy: { apps: true } },
      apps: [],
      id,
      kind: "computer",
      name,
      status: "online",
    });
    const commandTools = new CommandTools({
      administration: admin,
      database: store.database,
      reads: () => ({
        machines: async () => ({
          machines: [
            { ...machine(homeDeviceId, "Home"), kind: "home" },
            machine(laptop.deviceId, "Laptop"),
            machine(switchedOff.deviceId, "Switched Off"),
            machine(other.deviceId, "Other"),
          ],
        }),
      }),
      registry: {} as never,
      requests: () => undefined,
      secretDigestKey: Buffer.alloc(0),
    });
    const connections = new AgentConnectionStore(store.database);
    const devicesFor = async (grant: AgentGrant) => {
      const created = await connections.create({
        accessMode: "full-access",
        clientName: "State test",
        expiresAt: new Date(Date.now() + 60_000),
        grant,
        label: "State test",
        resource: "https://host.test/mcp",
        userId: f.userId,
      });
      await connections.connect(created.id, { accessHash: `hash-${created.id}` });
      const state = await commandTools.opensteer_state({
        caller: {
          accessMode: "full-access",
          connectionId: created.id,
          grant,
          grantRevision: 1,
          key: `connection:${created.id}`,
          kind: "connection",
          userId: f.userId,
        },
        input: { area: "devices" },
        operationKey: `state-${created.id}`,
      });
      return Object.fromEntries(
        (state.view as { machines: { id: string; canRunTasks?: boolean }[] }).machines.map(
          ({ id, canRunTasks }) => [id, canRunTasks],
        ),
      );
    };
    expect(await devicesFor({ scope: "everything" })).toEqual({
      [homeDeviceId]: true,
      [laptop.deviceId]: true,
      [switchedOff.deviceId]: false,
      [other.deviceId]: true,
    });
    // A selected grant: only the device it holds whole, and what naming it would be answered.
    expect(
      await devicesFor({
        scope: "selected",
        tasks: true,
        resources: [
          { kind: "device", deviceId: laptop.deviceId },
          { kind: "device", deviceId: switchedOff.deviceId },
        ],
      }),
    ).toEqual({ [laptop.deviceId]: true, [switchedOff.deviceId]: false });
    // Without Tasks, no computer takes its task.
    expect(
      await devicesFor({
        scope: "selected",
        tasks: false,
        resources: [{ kind: "device", deviceId: laptop.deviceId }],
      }),
    ).toEqual({ [laptop.deviceId]: false });
  });
});

it.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)(
  "overlays live facts from runner heartbeats on machines.list without touching the machine sync resource or bumping its revision",
  async () => {
    const database = await cloneTestDatabase("host");
    let host: MachineAccessWireHost | undefined;
    let caller: Awaited<ReturnType<typeof connectCallerMachine>> | undefined;
    try {
      host = await startMachineAccessWireHost(database.url, { manualRunner: true });
      caller = await connectCallerMachine(host, {
        name: "Home",
        token: host.hostingRunnerEnrollmentToken,
      });
      const revision = () =>
        host!.store.database
          .selectFrom("clientSyncState")
          .select("resourceRevisions")
          .executeTakeFirstOrThrow()
          .then(({ resourceRevisions }) => resourceRevisions.machine);
      const beforeRevision = await revision();

      // Send a real runner.heartbeat carrying live machine facts over the Runner WebSocket.
      caller.primary.socket.send(
        JSON.stringify({
          ...caller.primary.fence,
          activeRunIds: [],
          activeTriggerOccurrenceIds: [],
          activeWatchActivationIds: [],
          machine: homeHeartbeat,
          sentAt: new Date().toISOString(),
          type: "runner.heartbeat",
        }),
      );
      await vi.waitFor(
        async () => {
          const listed = await host!.api["machines.list"]({});
          if (!listed.ok) throw new Error(listed.error.message);
          const homeMachine = listed.data.machines.find(
            (machine) => machine.selfRunnerId === host!.hostingComputerId,
          );
          expect(homeMachine?.live).toEqual({ ...homeHeartbeat, runningTasks: 0 });
        },
        { timeout: 10_000 },
      );

      // Heartbeat live facts must not bump the machine sync resource revision or appear in it.
      expect(await revision()).toBe(beforeRevision);
      const detail = await host.api["resources.detail.get"]({ kind: "machine" });
      if (!detail.ok) throw new Error(detail.error.message);
      if (detail.data.data.kind !== "machine") throw new Error("Expected machine detail");
      for (const machine of detail.data.data.machines) expect(machine).not.toHaveProperty("live");
    } finally {
      await caller?.close().catch(() => undefined);
      await host?.close();
      await database.drop();
    }
  },
);
