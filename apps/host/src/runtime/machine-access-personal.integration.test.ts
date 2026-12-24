import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  RunnerBootIdSchema,
  RunnerDescriptorSchema,
  type MachineAccessPolicy,
} from "@opensteer/protocol";
import { RunnerRegistry, type RunnerIdentity } from "@opensteer/orchestration";
import { authorizeRunnerRegistration, confirmRunnerRegistration } from "./runtime.js";
import {
  activeSessionId,
  configurePersonalRemoteAccess,
  createMachineAccessDatabase,
  enrollmentToken,
  resetMachineAccessDatabase,
  runShim,
  shellSessionRows,
  startShellAccessScenario,
  startShim,
  waitForCondition,
  type ShellAccessScenario,
} from "./machine-access-protocol.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";

/**
 * What a Personal Deployment does with a computer that is not the one it runs
 * on: it admits the person's computers and phones, only while there is a route for them to
 * arrive on, and it takes their connections away the moment that route changes.
 */
const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = baseDatabaseUrl ? describe : describe.skip;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>> | undefined;
let databaseUrl = "postgres://unconfigured";
process.env.SHELL = "/bin/sh";

const openPolicy: MachineAccessPolicy = {
  commands: true,
  forwarding: false,
  reach: "owner",
  shares: [],
};

integration("Personal computer membership", () => {
  beforeAll(async () => {
    database = await createMachineAccessDatabase(baseDatabaseUrl ?? "");
    databaseUrl = database.url;
  }, 120_000);

  afterAll(async () => {
    await database?.drop();
    database = undefined;
  }, 120_000);

  let scenario: ShellAccessScenario | undefined;
  let serverScenario: ShellAccessScenario | undefined;

  beforeEach(async () => {
    await resetMachineAccessDatabase(databaseUrl);
  });

  afterEach(async () => {
    await scenario?.close();
    scenario = undefined;
    await serverScenario?.close();
    serverScenario = undefined;
  }, 60_000);

  it("ends the reachable computer's sessions and drops it when remote access changes", async () => {
    scenario = await startShellAccessScenario(databaseUrl, { policy: openPolicy });
    const { alias, caller, host, launch, target } = scenario;
    const long = startShim(launch, "ssh", [alias, "sleep 60"]);
    const sessionId = await activeSessionId(host, target.runnerId);

    const configured = await configurePersonalRemoteAccess(host, {
      schemaVersion: 1,
      mode: "off",
      routeOrigin: null,
    });
    expect(configured).toMatchObject({ mode: "off" });

    const started = Date.now();
    const exited = await long.exited;
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(exited.code).not.toBe(0);
    // The route those bytes travelled is gone, so the session ended as the
    // disconnection it is — not as a revocation and not as a policy change.
    await waitForCondition(async () =>
      (await shellSessionRows(host)).every((row) => row.state === "ended"),
    );
    expect((await shellSessionRows(host)).map((row) => [row.id, row.endReason])).toEqual([
      [sessionId, "machine-disconnected"],
    ]);

    const machines = await waitForMachines(host, (rows) =>
      rows.some((machine) => machine.id === target.runnerId && machine.status === "offline"),
    );
    // Nothing was revoked: the computer is still a member, merely offline. The
    // computer the Deployment runs on never travelled that route and stays.
    expect(machines.find((machine) => machine.id === target.runnerId)).toMatchObject({
      allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
      status: "offline",
    });
    expect(machines.find((machine) => machine.id === caller.runnerId)).toMatchObject({
      status: "online",
    });
    expect(
      await host.store.database
        .selectFrom("runners")
        .select(["revokedAt"])
        .where("id", "=", target.runnerId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ revokedAt: null });

    // It is refused while the route is off, on the credential it kept: sent
    // away with the same "going away" code the sweep used, and told what to do
    // about it rather than that it did something wrong.
    await expect(target.reconnect()).rejects.toThrow(
      "socket closed with 1001: Turn on remote access on this computer to connect other computers.",
    );

    // And it comes back by itself once there is a route again.
    await configurePersonalRemoteAccess(host, {
      schemaVersion: 1,
      mode: "private",
      routeOrigin: "https://personal.machine-access.test",
    });
    await target.reconnect();
    await waitForMachines(host, (rows) =>
      rows.some((machine) => machine.id === target.runnerId && machine.status === "online"),
    );
    expect(await runShim(launch, "ssh", [alias, "echo back"])).toMatchObject({
      code: 0,
      stdout: "back\n",
    });
  }, 240_000);

  it("refuses a computer admitted an instant before remote access changed", async () => {
    scenario = await startShellAccessScenario(databaseUrl, { policy: openPolicy });
    const { host, target } = scenario;
    // Out of the way, so the admission below is the only thing holding this
    // computer's connection fence.
    await target.disconnect();
    await waitForMachines(host, (rows) =>
      rows.some((machine) => machine.id === target.runnerId && machine.status === "offline"),
    );
    const sessionsBefore = (await shellSessionRows(host)).length;

    // The step the Host takes between an identity proof and registration. It
    // commits against the route that exists right now, which is the whole
    // reason it has to say which route that was.
    const admitted = await host.store.authenticateRunnerConnection(
      RunnerDescriptorSchema.parse({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        capabilities: [],
        modules: { shell: { hostPublicKey: target.hostPublicKey, platform: "darwin" } },
        name: target.name,
        runnerId: target.runnerId,
        runnerKind: "local",
        runtimeVersion: "integration",
      }),
    );
    const identity = {
      allowedModules: admitted.allowedModules,
      connectionGeneration: admitted.connectionGeneration,
      environmentIds: admitted.environmentIds,
      personalRemoteAccessGeneration: admitted.personalRemoteAccessGeneration,
      runnerId: admitted.runnerId,
      runnerKind: admitted.runnerKind,
    };
    expect(admitted.personalRemoteAccessGeneration).toEqual(expect.any(Number));
    // Nothing has moved yet, so this connection would become a computer.
    await expect(authorizeRunnerRegistration(host.store, identity)).resolves.toBeUndefined();

    // Remote access changes. Its sweep runs against the registry and finds
    // nothing to drop, because this connection is not registered yet — that is
    // exactly the window.
    const reconfigured = await configurePersonalRemoteAccess(host, {
      schemaVersion: 1,
      mode: "off",
      routeOrigin: null,
    });
    expect(reconfigured.generation).not.toBe(admitted.personalRemoteAccessGeneration);

    await expect(authorizeRunnerRegistration(host.store, identity)).rejects.toMatchObject({
      code: "forbidden",
      message: "Turn on remote access on this computer to connect other computers.",
      reason: "personal-remote-access-off",
    });
    // It never became a computer, so there is nothing to open a session on and
    // the identity is untouched.
    expect(await shellSessionRows(host)).toHaveLength(sessionsBefore);
    expect(
      await host.store.database
        .selectFrom("runners")
        .select("revokedAt")
        .where("id", "=", target.runnerId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ revokedAt: null });
  }, 180_000);

  it("refuses a computer whose route changed while it was being registered", async () => {
    scenario = await startShellAccessScenario(databaseUrl, { policy: openPolicy });
    const { host, target } = scenario;
    await target.disconnect();
    await waitForMachines(host, (rows) =>
      rows.some((machine) => machine.id === target.runnerId && machine.status === "offline"),
    );
    const sessionsBefore = (await shellSessionRows(host)).length;

    const admitted = await host.store.authenticateRunnerConnection(
      RunnerDescriptorSchema.parse({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        capabilities: [],
        modules: { shell: { hostPublicKey: target.hostPublicKey, platform: "darwin" } },
        name: target.name,
        runnerId: target.runnerId,
        runnerKind: "local",
        runtimeVersion: "integration",
      }),
    );
    const identity = {
      ...RunnerDescriptorSchema.parse({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        capabilities: [],
        modules: { shell: { hostPublicKey: target.hostPublicKey, platform: "darwin" } },
        name: target.name,
        runnerId: target.runnerId,
        runnerKind: "local",
        runtimeVersion: "integration",
      }),
      allowedModules: admitted.allowedModules,
      connectionGeneration: admitted.connectionGeneration,
      connectionId: `rcn_${randomUUID()}`,
      connectionLeaseId: `rls_${randomUUID()}`,
      environmentIds: admitted.environmentIds,
      personalRemoteAccessGeneration: admitted.personalRemoteAccessGeneration,
    } as never as RunnerIdentity;
    const fenced: RunnerIdentity = { ...identity, fence: { ...identity } };

    // The interleaving the post-insert read exists for, forced through the one
    // seam that sits between the two: `authorize` has passed, and the settings
    // change lands before the registry holds this connection — so its sweep,
    // which runs against the Host's own registry, finds nothing to sweep.
    let bumped = false;
    let survived: boolean | undefined;
    const registry: RunnerRegistry = new RunnerRegistry({
      hooks: {
        authorize: async (candidate) => {
          await authorizeRunnerRegistration(host.store, candidate);
          if (bumped) return;
          bumped = true;
          await configurePersonalRemoteAccess(host, {
            schemaVersion: 1,
            mode: "off",
            routeOrigin: null,
          });
        },
        onEvent: async () => 0,
        onRegistered: async (candidate) => {
          survived = await confirmRunnerRegistration(host.store, registry, candidate);
        },
      },
    });
    const peer = {
      id: "refused-peer",
      close: (code: number, reason: string) => {
        closed = { code, reason };
      },
      send: async () => undefined,
    };
    let closed: { code: number; reason: string } | undefined;

    // The first half of the fence still passes: at that moment nothing had moved.
    await registry.register(fenced, peer);
    await waitForCondition(async () => survived !== undefined);

    expect(survived).toBe(false);
    expect(closed).toEqual({
      code: 1001,
      reason: "Turn on remote access on this computer to connect other computers.",
    });
    expect(registry.isRunnerConnected(target.runnerId)).toBe(false);
    // It never became a computer, so there is nothing to open a session on.
    expect(await shellSessionRows(host)).toHaveLength(sessionsBefore);
    await registry.close();
  }, 180_000);

  it("lists each computer with what the person chose for it", async () => {
    scenario = await startShellAccessScenario(databaseUrl, { policy: openPolicy });
    const { host } = scenario;
    const [listed] = (await machineRows(host)).filter(({ access }) => access);
    for (const access of ["allow", "ask"] as const) {
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "access.set",
          idempotencyKey: `choose-${access}`,
          change: { kind: "device", deviceId: listed!.id, access },
        } as never,
        { headers: host.ownerHeaders },
      );
      const now = (await machineRows(host)).find(({ id }) => id === listed!.id);
      expect(now?.access?.preset).toBe(access);
    }
  }, 180_000);

  it("issues a Personal computer enrollment that runs tasks, whatever its app asked for", async () => {
    scenario = await startShellAccessScenario(databaseUrl, { policy: openPolicy });
    const { host } = scenario;

    // A computer the person connects runs tasks: asking for agents is honoured...
    await expect(
      enrollmentToken(host, {
        allowedModules: ["agents"],
        idempotencyKey: "personal-agents",
        name: "Another Mac",
      }),
    ).resolves.toEqual(expect.any(String));
    // ...and so is asking for reach only: both hold the one computer grant.
    await expect(
      enrollmentToken(host, {
        allowedModules: ["shell"],
        idempotencyKey: "personal-shell",
        name: "Another Mac",
      }),
    ).resolves.toEqual(expect.any(String));
    const granted = await host.store.database
      .selectFrom("runnerEnrollments")
      .select(["idempotencyKey", "allowedModules"])
      .where("idempotencyKey", "in", ["personal-agents", "personal-shell"])
      .orderBy("idempotencyKey")
      .execute();
    expect(granted.map(({ allowedModules }) => [...allowedModules].sort())).toEqual([
      ["agents", "browser", "integrations", "messaging", "shell"],
      ["agents", "browser", "integrations", "messaging", "shell"],
    ]);
  }, 180_000);
});

type MachineRows = Awaited<ReturnType<typeof machineRows>>;

function machineRows(host: ShellAccessScenario["host"]) {
  return testRpcData(host.origin, "machines.list", {}, { headers: host.ownerHeaders }).then(
    (inventory) => inventory.machines,
  );
}

async function waitForMachines(
  host: ShellAccessScenario["host"],
  ready: (machines: MachineRows) => boolean,
): Promise<MachineRows> {
  let latest = await machineRows(host);
  await waitForCondition(async () => {
    latest = await machineRows(host);
    return ready(latest);
  });
  return latest;
}
