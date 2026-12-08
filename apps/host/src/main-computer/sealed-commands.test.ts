import type { HostApiCommand } from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { describe, expect, it } from "vitest";
import { MemoryMainComputerState } from "./main-computer.test-support.js";
import { MainComputerSeal } from "./seal.js";
import { SealedHomeCommands } from "./sealed-commands.js";

const command = (input: Record<string, unknown>) =>
  ({ idempotencyKey: "key_1", ...input }) as unknown as HostApiCommand;
const rename = command({ type: "thread.rename", threadId: "thr_1", title: "New" });
const revoke = command({ type: "connection.revoke", connectionId: "con_1" });
const removeDevice = command({ type: "machine.revoke", machineId: "dev_1" });
const stopMove = command({ type: "mainComputer.change.cancel" });

async function harness(sealed: boolean) {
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
  const rule = new SealedHomeCommands({
    read: () => state.read(),
    stopMove: async () => {
      steps.push("stop-move");
    },
  });
  const run = (value: HostApiCommand) =>
    rule.run(value, async () => {
      steps.push(`apply:${value.type}`);
      return value.type;
    });
  return { state, steps, rule, run };
}

describe("SealedHomeCommands", () => {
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

  it("lets the move's own commands and any change on an unsealed Home through untouched", async () => {
    const sealed = await harness(true);
    await expect(sealed.run(stopMove)).resolves.toBe("mainComputer.change.cancel");
    expect(sealed.steps).toEqual(["apply:mainComputer.change.cancel"]);
    const open = await harness(false);
    await expect(open.run(rename)).resolves.toBe("thread.rename");
    await expect(open.run(revoke)).resolves.toBe("connection.revoke");
    expect(open.steps).toEqual(["apply:thread.rename", "apply:connection.revoke"]);
  });

  it("counts an agent's command from before its admission until it finishes, refused or not", async () => {
    const { rule } = await harness(false);
    let during = -1;
    await expect(
      rule.count(async () => {
        during = rule.running();
        return "done";
      }),
    ).resolves.toBe("done");
    expect(during).toBe(1);
    await expect(
      rule.count(async () => {
        throw new Error("refused at the door");
      }),
    ).rejects.toThrow("refused at the door");
    expect(rule.running()).toBe(0);
  });

  it("holds the seal's drain until a change that passed the rule before the seal finishes", async () => {
    const state = new MemoryMainComputerState();
    await state.ensure();
    const rule = new SealedHomeCommands({ read: () => state.read(), stopMove: async () => {} });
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
        return {
          runs: [],
          runningOccurrences: 0,
          dispatchedCommands: 0,
          openOperations: 0,
          activeDeliveries: 0,
        };
      },
      commandsRunning: () => rule.running(),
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
