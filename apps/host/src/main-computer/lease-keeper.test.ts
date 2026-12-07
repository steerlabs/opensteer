import {
  hostLeaseClockMarginMilliseconds,
  hostLeaseRenewIntervalMilliseconds,
} from "@opensteer/control-plane-protocol/main-computer";
import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { mainComputerStanding } from "@opensteer/database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MainComputerLeaseKeeper } from "./lease-keeper.js";
import {
  FakeMainComputerAccount,
  ManualLeaseClock,
  MemoryMainComputerState,
} from "./main-computer.test-support.js";

const deploymentId = DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd");
const hostInstanceId = HostInstanceIdSchema.parse("hst_01234567-89ab-4cde-8f01-23456789abcd");

function keeper(
  input: {
    readonly linked?: boolean;
    readonly state?: MemoryMainComputerState;
    readonly account?: FakeMainComputerAccount;
    readonly clock?: ManualLeaseClock;
  } = {},
) {
  const state = input.state ?? new MemoryMainComputerState();
  const account = input.account ?? new FakeMainComputerAccount();
  const clock = input.clock ?? new ManualLeaseClock();
  const events: string[] = [];
  const instance = new MainComputerLeaseKeeper({
    state,
    account,
    clock,
    deploymentId,
    hostInstanceId,
    kind: "mac",
    fallbackName: () => "host.local",
    linked: async () => input.linked ?? true,
    onWorkMayStart: () => events.push("work-may-start"),
    onSuperseded: (epoch) =>
      events.push(`superseded:${epoch}:${state.row?.supersededEpoch ?? "not-recorded"}`),
    bootTimeoutMs: 1_000,
    retryBaseMs: 1_000,
  });
  const standing = async () => mainComputerStanding(await state.read(), new Date(clock.wall()));
  return { state, account, clock, events, keeper: instance, standing };
}

describe("MainComputerLeaseKeeper", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renews at boot before work starts, counting from the send less the clock margin, and reports this computer", async () => {
    const { state, account, clock, keeper: lease, standing, events } = keeper();
    const sent = clock.wall();
    await lease.start();
    expect(await standing()).toBe("ok");
    expect(events).toEqual(["work-may-start"]);
    expect(account.leases).toEqual([
      {
        deploymentId,
        hostInstanceId,
        epoch: 1,
        mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
      },
    ]);
    expect(state.row?.leaseUntil?.getTime()).toBe(
      sent + 3_600_000 - hostLeaseClockMarginMilliseconds,
    );
    await vi.advanceTimersByTimeAsync(hostLeaseRenewIntervalMilliseconds);
    expect(account.leases).toHaveLength(2);
    lease.close();
  });

  it("is never held on a Home that was never signed in", async () => {
    const { state, account, keeper: lease, standing } = keeper({ linked: false });
    await lease.start();
    expect(state.row).toBeUndefined();
    expect(account.calls).toEqual([]);
    expect(await standing()).toBe("ok");
    lease.close();
  });

  it("uses a still-valid persisted lease when the Account cannot be reached, then waits to confirm, retrying with backoff", async () => {
    const clock = new ManualLeaseClock();
    const state = new MemoryMainComputerState();
    await state.ensure();
    state.row!.leaseUntil = new Date(clock.wall() + 10 * 60_000);
    state.row!.leaseRenewedAt = new Date(clock.wall() - 50 * 60_000);
    const account = new FakeMainComputerAccount();
    account.reachable = false;
    const { keeper: lease, standing, events } = keeper({ state, account, clock });
    await lease.start();
    expect(await standing()).toBe("ok");
    clock.advance(10 * 60_000);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await standing()).toBe("waiting-to-confirm");
    const attempts = account.calls.length;
    expect(attempts).toBeGreaterThan(2);
    account.reachable = true;
    events.length = 0;
    await vi.advanceTimersByTimeAsync(hostLeaseRenewIntervalMilliseconds);
    expect(await standing()).toBe("ok");
    expect(events).toEqual(["work-may-start"]);
    lease.close();
  });

  it("waits at boot when the Account cannot be reached and no persisted lease is valid", async () => {
    const account = new FakeMainComputerAccount();
    account.reachable = false;
    const { keeper: lease, standing } = keeper({ account });
    await lease.start();
    expect(await standing()).toBe("waiting-to-confirm");
    lease.close();
  });

  it("does not trust a persisted lease that a clock set back made too long", async () => {
    const clock = new ManualLeaseClock();
    const state = new MemoryMainComputerState();
    await state.ensure();
    state.row!.leaseUntil = new Date(clock.wall() + 5 * 3_600_000);
    state.row!.leaseRenewedAt = new Date(clock.wall() + 4 * 3_600_000);
    const account = new FakeMainComputerAccount();
    account.reachable = false;
    const { keeper: lease, standing } = keeper({ state, account, clock });
    await lease.start();
    expect(await standing()).toBe("waiting-to-confirm");
    lease.close();
  });

  it("ends the lease when the monotonic clock says so even if the wall clock was set back", async () => {
    const { account, clock, keeper: lease, standing } = keeper();
    await lease.start();
    account.reachable = false;
    // The wall clock goes back an hour while the lease runs on.
    clock.wallMs -= 3_600_000;
    clock.monotonicMs += 3_600_000;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(await standing()).toBe("waiting-to-confirm");
    lease.close();
  });

  it("records supersession durably before anything else and never renews again", async () => {
    const { state, account, keeper: lease, standing, events } = keeper();
    await lease.start();
    account.supersededAt = 2;
    await lease.renewNow();
    expect(events.at(-1)).toBe("superseded:2:2");
    expect(await standing()).toBe("moved");
    expect(lease.superseded).toBe(true);
    const calls = account.calls.length;
    await vi.advanceTimersByTimeAsync(10 * hostLeaseRenewIntervalMilliseconds);
    expect(account.calls).toHaveLength(calls);
    lease.close();
    // Restarted: it stays moved and does not ask again.
    const again = keeper({ state, account });
    await again.keeper.start();
    expect(account.calls).toHaveLength(calls);
    expect(await again.standing()).toBe("moved");
    again.keeper.close();
  });
});
