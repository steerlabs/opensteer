import { createId, HarnessIdSchema, type RunnerId } from "@opensteer/core";
import {
  runnerPlannedStopCapability,
  runnerPowerStateCapability,
  runnerUpdateStopCapability,
  type HostToRunnerMessage,
  type RunnerStopping,
  type RunnerConnectionFence,
} from "@opensteer/protocol";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  RunnerRegistry,
  runnerMaxAsleepDurationMs,
  type RunnerIdentity,
  type RunnerPeer,
} from "./index.js";

class MemoryPeer implements RunnerPeer {
  readonly id: string;
  readonly sent: HostToRunnerMessage[] = [];
  closed: { readonly code: number; readonly reason: string } | undefined;

  constructor(id: string) {
    this.id = id;
  }

  async send(message: HostToRunnerMessage): Promise<void> {
    this.sent.push(message);
  }

  close(code: number, reason: string): void {
    this.closed = { code, reason };
  }
}

function makeIdentity(
  runnerId: RunnerId,
  generation: number,
  options: {
    readonly powerCapable?: boolean;
    readonly plannedStopCapable?: boolean;
    readonly cloud?: boolean;
    readonly agents?: RunnerIdentity["modules"]["agents"];
  } = {},
): RunnerIdentity {
  const connectionId = `rcn_${randomUUID()}` as RunnerConnectionFence["connectionId"];
  const connectionLeaseId = `rls_${randomUUID()}` as RunnerConnectionFence["connectionLeaseId"];
  const bootId = `rbt_${randomUUID()}` as RunnerConnectionFence["bootId"];
  const fence: RunnerConnectionFence = {
    bootId,
    connectionGeneration: generation,
    connectionId,
    connectionLeaseId,
    runnerId,
  };
  return {
    allowedModules: ["browser", "integrations"],
    bootId,
    capabilities: [
      ...(options.powerCapable === false ? [] : [runnerPowerStateCapability]),
      ...(options.plannedStopCapable
        ? [runnerPlannedStopCapability, runnerUpdateStopCapability]
        : []),
    ],
    connectionGeneration: generation,
    connectionId,
    connectionLeaseId,
    device: options.cloud
      ? { form: "server", platform: "linux" }
      : { app: "opensteer", form: "laptop", platform: "macos" },
    environmentIds: options.agents?.environmentIds ?? [],
    fence,
    modules: options.agents ? { agents: options.agents } : {},
    name: "Studio MacBook",
    personalRemoteAccessGeneration: null,
    runnerId,
    runnerKind: "local",
    runtimeVersion: "0.0.0",
  };
}

describe("RunnerRegistry asleep state machine", () => {
  it("marks a disconnected Runner asleep after runner.power.sleeping, clears on reconnect, and enforces the bound", async () => {
    let clock = Date.parse("2026-04-12T10:00:00.000Z");
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvent: async (_identity, event) => event.ordinal,
      },
      now: () => clock,
    });
    const runnerId = createId("runner");
    const peer1 = new MemoryPeer("peer-1");
    const identity1 = makeIdentity(runnerId, 1);

    try {
      await registry.register(identity1, peer1);
      expect(registry.isRunnerConnected(runnerId)).toBe(true);
      expect(registry.asleepSince(runnerId)).toBeNull();

      clock += 60_000;
      const sleepAt = clock;
      await registry.handle(peer1, {
        ...identity1.fence,
        type: "runner.power.sleeping",
      });
      // Still online until the connection actually drops.
      expect(registry.isRunnerConnected(runnerId)).toBe(true);
      expect(registry.asleepSince(runnerId)).toBeNull();

      clock += 1_000;
      registry.disconnect(peer1);
      expect(registry.isRunnerConnected(runnerId)).toBe(false);
      expect(registry.asleepSince(runnerId)?.toISOString()).toBe(new Date(sleepAt).toISOString());
      expect(registry.isRunnerAsleep(runnerId)).toBe(true);
      expect(registry.asleepSince(runnerId, 1)).not.toBeNull();
      expect(registry.asleepSince(runnerId, 2)).toBeNull();

      // Stays asleep right up to the bound, then falls back to offline.
      clock = sleepAt + runnerMaxAsleepDurationMs - 1;
      expect(registry.isRunnerAsleep(runnerId)).toBe(true);
      clock = sleepAt + runnerMaxAsleepDurationMs;
      expect(registry.asleepSince(runnerId)).toBeNull();
      expect(registry.isRunnerAsleep(runnerId)).toBe(false);

      // Reconnecting clears asleep immediately.
      const peer2 = new MemoryPeer("peer-2");
      const identity2 = makeIdentity(runnerId, 2);
      await registry.register(identity2, peer2);
      await registry.handle(peer2, {
        ...identity2.fence,
        type: "runner.power.sleeping",
      });
      registry.disconnect(peer2);
      expect(registry.isRunnerAsleep(runnerId)).toBe(true);

      const peer3 = new MemoryPeer("peer-3");
      const identity3 = makeIdentity(runnerId, 3);
      await registry.register(identity3, peer3);
      expect(registry.isRunnerConnected(runnerId)).toBe(true);
      expect(registry.asleepSince(runnerId)).toBeNull();
    } finally {
      await registry.close();
    }
  });

  it("takes work for a sleeping Cloud Computer for as long as it sleeps, and for no sleeping Mac", async () => {
    let clock = Date.parse("2026-04-12T10:00:00.000Z");
    const newRegistry = () =>
      new RunnerRegistry({
        hooks: {
          authorize: async () => undefined,
          onEvent: async (_identity, event) => event.ordinal,
        },
        mayWake: () => mayWake,
        now: () => clock,
      });
    let mayWake = true;
    const registry = newRegistry();
    const restarted = newRegistry();
    const engine = HarnessIdSchema.parse("codex");
    const computer = () => ({
      id: createId("runner"),
      agents: {
        environmentIds: [createId("environment")],
        harnessDrivers: [
          {
            driverKind: engine,
            accessModes: ["approval-required" as const],
            readiness: "configured" as const,
            sources: [],
          },
        ],
      },
    });
    const [cloudComputer, macComputer] = [computer(), computer()];
    const [cloud, mac] = [cloudComputer.id, macComputer.id];
    /** Whether the Home takes a task for the computer now, and as what. */
    const offers = (home: RunnerRegistry, { agents }: typeof cloudComputer) => {
      const environment = agents.environmentIds[0]!;
      return {
        takesWork: home.takesWork(environment),
        engine: home.canRunHarness(environment, engine),
        otherEngine: home.canRunHarness(environment, HarnessIdSchema.parse("claude")),
        modes: home.harnessAccessModes(environment, engine),
      };
    };
    const everything = {
      takesWork: true,
      engine: true,
      otherEngine: false,
      modes: ["approval-required"],
    };
    const nothing = { takesWork: false, engine: false, otherEngine: false, modes: undefined };
    const sleep = async (from: typeof cloudComputer, options: { cloud: boolean }) => {
      const { id, agents } = from;
      const identity = makeIdentity(id, 1, { ...options, agents });
      const peer = new MemoryPeer(id);
      await registry.register(identity, peer);
      expect(offers(registry, from)).toEqual(everything);
      expect(registry.wakesForWork(id)).toBe(false);
      await registry.handle(peer, { ...identity.fence, type: "runner.power.sleeping" });
      expect(registry.wakesForWork(id)).toBe(false);
      registry.disconnect(peer);
    };
    try {
      const asleepSince = new Date(clock);
      const asleep = ({ id, agents }: typeof cloudComputer) => ({
        runnerId: id,
        generation: 1,
        asleepSince,
        agents,
      });
      await sleep(cloudComputer, { cloud: true });
      await sleep(macComputer, { cloud: false });
      restarted.seedPersistedSleep([
        { ...asleep(cloudComputer), platform: "linux" },
        { ...asleep(macComputer), platform: "macos" },
      ]);
      for (const home of [registry, restarted]) {
        expect(home.wakesForWork(cloud)).toBe(true);
        expect(offers(home, cloudComputer)).toEqual(everything);
        expect(home.isRunnerAsleep(mac)).toBe(true);
        expect(home.wakesForWork(mac)).toBe(false);
        expect(offers(home, macComputer)).toEqual(nothing);
        // One that would be turned away is offered nothing it could never do.
        mayWake = false;
        expect(home.isRunnerAsleep(cloud)).toBe(true);
        expect(offers(home, cloudComputer)).toEqual(nothing);
        mayWake = true;
      }

      clock += 5 * runnerMaxAsleepDurationMs;
      // A Home that restarts after a month still knows the one it can wake.
      const later = newRegistry();
      later.seedPersistedSleep([
        { ...asleep(cloudComputer), platform: "linux" },
        { ...asleep(macComputer), platform: "macos" },
      ]);
      for (const home of [registry, restarted, later]) {
        expect(home.wakesForWork(cloud)).toBe(true);
        expect(offers(home, cloudComputer)).toEqual(everything);
        expect(home.isRunnerAsleep(mac)).toBe(false);
      }

      // Its memory could not be woken. That is news once, and never of a Mac.
      expect(later.startsAnew(cloud)).toBe(false);
      expect(later.wakeStartsAnew()).toBe(true);
      expect(later.wakeStartsAnew()).toBe(false);
      expect(later.startsAnew(cloud)).toBe(true);
      expect(later.startsAnew(mac)).toBe(false);

      // The person shut it down while it slept: it is off, and takes no work.
      expect(later.wakeRefused()).toEqual([{ runnerId: cloud, generation: 1 }]);
      expect(later.wakeRefused()).toEqual([]);
      expect(later.isRunnerAsleep(cloud)).toBe(false);
      expect(offers(later, cloudComputer)).toEqual(nothing);
      await later.close();

      // Account may still refuse the sleep: the Runner is back at once, awake.
      await registry.register(makeIdentity(cloud, 2, { cloud: true }), new MemoryPeer("back"));
      expect(registry.isRunnerAsleep(cloud)).toBe(false);
      expect(registry.wakesForWork(cloud)).toBe(false);
    } finally {
      await registry.close();
      await restarted.close();
    }
  });

  it("does not carry a notice onto a replacement or a Host-directed disconnect", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvent: async (_identity, event) => event.ordinal,
      },
    });
    const id = createId("runner");
    const first = new MemoryPeer("first");
    const replacement = new MemoryPeer("replacement");
    const firstIdentity = makeIdentity(id, 1);
    const replacementIdentity = makeIdentity(id, 2);
    try {
      await registry.register(firstIdentity, first);
      await registry.handle(first, { ...firstIdentity.fence, type: "runner.power.sleeping" });
      await registry.register(replacementIdentity, replacement);
      registry.disconnect(first);
      expect(registry.isRunnerConnected(id)).toBe(true);
      registry.disconnect(replacement);
      expect(registry.asleepSince(id)).toBeNull();

      const forced = new MemoryPeer("forced");
      const forcedIdentity = makeIdentity(id, 3);
      await registry.register(forcedIdentity, forced);
      await registry.handle(forced, { ...forcedIdentity.fence, type: "runner.power.sleeping" });
      await registry.disconnectConnection(forcedIdentity, {
        code: 1001,
        reason: "Remote access ended",
      });
      expect(registry.asleepSince(id)).toBeNull();
    } finally {
      await registry.close();
    }
  });

  it("stops reporting sleep when the Home starts shutting down", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvent: async (_identity, event) => event.ordinal,
      },
    });
    const id = createId("runner");
    const peer = new MemoryPeer("sleeping");
    const identity = makeIdentity(id, 1);
    try {
      await registry.register(identity, peer);
      await registry.handle(peer, { ...identity.fence, type: "runner.power.sleeping" });
      registry.disconnect(peer);
      expect(registry.isRunnerAsleep(id)).toBe(true);
      const closing = registry.close();
      expect(registry.isRunnerAsleep(id)).toBe(false);
      await closing;
    } finally {
      await registry.close();
    }
  });

  it("treats unexpected disconnects and non-capable Runners as offline, clears on revoke, and cancels on later heartbeats", async () => {
    let clock = Date.parse("2026-04-12T10:00:00.000Z");
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvent: async (_identity, event) => event.ordinal,
      },
      now: () => clock,
    });

    try {
      // 1. Disconnect without sleep signal -> offline, not asleep.
      const unexpectedId = createId("runner");
      const unexpectedPeer = new MemoryPeer("unexpected");
      await registry.register(makeIdentity(unexpectedId, 1), unexpectedPeer);
      registry.disconnect(unexpectedPeer);
      expect(registry.asleepSince(unexpectedId)).toBeNull();

      // 2. Older / Linux Runner without capability -> sleep frame ignored -> offline.
      const legacyId = createId("runner");
      const legacyPeer = new MemoryPeer("legacy");
      const legacyIdentity = makeIdentity(legacyId, 1, { powerCapable: false });
      await registry.register(legacyIdentity, legacyPeer);
      await registry.handle(legacyPeer, {
        ...legacyIdentity.fence,
        type: "runner.power.sleeping",
      });
      registry.disconnect(legacyPeer);
      expect(registry.asleepSince(legacyId)).toBeNull();

      // 3. Sleep signal followed by a later heartbeat (>5s) cancels sleep so a later drop is offline.
      const stayedAwakeId = createId("runner");
      const stayedAwakePeer = new MemoryPeer("stayed-awake");
      const stayedAwakeIdentity = makeIdentity(stayedAwakeId, 1);
      await registry.register(stayedAwakeIdentity, stayedAwakePeer);
      await registry.handle(stayedAwakePeer, {
        ...stayedAwakeIdentity.fence,
        type: "runner.power.sleeping",
      });
      clock += 10_000;
      await registry.handle(stayedAwakePeer, {
        ...stayedAwakeIdentity.fence,
        activeRunIds: [],
        activeTriggerOccurrenceIds: [],
        activeWatchActivationIds: [],
        sentAt: new Date(clock).toISOString(),
        type: "runner.heartbeat",
      });
      registry.disconnect(stayedAwakePeer);
      expect(registry.asleepSince(stayedAwakeId)).toBeNull();

      // 4. Removal clears asleep even when already disconnected.
      const removedId = createId("runner");
      const removedPeer = new MemoryPeer("removed");
      const removedIdentity = makeIdentity(removedId, 1);
      await registry.register(removedIdentity, removedPeer);
      await registry.handle(removedPeer, {
        ...removedIdentity.fence,
        type: "runner.power.sleeping",
      });
      registry.disconnect(removedPeer);
      expect(registry.isRunnerAsleep(removedId)).toBe(true);
      await registry.revoke(removedId);
      expect(registry.isRunnerAsleep(removedId)).toBe(false);
    } finally {
      await registry.close();
    }
  });
});

describe("RunnerRegistry planned stops", () => {
  it("records runner.stopping only from a Runner that advertised it, then answers", async () => {
    const recorded: RunnerIdentity[] = [];
    let update = false;
    let answeredBeforeRecord = false;
    let capablePeer!: MemoryPeer;
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvent: async (_identity, event) => event.ordinal,
        onPlannedStop: async (identity, updating) => {
          update = updating;
          answeredBeforeRecord = capablePeer.sent.some(
            (message) => message.type === "host.stopping.recorded",
          );
          recorded.push(identity);
        },
      },
    });
    try {
      const capable = makeIdentity(createId("runner"), 1, { plannedStopCapable: true });
      capablePeer = new MemoryPeer("capable");
      await registry.register(capable, capablePeer);
      expect(capablePeer.sent.find((message) => message.type === "host.welcome")).toMatchObject({
        acceptsPlannedStop: true,
        acceptsUpdateStop: true,
      });
      const requestId = randomUUID() as RunnerStopping["requestId"];
      await registry.handle(capablePeer, {
        ...capable.fence,
        requestId,
        type: "runner.stopping",
        updating: true,
      });
      expect(update).toBe(true);
      expect(recorded).toEqual([capable]);
      // The Runner hears back only once the stop is recorded.
      expect(answeredBeforeRecord).toBe(false);
      expect(capablePeer.sent.at(-1)).toEqual({
        ...capable.fence,
        requestId,
        type: "host.stopping.recorded",
      });

      // An older Runner is neither told nor believed.
      const legacy = makeIdentity(createId("runner"), 1);
      const legacyPeer = new MemoryPeer("legacy");
      await registry.register(legacy, legacyPeer);
      expect(legacyPeer.sent.find((message) => message.type === "host.welcome")).not.toHaveProperty(
        "acceptsPlannedStop",
      );
      const sentBefore = legacyPeer.sent.length;
      await registry.handle(legacyPeer, {
        ...legacy.fence,
        requestId: randomUUID() as RunnerStopping["requestId"],
        type: "runner.stopping",
      });
      expect(recorded).toEqual([capable]);
      expect(legacyPeer.sent).toHaveLength(sentBefore);
    } finally {
      await registry.close();
    }
  });

  it("still answers when the record fails, so the Runner goes on stopping", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvent: async (_identity, event) => event.ordinal,
        onPlannedStop: async () => {
          throw new Error("The database is unavailable");
        },
      },
    });
    try {
      const identity = makeIdentity(createId("runner"), 1, { plannedStopCapable: true });
      const peer = new MemoryPeer("capable");
      await registry.register(identity, peer);
      const requestId = randomUUID() as RunnerStopping["requestId"];
      await registry.handle(peer, { ...identity.fence, requestId, type: "runner.stopping" });
      expect(peer.sent.at(-1)).toEqual({
        ...identity.fence,
        requestId,
        type: "host.stopping.recorded",
      });
    } finally {
      await registry.close();
    }
  });
});
