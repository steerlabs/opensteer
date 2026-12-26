import { createId } from "@opensteer/core";
import type { BrowserExitView } from "@opensteer/control-plane-protocol/browser-exit";
import type { RunnerIdentity, RunnerRegistry } from "@opensteer/orchestration";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserExits } from "./browser-exit.js";

/**
 * Which way a cloud browser reaches the web is settled at the Account, and it can change there, or
 * at the Mac it goes through, with no word to this Home. Here nothing tells the Home anything:
 * whoever keeps looking at the setting must still see what is true, within the bound below.
 */
const boundMs = 21_000;
const deviceId = createId("device");
const runnerId = createId("runner");
let service: BrowserExits | undefined;
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  service?.close();
  service = undefined;
  vi.useRealTimers();
});

function home(state: BrowserExitView) {
  const known = { runnerId: runnerId as string | null, connected: true, asleep: false };
  let reachable = true;
  const calls: { readonly action: string; readonly body: object }[] = [];
  const answer: { read: () => BrowserExitView } = { read: () => structuredClone(state) };
  service = new BrowserExits(
    {
      call: async (action, body) => {
        calls.push({ action, body: body ?? {} });
        if (!reachable) throw new Error("Account unreachable");
        return answer.read();
      },
    },
    {
      browserId: "browser",
      runnerId: createId("runner"),
      store: { getDeviceSelfRunnerId: async () => known.runnerId } as never,
    },
    {
      identityForRunner: () => (known.connected ? ({ runnerId } as RunnerIdentity) : undefined),
      isRunnerAsleep: () => known.asleep,
    } as unknown as RunnerRegistry,
    () => undefined,
  );
  return {
    state,
    known,
    answer,
    calls: (action: string) => calls.filter((call) => call.action === action),
    reach: (next: boolean) => {
      reachable = next;
    },
    /** Someone has the setting open: it is read each second, as a screen that shows it does. */
    async watch(ms: number, each?: (view: BrowserExitView | undefined) => void) {
      for (let spent = 0; spent < ms; spent += 1_000) {
        await vi.advanceTimersByTimeAsync(1_000);
        each?.(service!.view);
      }
      return service!.view;
    },
  };
}

const viaMac = { kind: "device" as const, deviceId, revision: 1 };
const base: BrowserExitView = {
  browserId: "browser",
  version: 1,
  appliedVersion: 1,
  mutable: true,
  selected: { kind: "proxy", source: "managed" },
  health: "managed",
  devices: [],
};
const carried = (expiresAt: number): BrowserExitView => ({
  ...base,
  selected: viaMac,
  health: "carrying",
  devices: [{ deviceId, revision: 1, enabled: true, online: true, up: true }],
  observation: {
    intended: viaMac,
    version: 1,
    applied: viaMac,
    generation: "run",
    verified: true,
    removed: false,
    unconfirmed: false,
    expiresAt,
  },
});

it("shows a setting that was changed elsewhere", async () => {
  const h = home(structuredClone(base));
  expect((await h.watch(1_000))?.version).toBe(1);
  Object.assign(h.state, { version: 2, appliedVersion: 2, selected: viaMac, health: "waiting" });
  h.state.devices = [{ deviceId, revision: 1, enabled: true, online: true, up: true }];
  expect(await h.watch(boundMs)).toMatchObject({ version: 2, selected: viaMac, health: "waiting" });
});

it("keeps saying a Mac carries the browser while its proof is renewed, never doubting between", async () => {
  const h = home(carried(Date.now() + 25_000));
  // The Account's answer proves the route for 25 s from when it is given.
  h.answer.read = () => carried(Date.now() + 25_000);
  await h.watch(1_000);
  const seen = new Set<string | undefined>();
  await h.watch(180_000, (view) => seen.add(view?.health));
  expect([...seen]).toEqual(["carrying"]);
});

it("stops saying so once the proof runs out, and says it again when the Account is back", async () => {
  const h = home(carried(Date.now() + 25_000));
  h.answer.read = () => carried(Date.now() + 25_000);
  expect((await h.watch(1_000))?.health).toBe("carrying");
  h.reach(false);
  expect((await h.watch(26_000))?.health).toBe("waiting");
  h.reach(true);
  expect((await h.watch(boundMs))?.health).toBe("carrying");
});

it("says when the Mac it goes through is asleep, gone, or back", async () => {
  const h = home(carried(Date.now() + 25_000));
  h.answer.read = () => carried(Date.now() + 25_000);
  expect((await h.watch(1_000))?.health).toBe("carrying");
  h.known.asleep = true;
  expect((await h.watch(boundMs))?.health).toBe("asleep");
  Object.assign(h.known, { asleep: false, connected: false });
  expect((await h.watch(boundMs))?.health).toBe("offline");
  h.known.connected = true;
  expect((await h.watch(boundMs))?.health).toBe("carrying");
});

it("takes a Mac that left this Home off the Account, trying again if that failed", async () => {
  const h = home(carried(Date.now() + 3_600_000));
  await h.watch(1_000);
  h.known.runnerId = null;
  h.reach(false);
  await h.watch(boundMs);
  h.reach(true);
  await h.watch(boundMs);
  expect(h.calls("device/remove").at(-1)?.body).toEqual({
    browserId: "browser",
    deviceId,
    expectedRevision: 1,
  });
});
