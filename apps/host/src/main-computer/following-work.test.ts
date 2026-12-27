import {
  createId,
  HarnessIdSchema,
  type EnvironmentId,
  type HarnessInstanceId,
} from "@opensteer/core";
import {
  continueAtMainComputer,
  followedAccounts,
  placeChoices,
  placeFollowingTasks,
  type AccountOrigin,
  type FollowedAccount,
  type OpensteerStore,
} from "@opensteer/database";
import type { HarnessObservedConnection } from "@opensteer/protocol";
import { beforeEach, expect, it, vi } from "vitest";
import { agentHomeReady } from "../runtime/runtime.js";
import { FollowingWork } from "./following-work.js";

vi.mock("@opensteer/database", async (original) => ({
  ...(await original<typeof import("@opensteer/database")>()),
  continueAtMainComputer: vi.fn(),
  followedAccounts: vi.fn(),
  knownAccounts: async () => known,
  placeChoices: vi.fn(),
  placeFollowingTasks: vi.fn(async () => ({ last: null })),
}));

const mac = createId("environment");
const cloud = createId("environment");
const linux = createId("environment");
const codex = HarnessIdSchema.parse("codex");
type Account = {
  -readonly [Key in keyof FollowedAccount]: FollowedAccount[Key];
} & { config: Record<string, unknown>; id: HarnessInstanceId; removedAt: Date | null };
/** Every account the Home knows, and who is signed in to it. */
let known: Account[] = [];
const signIns = new Map<HarnessInstanceId, HarnessObservedConnection>();
beforeEach(() => {
  vi.clearAllMocks();
  known = [];
  signIns.clear();
});

const account = (
  stateKind: FollowedAccount["stateKind"],
  environmentId: EnvironmentId = mac,
  name = stateKind === "ambient" ? "Codex" : "Codex 2",
): Account => {
  const id = createId("harnessInstance");
  const made: Account = {
    cameFrom: null,
    config: {},
    driverKind: codex,
    environmentId,
    harnessInstanceId: id,
    id,
    name,
    providedBy: null,
    removedAt: null,
    sourceId: "openai",
    stateKind,
    wasSignedInAs: null,
  };
  known.push(made);
  return made;
};
/** Signs a made-up person in. */
const as = (one: Account, accountLabel: string, billingLabel?: string) => {
  signIns.set(one.id, {
    accountLabel,
    ...(billingLabel ? { billingLabel } : {}),
    connectionSlot: "primary",
    label: "ChatGPT",
    status: "connected",
  });
  return one;
};
const on = (environmentId: EnvironmentId) =>
  known.filter((one) => one.environmentId === environmentId && one.removedAt === null);
/** The Home with these accounts, whose main computer is `main`. */
const home = (
  main: EnvironmentId,
  now: { connected: boolean; known: boolean; arriving?: boolean } = {
    connected: true,
    known: true,
  },
) => {
  const row = {
    executeTakeFirst: async () => (now.arriving ? undefined : { id: main }),
    innerJoin: () => row,
    select: () => row,
    selectFrom: () => row,
    where: () => row,
  };
  const createHarnessInstance = vi.fn(async (input: Partial<Account>) =>
    Object.assign(account("isolated", main), input, { harnessInstanceId: input.id }),
  );
  const withdrawn = vi.fn(async () => undefined);
  const onTakenOver = vi.fn();
  const work = new FollowingWork({
    onTakenOver,
    accountsKnown: () => now.connected && now.known,
    companyAccounts: async () => undefined,
    connectedBoot: () => (now.connected ? "boot" : null),
    onAccountAdded: () => undefined,
    onError: (error) => expect.unreachable(String(error)),
    store: {
      createHarnessInstance,
      database: row,
      getHarnessInstance: async (id: HarnessInstanceId) => known.find((one) => one.id === id),
      getThreadForOwner: async () => ({ environmentId: mac, harnessInstanceId: known[0]!.id }),
      listHarnessCatalogs: async () =>
        [...signIns].map(([harnessInstanceId, connection]) => ({
          catalog: { connections: [connection] },
          harnessInstanceId,
        })),
      listHarnessInstances: async (options: {
        environmentIds?: readonly EnvironmentId[];
        includeRemoved?: boolean;
      }) =>
        known.filter(
          (one) =>
            (options.includeRemoved || one.removedAt === null) &&
            (!options.environmentIds || options.environmentIds.includes(one.environmentId)),
        ),
      recordAccountOrigins: async (origins: ReadonlyMap<HarnessInstanceId, AccountOrigin>) => {
        for (const [id, origin] of origins)
          Object.assign(
            known.find((one) => one.id === id)!,
            origin,
          );
      },
      requests: { withdrawEndedWaits: withdrawn },
    } as unknown as OpensteerStore,
  });
  return { createHarnessInstance, onTakenOver, withdrawn, work };
};
/** Changes the main computer to `to`: which account there each of these goes on with. */
const move = async (followed: readonly Account[], to = cloud) => {
  vi.mocked(followedAccounts).mockResolvedValue(followed.map((one) => ({ ...one })));
  const { withdrawn, work } = home(to);
  work.wake();
  await work.idle();
  // What the tasks asked for on the former computer closes with the move.
  expect(withdrawn).toHaveBeenCalledOnce();
  const { accounts } = vi.mocked(placeChoices).mock.lastCall![1];
  return new Map(
    [...accounts].flatMap(([former, counterpart]) =>
      counterpart
        ? [
            [
              known.find(({ id }) => id === former)!,
              known.find(({ id }) => id === counterpart.harnessInstanceId)!,
            ] as const,
          ]
        : [],
    ),
  );
};

it.each(["Agent home", "account catalog"])(
  "places waiting tasks and automations as soon as %s arrives last",
  async (last) => {
    vi.mocked(followedAccounts).mockResolvedValue([account("ambient")]);
    account("ambient", cloud);
    const now = { connected: true, known: false, arriving: true };
    const { work } = home(cloud, now);
    const homeArrives = () => {
      now.arriving = false;
      agentHomeReady({ bump: vi.fn() }, { wake: vi.fn() }, work);
    };
    const catalogArrives = () => {
      now.known = true;
      work.wake();
    };
    try {
      const [first, second] =
        last === "Agent home"
          ? ([catalogArrives, homeArrives] as const)
          : ([homeArrives, catalogArrives] as const);
      first();
      await work.idle();
      expect(placeFollowingTasks).not.toHaveBeenCalled();

      // No later catalog update or schedule tick to wake placement.
      second();
      await work.idle();
      expect(placeFollowingTasks).toHaveBeenCalledOnce();
    } finally {
      await work.close();
    }
  },
);

it("keeps every account apart on the way there and back, whatever is signed in meanwhile", async () => {
  const first = as(account("ambient"), "me@example.test", "Plus");
  const second = as(account("isolated"), "other@example.test", "Plus");
  // The same address on another plan is another account as well.
  const business = as(account("isolated", mac, "Codex 3"), "me@example.test", "Business");
  const onMac = [business, second, first];
  const empty = account("ambient", cloud);
  const there = await move(onMac);
  expect(there.get(first)).toBe(empty);
  expect(new Set(there.values()).size).toBe(3);
  // Asked again, nothing is added twice.
  const again = await move(onMac);
  for (const former of onMac) expect(again.get(former)).toBe(there.get(former));
  expect(on(cloud)).toHaveLength(3);
  // The person signs in to one of them, and to another with the wrong address.
  as(there.get(second)!, "me@example.test", "Plus");
  as(there.get(first)!, "other@example.test", "Plus");
  const back = await move([...there.values()], mac);
  expect(on(mac)).toHaveLength(3);
  for (const former of onMac) expect(back.get(there.get(former)!)).toBe(former);
});

it("gives each its own again before the engine's first accounts find each other", async () => {
  // Both computers had an account of the engine's own, signed in as different people.
  const a = as(account("ambient", mac), "a@example.test");
  const b = as(account("ambient", cloud), "b@example.test");
  const toMac = (await move([b], mac)).get(b)!;
  expect(toMac).not.toBe(a);
  // Signed out there meanwhile, the cloud's own looks like a place for anybody.
  signIns.delete(b.id);
  const back = await move([a, toMac]);
  expect(back.get(toMac)).toBe(b);
  expect(back.get(a)).not.toBe(b);
});

it.each([
  ["", [cloud, linux, mac], false],
  [" and back the same way", [cloud, linux, cloud, mac], false],
  [", tidied up behind them", [cloud, linux, mac], true],
] as const)("finds each original again over a third computer%s", async (_way, road, tidied) => {
  // Signed out at home, so that only what it came from tells which one the second is.
  const [first, second] = [as(account("ambient"), "me@example.test"), account("isolated")];
  for (const environmentId of [cloud, linux]) account("ambient", environmentId);
  let at = new Map([
    [first, first],
    [second, second],
  ]);
  for (const to of road) {
    const next = await move([...at.values()], to);
    at = new Map([...at].map(([original, here]) => [original, next.get(here)!]));
    expect(new Set(at.values()).size).toBe(2);
    if (tidied && to === linux) for (const one of on(cloud)) one.removedAt = new Date();
  }
  for (const [original, here] of at) expect(here).toBe(original);
  expect(on(mac)).toHaveLength(2);
});

it("does not bring back over a third computer what the person removed at home", async () => {
  const second = account("isolated");
  const there = (await move([second])).get(second)!;
  const further = (await move([there], linux)).get(there)!;
  second.removedAt = new Date();
  expect((await move([further], mac)).size).toBe(0);
  expect(on(mac)).toHaveLength(0);
});

it("never lets two of one computer fall together, though one line leads to both", async () => {
  const original = account("isolated");
  const there = (await move([original])).get(original)!;
  const further = (await move([there], linux)).get(there)!;
  const other = Object.assign(account("isolated", mac, "Codex 3"), { cameFrom: further.id });
  // Asked for alone, as when the person continues one task.
  expect((await move([other])).get(other)).not.toBe(there);
  expect((await move([original])).get(original)).toBe(there);
});

it("takes the account the same person is signed in to, never another plan's or person's", async () => {
  const first = as(account("ambient"), "me@example.test", "Plus");
  const work = as(account("isolated"), "me@example.test", "Business");
  const theirs = as(account("ambient", cloud), "me@example.test", "Business");
  const moved = await move([first, work]);
  expect(moved.get(work)).toBe(theirs);
  expect(moved.get(first)).not.toBe(theirs);
});

it("puts the first account in the place of an empty first one, also where Opensteer keeps both", async () => {
  const first = as(account("isolated", mac, "Codex"), "me@example.test");
  const second = as(account("isolated"), "other@example.test");
  const empty = account("isolated", cloud, "Codex");
  const moved = await move([second, first]);
  expect(moved.get(first)).toBe(empty);
  expect(moved.get(second)).not.toBe(empty);
  expect(empty.wasSignedInAs).toBe("me@example.test");
});

it("never takes an account at another address, nor one that stands for another already", async () => {
  const at = (baseUrl: string, environmentId = mac) =>
    Object.assign(account("isolated", environmentId, "Codex"), { config: { baseUrl } });
  const [one, two] = [at("https://one.example.test"), at("https://two.example.test")];
  at("https://three.example.test", cloud);
  const there = await move([one, two]);
  expect(on(cloud).map(({ config }) => config.baseUrl)).toEqual([
    "https://three.example.test",
    "https://one.example.test",
    "https://two.example.test",
  ]);
  // The person changed the second one's address there: it stays the second one.
  there.get(two)!.config = { baseUrl: "https://one.example.test" };
  const back = await move([...there.values()].reverse(), mac);
  for (const former of [one, two]) expect(back.get(there.get(former)!)).toBe(former);
  expect(on(mac)).toHaveLength(2);
  // Another key for the same address, asked for later and alone.
  const before = on(cloud);
  const other = at("https://one.example.test");
  expect(before).not.toContain((await move([other])).get(other));
});

it("leaves out one the person removed there, and one that is there already", async () => {
  const second = account("isolated");
  (await move([second])).get(second)!.removedAt = new Date();
  expect((await move([second])).size).toBe(0);
  expect((await move([account("isolated", cloud)])).size).toBe(0);
});

it("adds nothing for a task the person continues before that computer said which accounts it has", async () => {
  const former = account("isolated");
  vi.mocked(followedAccounts).mockResolvedValue([former]);
  const now = { connected: true, known: false };
  const { createHarnessInstance, withdrawn, work } = home(cloud, now);
  const go = () => work.continueTask(createId("user"), createId("thread"));
  const notYet = { code: "conflict", retryable: true };
  await expect(go()).rejects.toMatchObject(notYet);
  // It is refused without a look at the task's accounts.
  expect(followedAccounts).not.toHaveBeenCalled();
  // Away, it can't say either.
  now.connected = false;
  await expect(go()).rejects.toMatchObject(notYet);
  expect(createHarnessInstance).not.toHaveBeenCalled();
  Object.assign(now, { connected: true, known: true });
  await go();
  expect(createHarnessInstance).toHaveBeenCalledOnce();
  // With a place for it there, the task goes on also while that computer sleeps.
  now.connected = false;
  await go();
  expect(createHarnessInstance).toHaveBeenCalledOnce();
  expect(continueAtMainComputer).toHaveBeenCalledTimes(2);
  expect(withdrawn).toHaveBeenCalledTimes(2);
});

it("takes over until each task had its first chance here, also where some wait for the person", async () => {
  account("ambient", cloud);
  vi.mocked(followedAccounts).mockResolvedValue([account("ambient")]);
  const now = { connected: true, known: false };
  const { onTakenOver, work } = home(cloud, now);
  work.wake();
  await work.idle();
  expect(work.takingOver).toBe(true);
  expect(onTakenOver).not.toHaveBeenCalled();
  now.known = true;
  // One whose last Run was never confirmed as stopped keeps its mark.
  for (let again = 0; again < 2; again += 1) {
    work.wake();
    await work.idle();
    expect(work.takingOver).toBe(false);
  }
  expect(onTakenOver).toHaveBeenCalledOnce();
  await work.close();
});

it("takes nothing over at any other start", async () => {
  vi.mocked(followedAccounts).mockResolvedValue([]);
  const { work } = home(cloud, { connected: false, known: false });
  work.wake();
  await work.idle();
  expect(work.takingOver).toBe(false);
  await work.close();
});
