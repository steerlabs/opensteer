import {
  createId,
  HarnessIdSchema,
  type EnvironmentId,
  type HarnessInstanceId,
} from "@opensteer/core";
import {
  continueAtMainComputer,
  followedAccounts,
  type FollowedAccount,
  type OpensteerStore,
} from "@opensteer/database";
import type { HarnessObservedConnection } from "@opensteer/protocol";
import { beforeEach, expect, it, vi } from "vitest";
import { counterpartAccounts, FollowingWork } from "./following-work.js";

vi.mock("@opensteer/database", async (original) => ({
  ...(await original<typeof import("@opensteer/database")>()),
  continueAtMainComputer: vi.fn(),
  followedAccounts: vi.fn(),
}));

const mac = createId("environment");
const cloud = createId("environment");
const codex = HarnessIdSchema.parse("codex");
const signIns = new Map<HarnessInstanceId, HarnessObservedConnection>();
beforeEach(() => signIns.clear());

const account = (
  stateKind: FollowedAccount["stateKind"],
  environmentId: EnvironmentId = mac,
  name = stateKind === "ambient" ? "Codex" : "Codex 2",
) => {
  const id = createId("harnessInstance");
  return {
    cameFrom: null as HarnessInstanceId | null,
    config: {} as Record<string, unknown>,
    driverKind: codex,
    environmentId,
    harnessInstanceId: id,
    id,
    name,
    removedAt: null as Date | null,
    sourceId: "openai",
    stateKind,
    wasSignedInAs: null as string | null,
  };
};
type Account = ReturnType<typeof account>;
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
/** The Home's own steps: what each one finds, and what is added for one that finds none. */
const move = (followed: readonly Account[], there: Account[], environmentId = cloud) => {
  const found = counterpartAccounts({
    environmentId,
    followed,
    signedInAs: (id) => signIns.get(id),
    there,
  });
  return new Map(
    [...found].map(([formerId, account_]) => {
      const former = followed.find(({ id }) => id === formerId)!;
      const counterpart = account_ ?? {
        ...account(there.length > 0 ? "isolated" : former.stateKind, environmentId, former.name),
        config: former.config,
      };
      if (!account_) there.push(counterpart);
      counterpart.cameFrom = formerId;
      counterpart.wasSignedInAs = signIns.get(formerId)?.accountLabel ?? former.wasSignedInAs;
      return [former, counterpart] as const;
    }),
  );
};

it("keeps every account apart on the way there and back, whatever is signed in meanwhile", () => {
  const first = as(account("ambient"), "me@example.test", "Plus");
  const second = as(account("isolated"), "other@example.test", "Plus");
  // The same address on another plan is another account as well.
  const business = as(account("isolated", mac, "Codex 3"), "me@example.test", "Business");
  const onMac = [business, second, first];
  const onCloud = [account("ambient", cloud)];
  const there = move(onMac, onCloud);
  expect(there.get(first)).toBe(onCloud[0]);
  expect(new Set(there.values()).size).toBe(3);
  // Asked again, nothing is added twice.
  const again = move(onMac, onCloud);
  for (const former of onMac) expect(again.get(former)).toBe(there.get(former));
  expect(onCloud).toHaveLength(3);
  // The person signs in to one of them, and to another with the wrong address.
  as(there.get(second)!, "me@example.test", "Plus");
  as(there.get(first)!, "other@example.test", "Plus");
  const back = move([...there.values()], onMac, mac);
  expect(onMac).toHaveLength(3);
  for (const former of onMac) expect(back.get(there.get(former)!)).toBe(former);
});

it("gives each its own again before the engine's first accounts find each other", () => {
  // Both computers had an account of the engine's own, signed in as different people.
  const a = as(account("ambient", mac), "a@example.test");
  const b = as(account("ambient", cloud), "b@example.test");
  const onMac = [a];
  const onCloud = [b];
  const toMac = move([b], onMac, mac).get(b)!;
  expect(toMac).not.toBe(a);
  // Signed out there meanwhile, the cloud's own looks like a place for anybody.
  signIns.delete(b.id);
  const back = move([a, toMac], onCloud);
  expect(back.get(toMac)).toBe(b);
  expect(back.get(a)).not.toBe(b);
});

it("takes the account the same person is signed in to, never another plan's or person's", () => {
  const first = as(account("ambient"), "me@example.test", "Plus");
  const work = as(account("isolated"), "me@example.test", "Business");
  const theirs = as(account("ambient", cloud), "me@example.test", "Business");
  const moved = move([first, work], [theirs]);
  expect(moved.get(work)).toBe(theirs);
  expect(moved.get(first)).not.toBe(theirs);
});

it("puts the first account in the place of an empty first one, also where Opensteer keeps both", () => {
  const first = as(account("isolated", mac, "Codex"), "me@example.test");
  const second = as(account("isolated"), "other@example.test");
  const empty = account("isolated", cloud, "Codex");
  const moved = move([second, first], [empty]);
  expect(moved.get(first)).toBe(empty);
  expect(moved.get(second)).not.toBe(empty);
  expect(empty.wasSignedInAs).toBe("me@example.test");
});

it("never takes an account at another address, nor one that stands for another already", () => {
  const at = (baseUrl: string, environmentId = mac) =>
    Object.assign(account("isolated", environmentId, "Codex"), { config: { baseUrl } });
  const [one, two] = [at("https://one.example.test"), at("https://two.example.test")];
  const onMac = [one, two];
  const onCloud = [at("https://three.example.test", cloud)];
  const there = move(onMac, onCloud);
  expect(onCloud.map(({ config }) => config.baseUrl)).toEqual([
    "https://three.example.test",
    "https://one.example.test",
    "https://two.example.test",
  ]);
  // The person changed the second one's address there: it stays the second one.
  there.get(two)!.config = { baseUrl: "https://one.example.test" };
  const back = move([...there.values()].reverse(), onMac, mac);
  for (const former of onMac) expect(back.get(there.get(former)!)).toBe(former);
  expect(onMac).toHaveLength(2);
  // Another key for the same address, asked for later and alone.
  const other = at("https://one.example.test");
  expect(onCloud.slice(0, 3)).not.toContain(move([other], onCloud).get(other));
});

it("leaves out one the person removed there, and one that is there already", () => {
  const second = account("isolated");
  const onCloud: Account[] = [];
  const moved = move([second], onCloud).get(second)!;
  moved.removedAt = new Date();
  expect(move([second], onCloud).size).toBe(0);
  expect(move([account("isolated", cloud)], onCloud).size).toBe(0);
});

it("adds nothing for a task the person continues before that computer said which accounts it has", async () => {
  const former = account("isolated");
  const onCloud: Account[] = [];
  vi.mocked(followedAccounts).mockResolvedValue([former]);
  const main = {
    executeTakeFirst: async () => ({ id: cloud }),
    innerJoin: () => main,
    select: () => main,
    selectFrom: () => main,
    where: () => main,
  };
  const createHarnessInstance = vi.fn(async (input: Partial<Account>) => {
    const added = { ...account("isolated", cloud), ...input };
    onCloud.push(added);
    return added;
  });
  const now = { connected: true, known: false };
  const work = new FollowingWork({
    accountsKnown: () => now.connected && now.known,
    connectedBoot: () => (now.connected ? "boot" : null),
    onAccountAdded: () => undefined,
    onError: (error) => expect.unreachable(String(error)),
    store: {
      createHarnessInstance,
      database: main,
      getHarnessInstance: async () => former,
      getThreadForOwner: async () => ({ environmentId: mac, harnessInstanceId: former.id }),
      listHarnessCatalogs: async () => [],
      listHarnessInstances: async () => onCloud,
      recordAccountOrigins: async () => undefined,
    } as unknown as OpensteerStore,
  });
  const go = () => work.continueTask(createId("user"), createId("thread"));
  const notYet = { code: "conflict", retryable: true };
  await expect(go()).rejects.toMatchObject(notYet);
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
});
