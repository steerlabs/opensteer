import { createId, HarnessIdSchema, type HarnessInstanceId } from "@opensteer/core";
import { expect, it } from "vitest";
import type { KnownAccount } from "./account-line.js";
import { settingsHere } from "./agent-home-settings-store.js";

const mac = createId("environment");
const cloud = createId("environment");
const linux = createId("environment");
const account = (
  environmentId: KnownAccount["environmentId"],
  driverKind = "claude",
  cameFrom: HarnessInstanceId | null = null,
): KnownAccount => ({
  cameFrom,
  driverKind: HarnessIdSchema.parse(driverKind),
  environmentId,
  id: createId("harnessInstance"),
  removedAt: null,
  sourceId: "own",
});
const kept = (
  out: readonly KnownAccount[],
  accounts: readonly KnownAccount[],
  main = cloud,
  mains = [mac, cloud],
) =>
  settingsHere({ backgroundModels: { excludedAccounts: out.map(({ id }) => id) } }, accounts, {
    main,
    mains: new Set(mains),
  }).backgroundModels!.excludedAccounts;

it("leaves settings.json as it is for somebody who never moved", () => {
  const [own, removed, other] = [
    account(mac),
    { ...account(mac), removedAt: new Date() },
    account(mac),
  ];
  const device = account(linux);
  const accounts = [own, removed, other, device];
  for (const named of accounts) expect(kept([named], accounts, mac, [mac])).toEqual([named.id]);
  const settings = {
    backgroundModels: { naming: [{ engine: HarnessIdSchema.parse("claude"), account: own.id }] },
    taskTitleInstructions: "Short",
  };
  expect(settingsHere(settings, accounts, { main: mac, mains: new Set([mac]) })).toEqual(settings);
});

it("means the account that took the named one's place, however often the person moved", () => {
  const first = account(mac);
  const second = account(cloud, "claude", first.id);
  const third = account(linux, "claude", second.id);
  const accounts = [third, second, first];
  const engine = HarnessIdSchema.parse("claude");
  const settings = {
    backgroundModels: { naming: [{ engine }, { engine, account: first.id }] },
  };
  for (const [main, there] of [
    [cloud, second],
    [linux, third],
    [mac, first],
  ] as const) {
    expect(settingsHere(settings, accounts, { main, mains: new Set([mac, cloud, linux]) })).toEqual(
      { backgroundModels: { naming: [{ engine }, { engine, account: there.id }] } },
    );
    expect(kept([first], accounts, main)).toEqual([...new Set([first.id, there.id])]);
  }
  // Written on the way, and back home.
  expect(kept([third], accounts, mac)).toEqual([third.id, first.id]);
});

it("keeps out whatever could be an account whose place is not known", () => {
  const [out, allowed] = [account(mac), account(mac)];
  const [unknown, theirs, otherEngine] = [
    account(cloud),
    account(cloud, "claude", allowed.id),
    account(cloud, "codex"),
  ];
  const accounts = [out, allowed, unknown, theirs, otherEngine];
  expect(kept([out], accounts)).toEqual([out.id, unknown.id]);
  // Back home, the one that others came from has a place of its own: it can't be the one meant.
  const madeThere = account(cloud);
  const nowhere = account(mac);
  expect(kept([madeThere], [allowed, theirs, madeThere, nowhere], mac)).toEqual([
    madeThere.id,
    nowhere.id,
  ]);
  // The person removed the one that took its place: nothing else is meant.
  const removed = { ...account(cloud, "claude", out.id), removedAt: new Date() };
  expect(kept([out], [...accounts, removed])).toEqual([out.id, removed.id]);
  // Of a device that never was the main computer, or of no account at all.
  const device = account(linux);
  expect(kept([device], [...accounts, device])).toEqual([device.id]);
  expect(kept([device], accounts)).toEqual([device.id]);
});
