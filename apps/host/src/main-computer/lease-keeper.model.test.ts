import { hostLeaseClockMarginMilliseconds } from "@opensteer/control-plane-protocol/main-computer";
import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { mainComputerStanding, mainComputerStatus } from "@opensteer/database";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MainComputerLeaseKeeper } from "./lease-keeper.js";
import {
  FakeMainComputerAccount,
  ManualLeaseClock,
  MemoryMainComputerState,
} from "./main-computer.test-support.js";
import { MainComputerAccountError } from "./main-computer-account-client.js";

const minute = 60_000;
const hour = 60 * minute;
/** The keeper looks at the clocks this often: whatever they did in between is seen then. */
const clockCheckMs = 5_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** One main computer, its Account and its clocks, and what must hold of them at every moment. */
function home() {
  const clock = new ManualLeaseClock();
  const state = new MemoryMainComputerState();
  const account = new FakeMainComputerAccount();
  /** When the last lease granted to the running keeper ends, by the clock nobody sets. */
  let granted = 0;
  let asking = 0;
  let slowMs = 0;
  let failing = false;
  let wokenWhileHeld = false;
  /** Work was looked for and found held, and nothing has let it go since. */
  let waiting = false;
  let keeper: MainComputerLeaseKeeper | undefined;

  const admits = () => mainComputerStanding(state.row, new Date(clock.wall())) === "ok";
  const start = () => {
    keeper?.close();
    granted = 0;
    asking = 0;
    const own: MainComputerLeaseKeeper = new MainComputerLeaseKeeper({
      state,
      clock,
      deploymentId: DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd"),
      hostInstanceId: HostInstanceIdSchema.parse("hst_01234567-89ab-4cde-8f01-23456789abcd"),
      kind: "mac",
      linked: async () => true,
      fallbackName: () => "host.local",
      onWorkMayStart: () => {
        wokenWhileHeld ||= !admits();
        waiting = false;
      },
      account: {
        lease: async (request) => {
          asking += 1;
          expect(asking, "one request at a time").toBe(1);
          const sent = clock.monotonic();
          try {
            if (slowMs > 0) await new Promise((resolve) => setTimeout(resolve, slowMs));
            if (failing)
              throw new MainComputerAccountError({ request: "Lease", status: 503, refusal: null });
            const answer = await account.lease(request);
            if (answer.status === "current" && own === keeper)
              granted = sent + answer.leaseSeconds * 1_000 - hostLeaseClockMarginMilliseconds;
            return answer;
          } finally {
            if (own === keeper) asking -= 1;
          }
        },
      },
    });
    keeper = own;
    return own.start();
  };
  return {
    clock,
    account,
    start,
    nudge: () => void keeper!.renewNow(),
    close: () => keeper?.close(),
    set: (next: { slowMs?: number; failing?: boolean }) => {
      slowMs = next.slowMs ?? slowMs;
      failing = next.failing ?? failing;
    },
    check: (trace: string) => {
      const paused = mainComputerStatus(state.row)?.state === "waiting-to-confirm";
      if (admits()) {
        expect(clock.monotonic(), `works only under a lease: ${trace}`).toBeLessThan(granted);
        expect(paused, `says paused only while it is: ${trace}`).toBe(false);
        expect(waiting, `what waited was let go: ${trace}`).toBe(false);
      } else waiting = true;
      expect(wokenWhileHeld, `wakes work only when it may start: ${trace}`).toBe(false);
    },
    working: () => admits() && mainComputerStatus(state.row)?.state === "ok",
  };
}

it.each(Array.from({ length: 40 }, (_, index) => index + 1))(
  "works only under a lease, and always comes back, through any sleep, outage, clock and restart (%i)",
  async (seed) => {
    // Lehmer's generator: what fails under a seed fails under it the same way again.
    let next = seed;
    const random = () => (next = (next * 48_271) % 2_147_483_647) / 2_147_483_647;
    vi.spyOn(Math, "random").mockImplementation(random);
    const one = <T>(...options: readonly T[]) => options[Math.floor(random() * options.length)]!;
    const main = home();
    let trace = "start";
    const awake = async (ms: number) => {
      for (let left = ms; left > 0; left -= clockCheckMs) {
        const step = Math.min(left, clockCheckMs);
        main.clock.advance(step);
        await vi.advanceTimersByTimeAsync(step);
        main.check(trace);
      }
    };
    await main.start();
    for (let step = 0; step < 25; step += 1) {
      const [name, act] = one<readonly [string, () => unknown]>(
        ["a moment", () => awake(one(100, 1_500, 5_000))],
        ["a while", () => awake(one(minute, 6 * minute, hour))],
        ["sleep", () => (main.clock.wallMs += one(1, 30, 59, 8 * 60) * minute)],
        ["clock set back", () => (main.clock.wallMs -= one(10 * minute, 2 * hour))],
        ["offline", () => (main.account.reachable = false)],
        ["online", () => (main.account.reachable = true)],
        ["failing", () => main.set({ failing: true })],
        ["answering", () => main.set({ failing: false })],
        ["slow", () => main.set({ slowMs: one(0, 3_000, 15_000) })],
        ["nudge", () => main.nudge()],
        ["restart", () => void main.start()],
      );
      trace += `, ${name}`;
      await act();
      await awake(clockCheckMs);
    }
    // Out of reach once its lease is over, then back: paused, and working again within seconds.
    main.set({ failing: false, slowMs: 0 });
    main.account.reachable = false;
    main.clock.wallMs += 8 * hour;
    await awake(minute);
    expect(main.working(), trace).toBe(false);
    main.account.reachable = true;
    await awake(10_000);
    expect(main.working(), trace).toBe(true);
    main.close();
  },
);
