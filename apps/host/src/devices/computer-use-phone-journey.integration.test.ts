import { withTimeout } from "@opensteer/shared/withTimeout";

import { DeviceIdSchema } from "@opensteer/core";

import { createId, HarnessIdSchema, type ContentPart } from "@opensteer/core";
import { createDatabase, OpensteerStore } from "@opensteer/database";

import { ComputerUseSessionIdSchema, readComputerUseResultHeadline } from "@opensteer/protocol";

import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { continuationMessage } from "../agents/continuation-service.js";

import { ComputerUseService } from "../computer-use/computer-use-service.js";

import { PlaceContextService } from "../computer-use/place-context-service.js";
import { createMachineAccessDatabase } from "../runtime/private-machine-host.test-support.js";
import { projectMachines } from "../runtime/machines.js";

import {
  apps,
  createWorld,
  inventorySource,
  json,
  mac,
  observeMacWindow,
  phone,
  phoneTree,
  refusal,
  selfStops,
  setComputerUseMcpMock,
  text,
  toolRefusal,
  type CallHandler,
  type McpCallExtra,
  type ToolResult,
} from "./computer-use-journey.test-support.js";

const mcp = vi.hoisted(() => ({
  callHandler: undefined as CallHandler | undefined,
  instructions: undefined as string | undefined,
  listHandler: undefined as
    ((request: unknown, extra: McpCallExtra) => Promise<unknown>) | undefined,
  registrations: 0,
}));

vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class {
    readonly callbacks = new Map<
      string,
      (args: unknown, extra: McpCallExtra) => Promise<unknown>
    >();
    readonly server = {
      setRequestHandler: (
        _schema: unknown,
        handler: (request: unknown, extra: McpCallExtra) => Promise<unknown>,
      ) => {
        mcp.listHandler = handler;
      },
    };
    constructor(_info: unknown, options?: { readonly instructions?: string }) {
      mcp.instructions = options?.instructions;
      mcp.callHandler = async (request, extra): Promise<ToolResult> => {
        const callback = this.callbacks.get(request.params.name);
        if (!callback)
          return { isError: true, content: [{ type: "text", text: "Tool is unavailable" }] };
        const result = await callback(request.params.arguments ?? {}, extra);
        if (
          ["computer_use"].includes(request.params.name) &&
          result &&
          typeof result === "object" &&
          "structuredContent" in result &&
          !("isError" in result && result.isError)
        )
          return result.structuredContent as ToolResult;
        return result as ToolResult;
      };
    }
    registerTool(
      name: string,
      _registration: unknown,
      callback: (args: unknown, extra: McpCallExtra) => Promise<unknown>,
    ) {
      this.callbacks.set(name, callback);
    }
    async connect() {}
    async close() {}
  },
}));

vi.mock("@modelcontextprotocol/sdk/server/streamableHttp.js", () => ({
  StreamableHTTPServerTransport: class {
    readonly sessionId = randomUUID();
    onclose?: () => void;
    readonly #initialized: (id: string) => void;
    constructor(options: { onsessioninitialized: (id: string) => void }) {
      this.#initialized = options.onsessioninitialized;
    }
    async handleRequest() {
      this.#initialized(this.sessionId);
    }
  },
}));

setComputerUseMcpMock(mcp);

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// The integration launcher supplies a private PostgreSQL database.
const integration = baseDatabaseUrl ? describe : describe.skip;

/*
 * The same journey for an Android phone, held whole by one task at a time.
 * Every way it can go wrong for a model, written before the code:
 * - a second task's call reaches the phone, or is refused without naming
 *       whose task holds it;
 * - a task's hold outlives its Run, a person's Stop, or three idle minutes;
 * - a revoked grant, lowered access, a disconnected phone or an uninstalled
 *       definition leaves a live session operating the phone;
 * - a task that may only look gets an act through, or cannot let go;
 * - releasing a phone the task does not hold is an error;
 * - an act whose answer was lost reads as failed (and is retried), or an
 *       observe whose answer was lost reads as unknown;
 * - a stale observation lets actions run;
 * - a task resolves somebody else's phone, an unknown id, or a Mac without
 *       an app, or asks an offline phone;
 * - a phone key or a Runner-originated signed answer can mutate owner access;
 * - automatic approval reaches a phone, by asking for it or consuming it;
 * - a person's Stop on the phone leaves the task able to carry on;
 * - an agent ask creates/widens a connection, or owner Allow fails to settle it;
 * - a phone ask waits for approval traffic the phone no longer handles.
 */
integration.sequential("An Android phone, end to end as a model sees it", () => {
  let isolated: Awaited<ReturnType<typeof createMachineAccessDatabase>>;
  let database: ReturnType<typeof createDatabase>;
  beforeAll(async () => {
    isolated = await createMachineAccessDatabase(baseDatabaseUrl!);
    database = createDatabase({
      applicationName: "host-agent-phone-journey-test",
      connectionString: isolated.url,
      maxConnections: 4,
    });
  }, 120_000);
  beforeEach(async () => {
    mcp.callHandler = undefined;
    mcp.listHandler = undefined;
    mcp.registrations = 0;
    await sql`truncate table credential_vault_canaries, deployments,users,runners restart identity cascade`.execute(
      database,
    );
  });
  afterAll(async () => {
    await database?.destroy();
    await isolated?.drop();
  });

  type World = Awaited<ReturnType<typeof createWorld>>;
  type Gateway = Awaited<ReturnType<World["gateway"]>>;

  function phoneOf(world: World) {
    if (!world.phoneId || !world.fakePhone) throw new Error("This world has no phone.");
    return { fakePhone: world.fakePhone, phoneId: world.phoneId };
  }

  function phoneCode(gateway: Gateway, code: string) {
    return gateway.call("computer_use", {
      code: `const p=globalThis.phoneHandle ??= await phone(${JSON.stringify(phone)});\n${code}`,
    });
  }

  /** The phone's row in the catalog's `phones` block, as a model reads it. */
  async function phoneRow(gateway: Gateway) {
    const search = json(await gateway.call("computer_apps", { query: "Android phone" }));
    return search as {
      readonly phones: readonly Record<string, unknown>[];
    };
  }

  /** A task asks for the phone, its owner allows it from a client, and tools become callable. */
  async function grantedPhone(
    world: World,
    gateway: Gateway,
    access: "read" | "read-write",
  ): Promise<void> {
    const { fakePhone, phoneId } = phoneOf(world);
    const asked = json(
      await gateway.call("app_access_request", {
        access,
        reason: "Text the driver the gate code.",
        computerId: phoneId,
      }),
    );
    expect(asked).toMatchObject({ kind: "computer.app.access", status: "pending" });
    const setup = (await world.persistence.listComputerAppSetupRequests(world.owner.userId)).find(
      ({ definitionId }) => definitionId === "android-phone",
    );
    if (!setup) throw new Error("The phone was not asked");
    expect(fakePhone.lists).toEqual([]);
    await world.allowPhoneFromClient(setup);
    const row = await phoneRow(gateway);
    expect(row.phones[0]).toMatchObject({ access });
    expect(row.phones[0]).not.toHaveProperty("toolRefs");
  }

  it("keeps a connected phone visible without a personal grant and returns one blocker on every surface", async () => {
    const world = await createWorld(database, { phone: true });
    try {
      const { phoneId } = phoneOf(world);
      const run = await world.startRun("Find calendar");
      const gateway = await world.gateway(run);
      await grantedPhone(world, gateway, "read-write");
      const connection = await world.phoneConnection();
      const grant = (await world.persistence.listGrants({ ownerUserId: world.owner.userId })).find(
        (entry) => entry.connectionId === connection.id,
      )!;
      await world.platform.devices.revokeGrant({
        grantId: grant.id,
        ownerUserId: world.owner.userId,
        requestId: "incident-revoke",
      });
      const row = (await phoneRow(gateway)).phones[0]!;
      expect(row).toMatchObject({
        computerId: phoneId,
        blocked: {
          code: "access_required",
          next: expect.stringContaining(`computerId:${JSON.stringify(phoneId)}`),
        },
      });
      expect(row).not.toHaveProperty("access");
      const listed = await gateway.call("computer_use", { code: "print(await phones())" });
      expect(text(listed)).toContain(JSON.stringify(row.blocked));
      const selected = await gateway.call("computer_use", {
        code: `await phone(${JSON.stringify(phoneId)})`,
      });
      expect(selected.structuredContent).toMatchObject({ error: row.blocked });
    } finally {
      await world.close();
    }
  });

  it("reasserts each call's authenticated executing Runner when reusing an attempt", async () => {
    const world = await createWorld(database, { phone: true });
    const { phoneId, fakePhone } = phoneOf(world);
    const run = await world.startRun("Reuse authority");
    const target = { ownerUserId: world.owner.userId, runnerId: phoneId, runnerName: phone };
    const lease = await world.computerUse.prepare(target, run.claims);
    await (
      await world.hub.withRunnerAdmission(phoneId, () =>
        world.computerUse.sendObserve(
          lease,
          { kind: "display", definitionId: "android-phone", access: "read" },
          false,
        ),
      )
    ).settle();
    await expect(
      world.computerUse.prepare(target, { ...run.claims, runnerBootId: "a different boot" }),
    ).rejects.toMatchObject({ code: "failed" });
    expect(fakePhone.received("observe")).toBe(1);
    await world.close();
  });

  it("withdraws a stopped attempt during a held phone batch before any later action", async () => {
    const world = await createWorld(database, { phone: true });
    const { fakePhone, phoneId } = phoneOf(world);
    const run = await world.startRun("Held phone batch");
    const gateway = await world.gateway(run);
    await grantedPhone(world, gateway, "read-write");
    await phoneCode(gateway, "await p.observe()");
    let resume!: () => void;
    fakePhone.gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const act = phoneCode(
      gateway,
      'await p.act([\n          { type: "wait", ms: 5000 },\n          { type: "tap", target: { index: 1 } },\n        ])',
    );
    await fakePhone.reached("act");
    expect(fakePhone.received("act")).toBe(1);
    await world.store.enqueueRunnerControl({
      type: "run.interrupt",
      runId: run.runId,
      threadId: run.threadId,
      requestedBy: world.owner.userId,
      idempotencyKey: "stop-held-phone",
    });
    await fakePhone.reached("close");
    expect(fakePhone.received("close")).toBe(1);
    expect(world.computerUse.sessionsForRunner(phoneId)).toEqual([]);
    resume();
    expect((await act).isError).toBe(true);
    expect(fakePhone.completedActions).toBe(0);
    expect(await world.store.activeComputerUseStops()).toEqual([]);
    await world.close();
  });

  it("withdraws a stopped attempt during a held Mac batch", async () => {
    const world = await createWorld(database, { phone: true });
    const run = await world.startRun("Held Mac batch");
    const target = { ownerUserId: world.owner.userId, runnerId: world.macId, runnerName: mac };
    const observed = await observeMacWindow(world, run.claims, apps.notes, "read-write");
    let resume!: () => void;
    world.fakeMac.actGate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const next = await world.computerUse.prepare(target, run.claims);
    const sent = await world.hub.withRunnerAdmission(world.macId, () =>
      world.computerUse.sendAct(
        next,
        { kind: "app", app: apps.notes, access: "read-write" },
        {
          actions: [{ type: "key", keys: "cmd+s" }],
          window: observed.observation.window.ref,
          snapshot: observed.observation.snapshot,
        },
        false,
      ),
    );
    await world.fakeMac.reached("act");
    expect(world.fakeMac.actReceivedCount).toBe(1);
    expect(world.fakeMac.frames[0]).toMatchObject({
      app: apps.notes,
      access: "read-write",
      operation: "bind",
    });
    expect(world.fakeMac.frames[0]).not.toHaveProperty("definitionId");
    await world.store.enqueueRunnerControl({
      type: "run.interrupt",
      runId: run.runId,
      threadId: run.threadId,
      requestedBy: world.owner.userId,
      idempotencyKey: "stop-held-mac",
    });
    await world.fakeMac.reached("close");
    expect(world.fakeMac.closeReceivedCount).toBe(1);
    resume();
    await expect(sent.settle()).rejects.toMatchObject({
      code: "outcome-unknown",
      retryable: false,
    });
    expect(world.fakeMac.completedActions).toBe(0);
    await world.close();
  });

  it.each(["revoked", "expired lease"] as const)(
    "never sends admitted phone work with %s authority",
    async (invalidation) => {
      const world = await createWorld(database, { phone: true });
      const { fakePhone, phoneId } = phoneOf(world);
      const holder = await world.startRun("Busy display holder");
      const holderLease = await world.computerUse.prepare(
        { ownerUserId: world.owner.userId, runnerId: phoneId, runnerName: phone },
        holder.claims,
      );
      await (
        await world.hub.withRunnerAdmission(phoneId, () =>
          world.computerUse.sendObserve(
            holderLease,
            { kind: "display", definitionId: "android-phone", access: "read" },
            false,
          ),
        )
      ).settle();
      const run = await world.startRun("Queued phone work");
      const target = { ownerUserId: world.owner.userId, runnerId: phoneId, runnerName: phone };
      const lease = await world.computerUse.prepare(target, run.claims);
      let resume!: () => void;
      let entered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocker = world.hub.withRunnerAdmission(phoneId, async () => {
        entered();
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
      });
      await withTimeout(enteredPromise, 5_000, {
        timeoutError: () => new Error("The runner admission blocker never entered"),
      });
      const queued = world.hub.withRunnerAdmission(phoneId, () =>
        world.computerUse.sendObserve(
          lease,
          { kind: "display", definitionId: "android-phone", access: "read-write" },
          false,
        ),
      );
      if (invalidation === "revoked")
        await world.store.enqueueRunnerControl({
          type: "run.interrupt",
          runId: run.runId,
          threadId: run.threadId,
          requestedBy: world.owner.userId,
          idempotencyKey: "stop-queued",
        });
      if (invalidation === "expired lease")
        await database
          .updateTable("providerSessions")
          .set({ leaseExpiresAt: new Date(0) })
          .where("threadId", "=", run.threadId)
          .execute();

      world.computerUse.closeForConnection(phoneId, {
        kind: "display",
        definitionId: "android-phone",
      });
      resume();
      await blocker;
      await expect(queued).rejects.toMatchObject({ code: "failed" });
      expect(fakePhone.received("observe")).toBe(1);
      await world.close();
    },
  );

  it("preserves a replacement attempt and keeps owner Stop across generations", async () => {
    const world = await createWorld(database, { phone: true });
    const { fakePhone, phoneId } = phoneOf(world);
    const run = await world.startRun("Replacement phone attempt");
    const target = { ownerUserId: world.owner.userId, runnerId: phoneId, runnerName: phone };
    const scope = {
      kind: "display" as const,
      definitionId: "android-phone" as const,
      access: "read-write" as const,
    };
    const open = async (claims: typeof run.claims) => {
      const lease = await world.computerUse.prepare(target, claims);
      const sent = await world.hub.withRunnerAdmission(phoneId, () =>
        world.computerUse.sendObserve(lease, scope, false),
      );
      await sent.settle();
      return sent.sessionId;
    };
    const oldId = await open(run.claims);
    await database
      .updateTable("runs")
      .set({ status: "starting" })
      .where("id", "=", run.runId)
      .execute();
    await database
      .updateTable("providerSessions")
      .set({ leaseExpiresAt: new Date(0), status: "stopped" })
      .where("threadId", "=", run.threadId)
      .execute();
    await world.store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: {
        continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
        driverKind: HarnessIdSchema.parse("native"),
      },
      harnessInstanceId: world.owner.harnessInstanceId,
      leaseTokenHash: randomUUID(),

      runnerBootId: "replacement-boot",
      runnerId: run.agentRunnerId,
      runId: run.runId,
      threadId: run.threadId,
    });
    const live = await world.store.runCapabilityScope(run.runId);
    if (!live) throw new Error("No replacement grant");
    const replacement = { ...run.claims, ...live };
    await fakePhone.reached("close");
    expect(fakePhone.received("close")).toBe(1);
    const newId = await open(replacement);
    expect(newId).not.toBe(oldId);
    world.computerUse.endGrantSessions([
      { runId: run.runId, bindingGeneration: run.claims.bindingGeneration },
    ]);
    await expect(world.computerUse.releaseSession(run.claims, phoneId)).rejects.toMatchObject({
      code: "failed",
    });
    expect(world.computerUse.sessionsForRunner(phoneId).map((s) => s.sessionId)).toEqual([newId]);
    await world.computerUse.stop(newId, world.owner.userId);
    world.computerUse.endGrantSessions([
      { runId: run.runId, bindingGeneration: replacement.bindingGeneration },
    ]);
    expect(await world.store.activeComputerUseStops()).toEqual([
      { runId: run.runId, deviceId: DeviceIdSchema.parse(phoneId) },
    ]);
    await expect(world.computerUse.prepare(target, replacement)).rejects.toMatchObject({
      code: "stopped-by-user",
    });
    const restarted = new ComputerUseService({
      deploymentId: world.owner.deploymentId,
      hub: world.hub,
      authorizer: world.store,
      listMachines: async () => [],
      machineOwners: (ids) =>
        world.store.effectiveDeviceOwners(ids.map((id) => DeviceIdSchema.parse(id))),
      onSessionsChanged: () => undefined,
      threadTitle: async () => "Replacement",
      stops: {
        initial: await selfStops(world.store),
        clear: (id) => world.store.clearComputerUseStops(id),
        record: (runId, runnerId) =>
          world.store.recordComputerUseStop({ runId, deviceId: DeviceIdSchema.parse(runnerId) }),
      },
    });
    await expect(restarted.prepare(target, replacement)).rejects.toMatchObject({
      code: "stopped-by-user",
    });
    await restarted.shutdown();
    world.computerUse.closeForRun(run.runId);
    await vi.waitFor(async () => expect(await world.store.activeComputerUseStops()).toEqual([]));
    await world.close();
  });

  /*
   * A phone keeps reporting its owner's Stop until the Host says it is
   * recorded. Failure modes:
   * - the Host acknowledges before the Stop is durable, or never does;
   * - a Stop for a Run that no longer exists (deleted with its Thread) fails
   *   the ledger's foreign key on every sweep, is retried forever and never
   *   acknowledged, so the phone reports it on every stream forever.
   */
  it("acknowledges a phone owner's Stop once recorded, and settles one whose Run no longer exists", async () => {
    const world = await createWorld(database, { phone: true });
    const { fakePhone, phoneId } = phoneOf(world);
    const run = await world.startRun("Stop me on the phone");
    const gateway = await world.gateway(run);
    await grantedPhone(world, gateway, "read");
    await phoneCode(gateway, "await p.observe()");

    const stopped = fakePhone.stopFromPhone();
    expect(stopped.runId).toBe(run.runId);
    await vi.waitFor(() => expect(fakePhone.stopsRecorded).toEqual([stopped]));
    expect(await world.store.activeComputerUseStops()).toEqual([
      { runId: run.runId, deviceId: DeviceIdSchema.parse(phoneId) },
    ]);
    // Reported again after a lost acknowledgement: recorded once, acknowledged again.
    fakePhone.reportStop(stopped);
    await vi.waitFor(() => expect(fakePhone.stopsRecorded).toEqual([stopped, stopped]));

    const record = vi.spyOn(world.store, "recordComputerUseStop");
    const gone = {
      runId: createId("run"),
      sessionId: ComputerUseSessionIdSchema.parse(`cus_${randomUUID()}`),
    };
    fakePhone.reportStop(gone);
    await vi.waitFor(() => expect(fakePhone.stopsRecorded).toContainEqual(gone));
    world.computerUse.sweep();
    expect(record).toHaveBeenCalledTimes(1);
    const rows = await database
      .selectFrom("computerUseStops")
      .select("runId")
      .where("runId", "=", gone.runId)
      .execute();
    expect(rows).toEqual([]);
    record.mockRestore();
    await world.close();
  });

  it("lists packages while paused without taking the display, and reports an offline phone", async () => {
    const world = await createWorld(database, { phone: true });
    const { fakePhone, phoneId } = phoneOf(world);
    fakePhone.state = "unavailable";
    await fakePhone.attach();
    const run = await world.startRun("List phone apps");
    const gateway = await world.gateway(run);
    const result = json(
      await gateway.call("computer_apps", { computerId: phoneId, query: "Messages" }),
    );
    expect(result.apps).toEqual([
      {
        label: "Messages",
        appId: "com.google.android.apps.messaging",
      },
    ]);
    expect(fakePhone.frames.at(-1)).toMatchObject({
      definitionId: "android-phone",
      operation: "installed_apps",
      app: null,
      access: null,
    });
    expect(world.computerUse.sessionsForRunner(phoneId)).toEqual([]);
    expect(world.computerUse.holders(phoneId).size).toBe(0);
    fakePhone.detach();
    expect(await gateway.call("computer_apps", { computerId: phoneId })).toEqual(
      toolRefusal("conflict", `${phone} is offline.`),
    );
    await world.close();
  });

  it("shows phone update instructions for a mismatched descriptor in the machine list", async () => {
    const world = await createWorld(database, { phone: true });
    const { phoneId } = phoneOf(world);
    const row = await database
      .selectFrom("runners")
      .selectAll()
      .where("id", "=", phoneId)
      .executeTakeFirstOrThrow();
    const machines = projectMachines({
      access: new Map(),
      apps: new Map(),
      deploymentOwnsMainComputer: false,

      pendingRunners: [],
      threadsByEnvironment: new Map(),
      runners: [
        {
          deviceProfile: row.deviceProfile,
          allowedModules: row.allowedModules,
          connected: true,
          device: row.device,
          enrollmentId: "phone",
          id: row.id,
          kind: row.kind,
          lastSeenAt: null,
          modules: {
            integrations: { platform: "android", protocolVersion: 1 },
          },
          name: phone,
          ownerKind: "user",
          ownerName: "Owner",
          readiness: new Map(),
          revokedAt: null,
          runtimeVersion: "old",
        },
      ],
    });
    expect(machines[0]?.modules.integrations?.detail).toBe(
      "This phone's Opensteer app is out of date. Plug the phone into a computer and add it again to update it.",
    );
    await world.close();
  });

  it("fetches the shared Mac and phone inventory once for discovery", async () => {
    const world = await createWorld(database, { phone: true });
    const run = await world.startRun("Discover computers");
    const gateway = await world.gateway(run);
    const inventory = vi.spyOn(world.computerUse, "eligibleInventory");
    // The inventory's one read of each device's policy, with its switches (deviceComputerUseFacts
    // since the Mac-app listing took its Apps switch from it).
    const policy = vi.spyOn(world.persistence, "deviceComputerUseFacts");
    await gateway.call("computer_apps", { query: "Computer use" });
    expect(inventory).toHaveBeenCalledTimes(1);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(policy).toHaveBeenCalledWith({
      deviceId: DeviceIdSchema.parse(world.macId),
      ownerUserId: world.owner.userId,
    });
    inventory.mockClear();
    policy.mockClear();
    const invalidApp = await gateway.call("app_access_request", {
      computerId: world.phoneId!,
      app: "Messages",
      access: "read",
      reason: "List messages",
    });
    expect(invalidApp.isError).toBe(true);
    expect(inventory).toHaveBeenCalledTimes(1);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(policy).toHaveBeenCalledWith({
      deviceId: DeviceIdSchema.parse(world.macId),
      ownerUserId: world.owner.userId,
    });
    inventory.mockClear();
    policy.mockClear();
    const invalidPhone = await gateway.call("app_access_request", {
      computerId: world.macId,
      access: "read",
      reason: "See the screen",
    });
    expect(invalidPhone.isError).toBe(true);
    expect(inventory).toHaveBeenCalledTimes(1);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(policy).toHaveBeenCalledWith({
      deviceId: DeviceIdSchema.parse(world.macId),
      ownerUserId: world.owner.userId,
    });
    await world.close();
  });

  it.each([
    [
      "unavailable",
      "unavailable: tell the person it is not taking agent work (it may be paused)",
      "Pixel 8 is paused on the phone. The person can resume it there.",
    ],
    [
      "permission-required",
      "permission-required: ask the person to enable its Opensteer accessibility service in phone settings",
      "Pixel 8 needs its Opensteer accessibility service turned back on in the phone's settings.",
    ],
    [
      "offline",
      "state offline: wait for it to return",
      "Pixel 8 is offline. It will work again when it is back.",
    ],
  ] as const)(
    "shows %s phone readiness through the gateway",
    async (state, _sentence, readiness) => {
      const world = await createWorld(database, { phone: true });
      const { fakePhone } = phoneOf(world);
      const run = await world.startRun("Readiness");
      const gateway = await world.gateway(run);
      await grantedPhone(world, gateway, "read");
      if (state === "offline") fakePhone.detach();
      else {
        fakePhone.state = state;
        await fakePhone.attach();
      }
      json(await gateway.call("computer_apps", { query: "Android phone" }));
      expect((await phoneRow(gateway)).phones[0]).toMatchObject({
        blocked: {
          code:
            state === "offline"
              ? "computer_offline"
              : state === "permission-required"
                ? "permission_required"
                : "paused",
        },
      });
      const entries = await world.platform.listDiscoveryInventory({
        ownerUserId: world.owner.userId,
        threadId: run.threadId,
      });
      const entry = entries.find(
        (entry) => entry.installation.provenance.definitionId === "android-phone",
      );
      expect(entry?.readiness.servers[0]).toMatchObject({
        code: "INTEGRATION_UNAVAILABLE",
        detail: readiness,
      });
      expect(
        entry?.readiness.tools.every(
          (tool) =>
            tool.readiness.code === "INTEGRATION_UNAVAILABLE" &&
            tool.readiness.detail === readiness,
        ),
      ).toBe(true);
      expect((await phoneRow(gateway)).phones[0]).not.toHaveProperty("toolRefs");
      expect(fakePhone.received("observe")).toBe(0);
      await world.close();
    },
  );

  it.each(["screen-off", "opensteer-app"] as const)(
    "renders a %s phone observation with no pixels or tree",
    async (mode) => {
      const world = await createWorld(database, { phone: true });
      const { fakePhone } = phoneOf(world);
      const run = await world.startRun("Hidden screen");
      const gateway = await world.gateway(run);
      await grantedPhone(world, gateway, "read");
      world.imageGate.on = true;
      fakePhone.hiddenScreen = mode;
      const result = await phoneCode(gateway, "await p.observe()");
      expect(result.content.map((block) => block.type)).toEqual(["text"]);
      expect(text(result).split("\n").slice(2)).toEqual(
        mode === "screen-off"
          ? [
              "Screen: off",
              "Locked: no",
              "Secure lock: no",
              "Foreground app: unknown",
              'The screen is off, so there is nothing to see. If this Device advertises wake, act with {"type":"wake"}; otherwise ask the person to turn it on.',
            ]
          : [
              "Screen: on",
              "Locked: no",
              "Secure lock: no",
              "Foreground app: Opensteer Agent Phone (com.opensteer.agentphone)",
              "The Opensteer app is in front. Agents may not see or operate it, so nothing of the screen is shared. Use an advertised navigation button, or launch an app returned by installed_apps, to continue.",
            ],
      );
      await world.close();
    },
  );

  it("reserves the phone before its first answer and refuses another task without sending", async () => {
    const world = await createWorld(database, { phone: true });
    const { fakePhone, phoneId } = phoneOf(world);
    const runA = await world.startRun("First display holder");
    const gatewayA = await world.gateway(runA);
    await grantedPhone(world, gatewayA, "read-write");
    // Begin the reservation probe after this task's persistent REPL is ready.
    expect(text(await gatewayA.call("computer_use", { code: "return 1" }))).toBe("1");
    let resume!: () => void;
    fakePhone.gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const pending = phoneCode(gatewayA, "await p.observe()");
    await fakePhone.reached("observe");
    expect(fakePhone.received("observe")).toBe(1);
    expect(world.computerUse.sessionsForRunner(phoneId)).toEqual([]);
    const runB = await world.startRun("Competing display holder");
    const gatewayB = await world.gateway(runB);
    const request = json(
      await gatewayB.call("app_access_request", {
        computerId: phoneId,
        access: "read",
        reason: "Check the phone",
      }),
    );
    expect(request).toMatchObject({ requestId: null, status: "fulfilled" });
    const refused = await phoneCode(gatewayB, "await p.observe()");
    expect(refused).toEqual(refusal(`in_use: ${phone} is in use by another task.`));
    expect(fakePhone.received("observe")).toBe(1);
    resume();
    expect((await pending).isError).toBeUndefined();
    await world.close();
  });

  it("asks for a phone, continues into computer code, reindexes, refuses stale input and a second task, releases and stops", async () => {
    const world = await createWorld(database, { phone: true });
    const { fakePhone, phoneId } = phoneOf(world);
    const runA = await world.startRun("Text the driver");
    const a = await world.gateway(runA);

    expect(mcp.instructions).toBeUndefined();

    // 1. Search: the phone, and the one way to ask for it.
    expect(await phoneRow(a)).toEqual({
      ...(await phoneRow(a)),
      phones: [
        {
          blocked: expect.objectContaining({ code: "access_required" }),
          name: phone,
          computerId: phoneId,
          definitionId: "android-phone",
        },
      ],
    });
    expect(json(await a.call("computer_apps", { computerId: phoneId }))).toMatchObject({
      apps: [{ label: "Messages", appId: "com.google.android.apps.messaging" }],
      total: 1,
    });
    expect(
      await a.call("app_access_request", {
        access: "read",
        app: "Messages",
        reason: "Read the messages.",
        computerId: phoneId,
      }),
    ).toEqual(
      toolRefusal(
        "invalid_input",
        `${phone} is a phone, which is asked for whole: call app_access_request {computerId, access, reason} without app.`,
      ),
    );

    // 2. Ask for the whole phone: a durable Request, with no phone relay.
    const pending = json(
      await a.call("app_access_request", {
        access: "read-write",
        reason: "Text the driver the gate code.",
        computerId: phoneId,
      }),
    );
    expect(pending).toMatchObject({
      kind: "computer.app.access",
      next: expect.stringContaining("Nothing is granted until they answer"),
      replayed: false,
      status: "pending",
    });
    const [setup] = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
    expect(setup).toMatchObject({
      access: "read-write",
      app: null,
      definitionId: "android-phone",
      reason: "Text the driver the gate code.",
      threadTitle: "Text the driver",
    });
    expect(fakePhone.lists).toEqual([]);
    expect(
      (await world.connections.listConnections(world.owner.userId)).filter(
        ({ definitionId }) => definitionId === "android-phone",
      ),
    ).toEqual([]);
    expect((await phoneRow(a)).phones[0]).toMatchObject({
      blocked: { code: "access_pending" },
    });

    // 3. The owner allows it from a client; the continuation names the phone() handle.
    await world.allowPhoneFromClient(setup!);
    const fulfilled = await world.requestById(pending.requestId);
    expect(fulfilled.status).toBe("fulfilled");
    const granted = (await phoneRow(a)).phones[0]!;
    expect(granted).toEqual({
      access: "read-write",

      name: phone,

      computerId: phoneId,
      definitionId: "android-phone",
    });
    expect(granted).not.toHaveProperty("toolRefs");
    expect(await continuationMessage(fulfilled, inventorySource(world.platform))).toBe(
      `Request ${fulfilled.id} was fulfilled. ${phone} is ready. Use phone(${JSON.stringify(phoneId)}) in computer_use.`,
    );

    const [row] = await world.platform.listCallableTools({
      ownerUserId: world.owner.userId,
      threadId: runA.threadId,
    });
    if (!row) throw new Error("Missing callable authority row");

    // 4. Observe: the header a client titles the step with, the phone's
    // state line by line, then the tree.
    const observed = await phoneCode(a, "await p.observe()");
    expect(observed.isError).toBeUndefined();
    const observedText = text(observed);
    expect(observedText).toBe(
      [
        `Looked at ${phone}`,
        `Observation phone-obs-2 of ${phone} — 2 elements. Screenshot 540×1200 px; all coordinates are screenshot pixels.`,
        phoneTree,
        "Screen: on",
        "Locked: no",
        "Secure lock: no",
        "Foreground app: Messages (com.google.android.apps.messaging)",
        "Screenshot unavailable in this engine.",
      ].join("\n"),
    );
    expect(readComputerUseResultHeadline(observedText)).toBe(`Looked at ${phone}`);
    world.imageGate.on = true;
    const pictured = await phoneCode(a, "await p.observe()");
    expect(pictured.content[1]).toEqual({
      _meta: { "codex/imageDetail": "original" },
      data: "/9j/phone3",
      mimeType: "image/jpeg",
      type: "image",
    });
    expect(fakePhone.frames.at(-1)).toMatchObject({
      access: "read-write",
      app: null,
      definitionId: "android-phone",
      operation: "observe",
      params: { includeScreenshot: true },
    });

    expect(world.computerUse.sessionsForRunner(phoneId)[0]).toMatchObject({ actingDisplay: false });
    const summary = world.computerUse.sessionsForRunner(phoneId)[0]!;
    const phonePart: ContentPart = {
      type: "phone",
      machineId: DeviceIdSchema.parse(phoneId),
      display: "main",
      name: phone,
    };
    expect(summary.display).toBe(true);
    if (process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR) {
      await mkdir(process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR, { recursive: true });
      await writeFile(
        path.join(
          process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR,
          "phone-place-from-summary.json",
        ),
        JSON.stringify({ summary, part: phonePart }, null, 2),
      );
    }
    await new PlaceContextService({
      browser: { assertPagesUsable: async () => undefined },
      computerUse: world.computerUse,
      connections: world.connections,
      integrations: world.platform,
      store: new OpensteerStore(database),
    }).assertUsable({
      ownerId: world.owner.userId,
      threadId: runA.threadId,

      parts: [phonePart],
    });

    // 5. Act on the latest observation; a stale one runs nothing.
    const acted = await phoneCode(a, 'await p.act([{type:"wake"},{target:{index:1},type:"tap"}])');
    expect(acted.isError).toBeUndefined();
    expect(world.computerUse.sessionsForRunner(phoneId)[0]).toMatchObject({ actingDisplay: true });
    expect(acted.content.map((block) => block.type)).toEqual(["text", "text", "text", "image"]);
    expect(text(acted).split("\n").slice(0, 4)).toEqual([
      "Woke the screen",
      "Tapped element 1",
      `Looked at ${phone}`,
      `Observation phone-obs-4 of ${phone} — 2 elements. Screenshot 540×1200 px; all coordinates are screenshot pixels.`,
    ]);
    expect(
      fakePhone.frames.filter((frame) => frame.operation === "act").at(-1)?.params.observationId,
    ).toBe("phone-obs-3");
    const actsBefore = fakePhone.received("act");
    fakePhone.invalidateObservation();
    expect(await phoneCode(a, "await p.wake()")).toEqual(
      refusal(
        "stale-observation: That observation is no longer the latest one on this phone; observe again.",
      ),
    );
    expect((await phoneCode(a, "await p.observe()")).isError).toBeUndefined();
    const macAction = await phoneCode(a, 'await p.act([{target:{index:1},type:"click"}])');
    expect(macAction.isError).toBe(true);
    expect(fakePhone.received("act")).toBe(actsBefore + 1);

    // 6. A second task finds the phone held, by Thread, and nothing it does reaches it.
    const runB = await world.startRun("Order lunch");
    const b = await world.gateway(runB);
    await (async () => {
      const asked = json(
        await b.call("app_access_request", {
          access: "read",
          reason: "Check the lunch order.",
          computerId: phoneId,
        }),
      );
      // The phone already covers this task’s ask, so it comes straight back.
      expect(asked).toMatchObject({ requestId: null, status: "fulfilled" });
      expect(asked).not.toHaveProperty("toolRefs");
    })();
    expect((await phoneRow(b)).phones[0]).toMatchObject({
      blocked: expect.objectContaining({
        code: "in_use",
        message: `${phone} is in use by another task.`,
      }),
    });
    const framesBefore = fakePhone.frames.length;
    expect(await phoneCode(b, "await p.observe()")).toEqual(
      refusal(`in_use: ${phone} is in use by another task.`),
    );
    expect(fakePhone.frames).toHaveLength(framesBefore);

    // 7. Release twice: the first closes the session, the second is idempotent.
    expect(json(await phoneCode(a, "return await p.release()"))).toEqual({ released: true });
    expect(json(await phoneCode(a, "return await p.release()"))).toEqual({ released: false });
    expect(text(await phoneCode(b, "await p.observe()"))).toContain(`Looked at ${phone}`);
    expect(fakePhone.frames.slice(framesBefore).map((frame) => frame.operation)).toEqual([
      "close",
      "observe",
      "observe",
    ]);

    // 8. The person stops it on the phone: that task cannot use it again.
    fakePhone.stopFromPhone();
    await vi.waitFor(() => expect(world.computerUse.sessionsForRunner(phoneId)).toEqual([]));
    expect(await phoneCode(b, "await p.observe()")).toEqual(
      refusal(`stopped-by-user: Computer use was stopped for this task on ${phone}.`),
    );
    await world.close();
  });

  it("ends the hold when the Run ends, when its owner stops it from anywhere, and after three idle minutes while a Mac keeps ten", async () => {
    let now = Date.now();
    const world = await createWorld(database, { now: () => now, phone: true });
    const { fakePhone, phoneId } = phoneOf(world);
    const run = await world.startRun("Text the driver");
    const gateway = await world.gateway(run);
    await grantedPhone(world, gateway, "read-write");
    const observeOnce = async () => {
      expect(text(await phoneCode(gateway, "await p.observe()"))).toContain(`Looked at ${phone}`);
      expect(world.computerUse.sessionsForRunner(phoneId)).toEqual([
        expect.objectContaining({ apps: [], display: true, runId: run.runId }),
      ]);
    };

    await observeOnce();
    await observeMacWindow(world, run.claims);
    now += 2 * 60 * 1_000;
    world.computerUse.sweepIdle();
    expect(world.computerUse.sessionsForRunner(phoneId)).toHaveLength(1);
    now += 90 * 1_000;
    world.computerUse.sweepIdle();
    await fakePhone.reached("close");
    expect(fakePhone.received("close")).toBe(1);
    expect(world.computerUse.sessionsForRunner(phoneId)).toEqual([]);
    expect(world.computerUse.sessionsForRunner(world.macId)).toHaveLength(1);
    now += 7 * 60 * 1_000;
    world.computerUse.sweepIdle();
    await vi.waitFor(() => expect(world.fakeMac.closeReceivedCount).toBe(1));
    expect(world.computerUse.sessionsForRunner(world.macId)).toEqual([]);

    // Idle expiry is verified; subsequent calls use the REPL's current clock.
    now = Date.now();
    await observeOnce();
    world.computerUse.closeForRun(run.runId);
    await fakePhone.reached("close", 2);
    expect(fakePhone.received("close")).toBe(2);
    expect(world.computerUse.sessionsForRunner(phoneId)).toEqual([]);

    const second = await world.startRun("Order lunch");
    const other = await world.gateway(second);
    await (async () => {
      const asked = json(
        await other.call("app_access_request", {
          access: "read",
          reason: "Check the lunch order.",
          computerId: phoneId,
        }),
      );
      expect(asked).not.toHaveProperty("toolRefs");
    })();
    await phoneCode(other, "await p.observe()");
    const [session] = world.computerUse.sessionsForRunner(phoneId);
    await world.platform.devices.computerAppApprovals.stopComputerUseSession({
      actorUserId: world.owner.userId,
      sessionId: session!.sessionId,
    });
    await fakePhone.reached("close", 3);
    expect(fakePhone.received("close")).toBe(3);
    expect(await phoneCode(other, "await p.observe()")).toEqual(
      refusal(`stopped-by-user: Computer use was stopped for this task on ${phone}.`),
    );
    await world.close();
  });

  it.each([
    "revoking the grant",
    "lowering the access",
    "turning the phone off",
    "uninstalling",
  ] as const)("ends the live session on %s", async (change) => {
    const world = await createWorld(database, { phone: true });
    const { fakePhone, phoneId } = phoneOf(world);
    const run = await world.startRun("Text the driver");
    const gateway = await world.gateway(run);
    await grantedPhone(world, gateway, "read-write");
    await phoneCode(gateway, "await p.observe()");
    expect(world.computerUse.sessionsForRunner(phoneId)).toHaveLength(1);
    const connection = await world.phoneConnection();

    switch (change) {
      case "revoking the grant": {
        const grant = (
          await world.persistence.listGrants({
            ownerUserId: world.owner.userId,
          })
        ).find(({ connectionId }) => connectionId === connection.id);
        await world.platform.devices.revokeGrant({
          grantId: grant!.id,
          ownerUserId: world.owner.userId,
          requestId: "revoke-phone-grant",
        });
        break;
      }
      case "lowering the access":
        await world.platform.devices.computerAppApprovals.setComputerConnection({
          access: "read",
          actorUserId: world.owner.userId,
          app: null,
          definitionId: "android-phone",

          kind: "app",
          requestId: "lower-phone",
          runnerId: phoneId,
        });
        break;
      case "turning the phone off":
        await world.platform.devices.computerAppApprovals.disconnectComputerConnection({
          connectionId: connection.id,
          ownerUserId: world.owner.userId,
          requestId: "phone-off",
        });
        break;
      case "uninstalling": {
        const installation = (await world.persistence.listInstallations()).find(
          ({ provenance }) => provenance.definitionId === "android-phone",
        );
        await world.platform.uninstallIntegration({
          actorUserId: world.owner.userId,
          installationId: installation!.id,
          requestId: "uninstall-phone",
        });
        break;
      }
    }

    expect(world.computerUse.sessionsForRunner(phoneId)).toEqual([]);
    await fakePhone.reached("close");
    expect(fakePhone.received("close")).toBe(1);
    await world.close();
  });

  it("refuses an act once the phone may only be looked at, and still lets the task let go", async () => {
    const world = await createWorld(database, { phone: true });
    const { fakePhone, phoneId } = phoneOf(world);
    const run = await world.startRun("Text the driver");
    const gateway = await world.gateway(run);
    await grantedPhone(world, gateway, "read-write");
    const actRow = (
      await world.platform.listCallableTools({
        ownerUserId: world.owner.userId,

        threadId: run.threadId,
      })
    ).find((row) => row.tool.name === "act");
    if (!actRow) throw new Error("Missing internal act authority");
    await world.platform.devices.computerAppApprovals.setComputerConnection({
      access: "read",
      actorUserId: world.owner.userId,
      app: null,
      definitionId: "android-phone",

      kind: "app",
      requestId: "lower-phone",
      runnerId: phoneId,
    });

    const lowered = (await phoneRow(gateway)).phones[0]!;
    expect(lowered).toMatchObject({ access: "read" });
    expect(lowered).not.toHaveProperty("toolRefs");
    expect(text(await phoneCode(gateway, "await p.observe()"))).toContain(`Looked at ${phone}`);
    expect(await phoneCode(gateway, 'await p.act([{ type: "wake" }])')).toEqual(
      refusal(
        `failed: ${phone} allows seeing only. Ask for read-write access to act: call app_access_request {computerId, access, reason} with access "read-write"; do not retry this call until it is fulfilled.`,
      ),
    );

    expect(fakePhone.received("act")).toBe(0);
    expect(json(await phoneCode(gateway, "return await p.release()"))).toEqual({ released: true });
    await world.close();
  });

  it("reports a dropped act or first observation as unknown, an established observation as failed, and an offline phone as offline", async () => {
    const world = await createWorld(database, { phone: true });
    const { fakePhone } = phoneOf(world);
    const run = await world.startRun("Text the driver");
    const gateway = await world.gateway(run);
    await grantedPhone(world, gateway, "read-write");
    await phoneCode(gateway, "await p.observe()");

    let release!: () => void;
    fakePhone.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const acting = phoneCode(gateway, 'await p.act([{ target: { index: 1 }, type: "tap" }])');
    await fakePhone.reached("act");
    expect(fakePhone.received("act")).toBe(1);
    fakePhone.detach();
    expect(await acting).toEqual(
      refusal(
        "outcome-unknown: That computer went offline. The actions may already have taken effect. Do not repeat them. Observe the phone before deciding the next action.",
      ),
    );
    release();
    fakePhone.gate = null;

    const offline = json(await gateway.call("computer_apps", { query: "Android phone" }));
    const blocked = offline.phones[0].blocked;
    expect(await phoneCode(gateway, "await p.observe()")).toMatchObject({
      isError: true,
      structuredContent: { error: { ...blocked, performed: [] } },
    });

    await fakePhone.attach();
    fakePhone.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observing = phoneCode(gateway, "await p.observe()");
    await fakePhone.reached("observe", 3);
    expect(fakePhone.received("observe")).toBe(3);
    fakePhone.detach();
    expect(await observing).toEqual(
      refusal(
        "outcome-unknown: That computer went offline. The actions may already have taken effect. Do not repeat them. Observe the phone before deciding the next action.",
      ),
    );
    release();
    fakePhone.gate = null;
    await fakePhone.attach();
    expect(text(await phoneCode(gateway, "await p.observe()"))).toContain(`Looked at ${phone}`);
    const held = Promise.withResolvers<void>();
    fakePhone.gate = held.promise;
    const reading = phoneCode(gateway, "await p.observe()");
    await fakePhone.reached("observe", 5);
    fakePhone.detach();
    expect(await reading).toEqual(refusal("failed: That computer went offline."));
    held.resolve();
    await world.close();
  });

  it("never asks somebody else's phone, an unknown one, a Mac without its app, or an offline phone", async () => {
    const world = await createWorld(database, { phone: true });
    const { fakePhone, phoneId } = phoneOf(world);
    const strangers = await world.addStrangersPhone("Someone else's Pixel");
    const gateway = await world.gateway(await world.startRun("Text the driver"));
    const ask = (runnerId: string) =>
      gateway.call("app_access_request", {
        access: "read",
        reason: "Look at it.",
        computerId: runnerId,
      });
    const unknown = (runnerId: string) =>
      `No phone display set up for agents has computerId ${runnerId}. Call computer_apps to list your phones and their computerIds.`;

    expect(await ask(strangers)).toEqual(toolRefusal("invalid_input", unknown(strangers)));
    const nobody = createId("runner");
    expect(await ask(nobody)).toEqual(toolRefusal("invalid_input", unknown(nobody)));
    expect(await ask(world.macId)).toEqual(
      toolRefusal(
        "invalid_input",
        `${mac} is a Mac, whose apps are asked for one at a time: call app_access_request {computerId, app, access, reason}.`,
      ),
    );
    fakePhone.detach();
    expect(await ask(phoneId)).toEqual(toolRefusal("conflict", `${phone} is offline.`));
    expect(await world.persistence.listComputerAppSetupRequests(world.owner.userId)).toEqual([]);
    await world.close();
  });

  it("lets the owner turn phone access on, widen and lower it from any client, while automatic approval stays Mac-only", async () => {
    const world = await createWorld(database, { phone: true });
    const { fakePhone, phoneId } = phoneOf(world);
    const set = (access: "read" | "read-write") =>
      world.platform.devices.computerAppApprovals.setComputerConnection({
        access,
        actorUserId: world.owner.userId,
        app: null,
        definitionId: "android-phone",

        kind: "app",
        requestId: `owner-phone-${access}`,
        runnerId: phoneId,
      });
    await set("read");
    expect(await world.phoneConnection()).toMatchObject({
      computer: { access: "read", app: null, deviceId: phoneId },
    });
    await set("read-write");
    expect(await world.phoneConnection()).toMatchObject({ computer: { access: "read-write" } });
    await set("read");
    expect(await world.phoneConnection()).toMatchObject({ computer: { access: "read" } });
    expect(fakePhone.lists).toEqual([]);
    await expect(
      world.platform.devices.computerAppApprovals.requestComputerAppSetup({
        actorUserId: world.owner.userId,
        appApproval: "automatic",
        kind: "policy",
        runnerId: phoneId,
      }),
    ).rejects.toThrow(
      "Automatic approval is only for apps on a Mac. The owner allows phone access from any Opensteer app.",
    );
    await world.close();
  });
});
