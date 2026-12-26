import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManualClock } from "@opensteer/shared/test-support/clock";
import { expect, it, vi, type TestContext } from "vitest";
import {
  PluginListings,
  type PluginListingsOptions,
  type WantedListing,
} from "./plugin-listings.js";

const minute = 60_000;
const day = 24 * 60 * minute;
const listing = (plugin: string, ...accounts: string[]): WantedListing => ({
  key: `${plugin}:${accounts.join("+")}`,
  plugin,
  accounts,
});

/** The Home's own preparing over an engine that lists every plugin but those that are broken. */
async function setup(test: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "plugin-listings-"));
  test.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const clock = new ManualClock(day);
  const home = { wanted: [] as WantedListing[], broken: new Set<string>() };
  const prepare = vi.fn<PluginListingsOptions["service"]["prepareTools"]>(
    async ({ plugin, accounts }) => accounts.map(() => !home.broken.has(plugin)),
  );
  const start = () => {
    const listings = new PluginListings({
      service: { prepareTools: prepare },
      wanted: async () => home.wanted,
      file: join(directory, "plugins", "listings.json"),
      clock,
      onError: (error) => {
        throw error;
      },
    });
    test.onTestFinished(() => listings.close());
    listings.start();
    return listings;
  };
  /** Which sets were prepared since the last look, as `plugin:accounts`. */
  const prepared = () =>
    prepare.mock.calls
      .splice(0)
      .flatMap(([{ plugin, accounts }]) => accounts.map((set) => `${plugin}:${set.join("+")}`))
      .sort();
  return { clock, home, prepare, prepared, start };
}

it("prepares a set once, whatever wakes it, and only the new one after a change", async (test) => {
  const { home, prepared, start } = await setup(test);
  home.wanted = [listing("mail", "work"), listing("mail", "work", "own"), listing("notes")];
  const listings = start();
  await listings.idle();
  expect(prepared()).toEqual(["mail:work", "mail:work+own", "notes:"]);
  listings.wake();
  await listings.idle();
  expect(prepared()).toEqual([]);

  // A rule took an account out.
  home.wanted = [listing("mail", "own"), listing("notes")];
  listings.wake();
  await listings.idle();
  expect(prepared()).toEqual(["mail:own"]);
});

it("prepares each again every day, and leaves a fresh one alone when the Home starts", async (test) => {
  const { clock, home, prepared, start } = await setup(test);
  home.wanted = [listing("mail", "work")];
  const first = start();
  await first.idle();
  expect(prepared()).toEqual(["mail:work"]);
  await first.close();

  clock.advanceBy(day - minute);
  const second = start();
  await second.idle();
  expect(prepared()).toEqual([]);
  // Nobody wakes it. The engine would drop the listing after seven days.
  for (let at = 0; at < 8; at += 1) {
    clock.advanceBy(at === 0 ? minute : day);
    await second.idle();
    expect(prepared()).toEqual(["mail:work"]);
  }
});

it("prepares a plugin's listings again when it dropped what they were made from", async (test) => {
  const { clock, home, prepared, start } = await setup(test);
  home.wanted = [listing("mail", "work"), listing("notes")];
  const listings = start();
  await listings.idle();
  prepared();
  // Told late of a change from before they were made.
  await listings.dropped("mail", clock.now() - minute);
  await listings.idle();
  expect(prepared()).toEqual([]);
  await listings.dropped("mail", clock.now());
  await listings.idle();
  expect(prepared()).toEqual(["mail:work"]);
});

it("lets no slow or broken plugin hold another up, and tries a broken one again less and less", async (test) => {
  const { clock, home, prepare, prepared, start } = await setup(test);
  const slow = Promise.withResolvers<boolean[]>();
  prepare.mockImplementationOnce(() => slow.promise);
  home.wanted = [listing("slow"), listing("broken"), listing("mail"), listing("notes")];
  home.broken.add("broken");
  const listings = start();
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(4));
  slow.resolve([true]);
  await listings.idle();
  prepared();

  for (const wait of [1, 2, 4]) {
    clock.advanceBy(wait * minute - 1);
    // A change elsewhere is no reason to try it sooner.
    listings.wake();
    await listings.idle();
    expect(prepared()).toEqual([]);
    clock.advanceBy(1);
    await listings.idle();
    expect(prepared()).toEqual(["broken:"]);
  }
  home.broken.clear();
  clock.advanceBy(8 * minute);
  await listings.idle();
  expect(prepared()).toEqual(["broken:"]);
  clock.advanceBy(60 * minute);
  await listings.idle();
  expect(prepared()).toEqual([]);
});

it("leaves the engine alone while no agent is connected", async (test) => {
  const { prepared, start } = await setup(test);
  await start().idle();
  expect(prepared()).toEqual([]);
});

it("waits for no plugin once the Home stops, and holds nothing against those it did not wait for", async (test) => {
  const { home, prepare, prepared, start } = await setup(test);
  home.wanted = [listing("mail", "work"), listing("notes")];
  // The engine answers a cancelled call; a plugin that is still at it never does.
  prepare.mockImplementation(
    (_input, _caller, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  );
  const first = start();
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
  await first.close();
  prepared();

  prepare.mockImplementation(async ({ accounts }) => accounts.map(() => true));
  await start().idle();
  expect(prepared()).toEqual(["mail:work", "notes:"]);
});
