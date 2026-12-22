import {
  AgentGrantSchema,
  createId,
  DeviceIdSchema,
  type ComputerFolder,
  type DeviceId,
  type DeviceKind,
  type RunnerId,
} from "@opensteer/core";
import {
  grantAsHeld,
  type ExecutionAuthority,
  type ReachableMachineRecord,
} from "@opensteer/database";
import {
  machineAccessMaxMachines,
  MachineAccessRunMachineSchema,
  runnerCommandMaxSerializedBytes,
  type LiveMachineFacts,
} from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { computeMachineAccess } from "./machine-access-run-context.js";

const hostPublicKey =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGb1S7cXG0hsUv0pTQMiPBlAcCu4KvBvWs5R+dBDvOyW";

function machine(input: {
  readonly deviceId?: DeviceId;
  readonly deviceKind?: DeviceKind;
  readonly name: string;
  readonly runnerId?: RunnerId;
  readonly shares?: number;
}): ReachableMachineRecord {
  const runnerId = input.runnerId ?? createId("runner");
  return {
    commands: true,
    deviceId: input.deviceId ?? DeviceIdSchema.parse(runnerId),
    deviceKind: input.deviceKind ?? "computer",
    forwarding: false,
    fullDiskAccess: false,
    hostPublicKey,
    lastSeenAt: new Date("2026-09-13T10:00:00.000Z"),
    name: input.name,
    platform: "darwin",
    runnerId,
    shares: Array.from({ length: input.shares ?? 1 }, (_, index) => ({
      mode: "read" as const,
      path: `/Users/person/${"share".repeat(40)}/${index}`,
    })),
  };
}

function computeFor(
  machines: readonly ReachableMachineRecord[],
  options: {
    readonly agentHome?: ComputerFolder;
    readonly callerMachineName?: string;
    readonly callerRunnerId?: RunnerId;
    readonly connected?: (runnerId: RunnerId) => boolean;
    readonly wakes?: (runnerId: RunnerId) => boolean;
    readonly takesAsleep?: boolean;
    readonly execution?: Pick<ExecutionAuthority, "actor" | "agentConnection">;
    readonly live?: (runnerId: RunnerId) => LiveMachineFacts | undefined;
    readonly overheadBytes?: number;
  } = {},
) {
  const listReachableMachines = vi.fn(async () => machines);
  return {
    context: computeMachineAccess({
      ...(options.agentHome ? { agentHome: options.agentHome } : {}),
      callerMachineName: options.callerMachineName ?? "cloud-1",
      callerRunnerId: options.callerRunnerId ?? createId("runner"),
      callerTakesAsleep: options.takesAsleep ?? true,
      ...(options.execution ? { execution: options.execution } : {}),
      requestedBy: createId("user"),
      runners: {
        isRunnerConnected: options.connected ?? (() => true),
        ...(options.wakes ? { wakesForWork: options.wakes } : {}),
        ...(options.live ? { liveMachineFacts: options.live } : {}),
      },
      serializedCommandBytes: (access) =>
        (options.overheadBytes ?? 0) + new TextEncoder().encode(JSON.stringify(access)).byteLength,
      store: { listReachableMachines } as never,
    }),
    listReachableMachines,
  };
}

describe("machineAccess run context", () => {
  it("names each computer, allocating aliases deterministically and marking who is online", async () => {
    const offline = machine({ name: "Build Box" });
    const cloud = machine({ name: "Cloud Computer" });
    const { context } = computeFor(
      [machine({ name: "Example Mac" }), offline, cloud, machine({ name: "Example Mac" })],
      {
        connected: (runnerId) => runnerId !== offline.runnerId && runnerId !== cloud.runnerId,
        wakes: (runnerId) => runnerId === cloud.runnerId,
      },
    );

    const resolved = await context;

    expect(resolved?.callerMachineName).toBe("cloud-1");
    expect(resolved?.omittedMachines).toBe(0);
    expect(resolved?.machines.every((entry) => entry.fullDiskAccess === false)).toBe(true);
    expect(resolved?.machines.map((entry) => entry.alias).sort()).toEqual([
      "build-box",
      "cloud-computer",
      "example-mac",
      "example-mac-2",
    ]);
    expect(resolved?.machines.find((entry) => entry.runnerId === offline.runnerId)?.status).toBe(
      "offline",
    );
    // A connection starts this one, so the agent is told it is not simply gone.
    expect(resolved?.machines.find((entry) => entry.runnerId === cloud.runnerId)?.status).toBe(
      "asleep",
    );
    expect(resolved?.machines.every((entry) => entry.status === "online")).toBe(false);
  });

  it("tells a Runner that does not know the word asleep only what its strict schema takes", async () => {
    const released = MachineAccessRunMachineSchema.extend({
      status: z.enum(["online", "offline"]),
    });
    const cloud = machine({ name: "Cloud Computer" });
    const told = async (takesAsleep: boolean) =>
      (
        await computeFor([cloud], { connected: () => false, wakes: () => true, takesAsleep })
          .context
      ).machines;
    expect(released.array().parse(await told(false))).toMatchObject([{ status: "offline" }]);
    // Such a Runner would refuse the whole command, and an added field no less.
    expect(released.array().safeParse(await told(true)).success).toBe(false);
    expect(
      released.array().safeParse((await told(false)).map((entry) => ({ ...entry, asleep: true })))
        .success,
    ).toBe(false);
  });

  it("lists at most the machine cap and counts the rest, choosing by name", async () => {
    // Enrolled in the opposite order from their names, so a selection that read
    // ids would keep a different set entirely.
    const machines = Array.from({ length: machineAccessMaxMachines + 5 }, (_, index) =>
      machine({
        name: `box-${(machineAccessMaxMachines + 4 - index).toString().padStart(2, "0")}`,
      }),
    );

    const resolved = await computeFor(machines).context;

    expect(resolved?.machines).toHaveLength(machineAccessMaxMachines);
    expect(resolved?.omittedMachines).toBe(5);
    expect(resolved?.machines.map((entry) => entry.name)).toEqual(
      Array.from(
        { length: machineAccessMaxMachines },
        (_, index) => `box-${index.toString().padStart(2, "0")}`,
      ),
    );
  });

  it("drops whole computers until the Run command itself fits, and counts those too", async () => {
    // The Thread history this command already carries leaves room for only a
    // few machines, so the list yields rather than the command overflowing.
    const machines = Array.from({ length: 12 }, (_, index) =>
      machine({ name: `box-${index}`, shares: 30 }),
    );
    const perMachineBytes = new TextEncoder().encode(
      JSON.stringify({ callerMachineName: "cloud-1", machines: [machines[0]], omittedMachines: 0 }),
    ).byteLength;

    const resolved = await computeFor(machines, {
      overheadBytes: runnerCommandMaxSerializedBytes - perMachineBytes * 4,
    }).context;

    expect(resolved).not.toBeNull();
    expect(resolved && resolved.machines.length).toBeLessThan(12);
    expect(resolved && resolved.machines.length + resolved.omittedMachines).toBe(12);
  });
  it.each(["Alex's Mac", "Linux cloud Runner"])(
    "preserves %s when the command has room only for the named context",
    async (callerMachineName) => {
      const minimal = { callerMachineName, machines: [], omittedMachines: 1 };
      const overheadBytes =
        runnerCommandMaxSerializedBytes - Buffer.byteLength(JSON.stringify(minimal), "utf8");
      const resolved = await computeFor([machine({ name: "Other Mac" })], {
        callerMachineName,
        overheadBytes,
      }).context;
      expect(resolved).toEqual(minimal);
      expect(overheadBytes + Buffer.byteLength(JSON.stringify(resolved), "utf8")).toBe(
        runnerCommandMaxSerializedBytes,
      );
    },
  );

  it("populates live facts, marks the Home computer with its Agent home path, and sets callerIsHome when away", async () => {
    const homeRunnerId = createId("runner");
    const laptopRunnerId = createId("runner");
    const homeFacts: LiveMachineFacts = {
      cpuCount: 16,
      memoryAvailableBytes: 41 * 1024 ** 3,
      memoryTotalBytes: 64 * 1024 ** 3,
      power: { source: "ac" },
      runningTasks: 2,
    };
    const laptopFacts: LiveMachineFacts = {
      cpuCount: 10,
      memoryAvailableBytes: 12 * 1024 ** 3,
      memoryTotalBytes: 24 * 1024 ** 3,
      power: { batteryPercent: 38, source: "battery" },
      runningTasks: 1,
    };
    const resolved = await computeFor(
      [
        machine({ deviceKind: "home", name: "Home Mac", runnerId: homeRunnerId }),
        machine({ name: "Build Box" }),
      ],
      {
        agentHome: { computerId: homeRunnerId, path: "/Users/person/Opensteer" },
        callerMachineName: "Laptop",
        callerRunnerId: laptopRunnerId,
        live: (id) =>
          id === homeRunnerId ? homeFacts : id === laptopRunnerId ? laptopFacts : undefined,
      },
    ).context;

    expect(resolved.callerIsHome).toBe(false);
    expect(resolved.live).toEqual(laptopFacts);
    expect(resolved.machines[0]).toMatchObject({
      agentHomePath: "/Users/person/Opensteer",
      alias: "home-mac",
      home: true,
      live: homeFacts,
    });
    expect(resolved.machines[1]?.home).toBeUndefined();
    expect(resolved.machines[1]?.agentHomePath).toBeUndefined();
    expect(resolved.machines[1]?.live).toBeUndefined();

    // A Run on the Home omits callerIsHome (default on Home).
    const onHome = await computeFor([machine({ name: "Build Box" })], {
      agentHome: { computerId: homeRunnerId, path: "/Users/person/Opensteer" },
      callerMachineName: "Home Mac",
      callerRunnerId: homeRunnerId,
    }).context;
    expect(onHome.callerIsHome).toBeUndefined();
  });

  it("keeps the same computers whatever the live facts say, leaving the facts out when they do not fit", async () => {
    const machines = Array.from({ length: 12 }, (_, index) =>
      machine({ name: `box-${index}`, shares: 30 }),
    );
    const facts: LiveMachineFacts = {
      cpuCount: 65_536,
      loadAverage1m: 999_999.5,
      memoryAvailableBytes: 2 ** 50,
      memoryTotalBytes: 2 ** 50,
      power: { batteryPercent: 100, source: "battery" },
      runningTasks: 1_000_000,
    };
    const perMachineBytes = new TextEncoder().encode(
      JSON.stringify({ callerMachineName: "cloud-1", machines: [machines[0]], omittedMachines: 0 }),
    ).byteLength;
    // Room for exactly the computers that fit without facts, and not a byte more.
    const bare = await computeFor(machines, {
      overheadBytes: runnerCommandMaxSerializedBytes - perMachineBytes * 4,
    }).context;
    const overheadBytes =
      runnerCommandMaxSerializedBytes - Buffer.byteLength(JSON.stringify(bare), "utf8");
    const tight = await computeFor(machines, { live: () => facts, overheadBytes }).context;
    expect(tight.machines.map((entry) => entry.runnerId)).toEqual(
      bare.machines.map((entry) => entry.runnerId),
    );
    expect(tight.live).toBeUndefined();
    expect(tight.machines.every((entry) => entry.live === undefined)).toBe(true);
    // With room to spare, the same computers as without facts carry their facts.
    const roomyBare = await computeFor(machines, { overheadBytes: overheadBytes - 10_000 }).context;
    const roomy = await computeFor(machines, {
      live: () => facts,
      overheadBytes: overheadBytes - 10_000,
    }).context;
    expect(roomy.machines.map((entry) => entry.runnerId)).toEqual(
      roomyBare.machines.map((entry) => entry.runnerId),
    );
    expect(roomy.live).toEqual(facts);
    expect(roomy.machines.every((entry) => entry.live !== undefined)).toBe(true);
  });

  it("filters a selected grant's machine list to computers whose shell it holds and never includes Home", async () => {
    const home = machine({ deviceKind: "home", name: "Home Mac" });
    const granted = machine({ name: "Workstation" });
    const unheld = machine({ name: "Other Mac" });
    const heldGrant = grantAsHeld(
      AgentGrantSchema.parse({
        scope: "selected",
        tasks: true,
        resources: [
          { kind: "device", deviceId: home.deviceId },
          { kind: "device", deviceId: granted.deviceId },
        ],
      }),
      { devices: [home.deviceId, granted.deviceId], homes: [home.deviceId], resources: [] },
    );
    const execution: Pick<ExecutionAuthority, "actor" | "agentConnection"> = {
      actor: "agent",
      agentConnection: {
        agentConnectionId: "conn-test-1",
        accessMode: "full-access",
        grant: heldGrant,
        grantRevision: 1,
        bridgeAccountId: null,
        bridgeSenders: null,
        directOperations: true,
        consentVersion: 2,
      } as unknown as NonNullable<ExecutionAuthority["agentConnection"]>,
    };
    const resolved = await computeFor([home, granted, unheld], { execution }).context;
    expect(resolved.machines.map((entry) => entry.runnerId)).toEqual([granted.runnerId]);

    // A selected grant holding no devices gets an empty machine list.
    const emptyGrant = AgentGrantSchema.parse({ scope: "selected", tasks: true, resources: [] });
    const none = await computeFor([home, granted, unheld], {
      execution: {
        actor: "agent",
        agentConnection: { ...execution.agentConnection!, grant: emptyGrant },
      },
    }).context;
    expect(none.machines).toEqual([]);
  });
});
