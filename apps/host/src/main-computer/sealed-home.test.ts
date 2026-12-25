import type { HostApiCommand } from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { describe, expect, it } from "vitest";
import { MemoryMainComputerState } from "./main-computer.test-support.js";
import { MainComputerSeal } from "./seal.js";
import { SealedHome } from "./sealed-home.js";

const command = (input: Record<string, unknown>) =>
  ({ idempotencyKey: "key_1", ...input }) as unknown as HostApiCommand;
const rename = command({ type: "thread.rename", threadId: "thr_1", title: "New" });
const revoke = command({ type: "connection.revoke", connectionId: "con_1" });
const removeDevice = command({ type: "machine.revoke", machineId: "dev_1" });
const stopMove = command({ type: "mainComputer.change.cancel" });

const nothingInFlight = {
  runs: [],
  runningOccurrences: 0,
  dispatchedCommands: 0,
  openOperations: 0,
  activeDeliveries: 0,
};

async function harness(sealed: boolean, stop: () => Promise<void> = async () => {}) {
  const state = new MemoryMainComputerState();
  await state.ensure();
  state.row!.leaseUntil = new Date(Date.now() + 3_600_000);
  if (sealed) {
    await state.seal({ transferId: "trf_1", at: new Date() });
    await state.writeChange({
      step: "waiting",
      target: { kind: "device", deviceId: "dev_studio", name: "Studio Mac" },
    });
  }
  const steps: string[] = [];
  const rule = new SealedHome({
    read: () => state.read(),
    stopMove: async () => {
      steps.push("stop-move");
      await stop();
    },
  });
  await rule.load();
  const run = (value: HostApiCommand) =>
    rule.run(value, async () => {
      steps.push(`apply:${value.type}`);
      return value.type;
    });
  return { state, steps, rule, run };
}

describe("SealedHome", () => {
  it("refuses a change while sealed, before it runs, with the one retryable moving answer", async () => {
    const { steps, run } = await harness(true);
    await expect(run(rename)).rejects.toMatchObject({
      code: "conflict",
      reason: "home-waiting",
      retryable: true,
      message: "Opensteer is moving to Studio Mac. Try again in a moment.",
    });
    expect(steps).toEqual([]);
  });

  it("applies taking authority away while sealed, after ending the move", async () => {
    const { steps, run } = await harness(true);
    await expect(run(revoke)).resolves.toBe("connection.revoke");
    await expect(run(removeDevice)).resolves.toBe("machine.revoke");
    expect(steps).toEqual([
      "stop-move",
      "apply:connection.revoke",
      "stop-move",
      "apply:machine.revoke",
    ]);
  });

  it("never applies a narrowing the move could not be stopped for", async () => {
    const { steps, run } = await harness(true, async () => {
      throw new Error("Couldn't reach Opensteer to stop the move. Try again in a moment.");
    });
    await expect(run(revoke)).rejects.toThrow("Couldn't reach Opensteer");
    expect(steps).toEqual(["stop-move"]);
  });

  it("stops the move for a narrowing route only while sealed, and lets nothing apply if it cannot", async () => {
    const open = await harness(false);
    await open.rule.beforeNarrowing();
    expect(open.steps).toEqual([]);
    const sealed = await harness(true);
    await sealed.rule.beforeNarrowing();
    expect(sealed.steps).toEqual(["stop-move"]);
    const unreachable = await harness(true, async () => {
      throw new Error("Couldn't reach Opensteer to stop the move. Try again in a moment.");
    });
    await expect(unreachable.rule.beforeNarrowing()).rejects.toThrow("Couldn't reach Opensteer");
  });

  it("lets the move's own commands and any change on an unsealed Home through untouched", async () => {
    const sealed = await harness(true);
    await expect(sealed.run(stopMove)).resolves.toBe("mainComputer.change.cancel");
    expect(sealed.steps).toEqual(["apply:mainComputer.change.cancel"]);
    const open = await harness(false);
    await expect(open.run(rename)).resolves.toBe("thread.rename");
    await expect(open.run(revoke)).resolves.toBe("connection.revoke");
    expect(open.steps).toEqual(["apply:thread.rename", "apply:connection.revoke"]);
  });

  it("counts a change from before its admission until it finishes, refused or not", async () => {
    const { rule } = await harness(false);
    let during = -1;
    await expect(
      rule.count("a change", async () => {
        during = rule.running();
        return "done";
      }),
    ).resolves.toBe("done");
    expect(during).toBe(1);
    await expect(
      rule.count("a change", async () => {
        throw new Error("refused at the door");
      }),
    ).rejects.toThrow("refused at the door");
    expect(rule.running()).toBe(0);
    const release = rule.enter("another change");
    expect(rule.holders()).toEqual([expect.stringMatching(/^another change since \d{4}-/u)]);
    release();
    release();
    expect(rule.running()).toBe(0);
  });

  it("refuses a lane's send from the moment the seal mark commits until it is lifted", async () => {
    const { state, rule } = await harness(false);
    const seal = new MainComputerSeal({
      state,
      inFlight: async () => nothingInFlight,
      changesRunning: () => rule.holders(),
      fence: (sealed) => rule.fence(sealed),
      stopRun: async () => {},
      settle: async () => {},
      wakeWork: () => {},
      pollMs: 1,
      sleep: () => new Promise((resolve) => setImmediate(resolve)),
    });
    const before = rule.admit("a send");
    expect(before).toBeTypeOf("function");
    before!();
    await seal.seal("trf_1");
    expect(rule.sealed()).toBe(true);
    expect(rule.admit("a send")).toBeUndefined();
    await seal.unseal("trf_1");
    expect(rule.admit("a send")).toBeTypeOf("function");
    // A Home that restarted sealed is sealed from its first request.
    await state.seal({ transferId: "trf_2", at: new Date() });
    const restarted = new SealedHome({ read: () => state.read(), stopMove: async () => {} });
    await restarted.load();
    expect(restarted.admit("a send")).toBeUndefined();
  });

  it("holds the seal's drain until a change that passed the rule before the seal finishes", async () => {
    const state = new MemoryMainComputerState();
    await state.ensure();
    const rule = new SealedHome({ read: () => state.read(), stopMove: async () => {} });
    let finish!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const running = rule.run(
      rename,
      () =>
        new Promise<string>((resolve) => {
          entered();
          finish = () => resolve("done");
        }),
    );
    await withTimeout(inside, 5_000, {
      timeoutError: () => new Error("the change never started"),
    });
    let polls = 0;
    const seal = new MainComputerSeal({
      state,
      inFlight: async () => {
        polls += 1;
        if (polls === 2) finish();
        return nothingInFlight;
      },
      changesRunning: () => rule.holders(),
      fence: (sealed) => rule.fence(sealed),
      stopRun: async () => {},
      settle: async () => {},
      wakeWork: () => {},
      pollMs: 1,
      sleep: () => new Promise((resolve) => setImmediate(resolve)),
    });
    await seal.seal("trf_1");
    await expect(running).resolves.toBe("done");
    expect(rule.running()).toBe(0);
    expect(polls).toBeGreaterThanOrEqual(3);
  });
});
