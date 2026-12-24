import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { BrowserProfileId } from "@opensteer/core";
import type { CommandType } from "@opensteer/protocol/command-table";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HostedCatalog } from "../browser/hosted-catalog.js";
import { HostedAccount, HostedHome } from "../browser/hosted-home.js";
import { commandHome } from "./command-home.test-support.js";

/**
 * What an agent may do with a browser profile is decided by the person's grant and by nothing else:
 * the same where a computer keeps the profile and where it is a cloud browser.
 */
describe("An agent and the profiles of a computer and of the Cloud Computer", () => {
  const close: (() => Promise<unknown>)[] = [];
  let f: Awaited<ReturnType<typeof commandHome>>;
  let agents: Record<"full" | "below" | "everything", Client>;
  let cloud: HostedHome;
  let made = 0;
  /** What the Account answers to "make one", and what it saw when it was asked. */
  let onMake: (name: string) => Promise<object>;

  const keepCloud = async (browserId: string, name: string) => {
    const { host, machine, owner } = f;
    const { store } = host;
    const environments = [machine.environmentId];
    return (await HostedCatalog.create(
      store,
      browserId,
      owner,
      machine.runnerId,
      environments,
      () => {},
      name,
    ))!;
  };
  /** Runs the same on a Home whose computer keeps the profiles, and on a Cloud Computer. */
  const inBoth = async <T>(run: (place: "computer" | "cloud") => Promise<T>) => {
    const { browser } = f.host.runtime;
    browser.hosted = undefined;
    const computer = await run("computer");
    browser.hosted = cloud;
    return { computer, cloud: await run("cloud") };
  };
  const profile = async (place: "computer" | "cloud"): Promise<BrowserProfileId> => {
    if (place === "computer")
      return (
        await f.host.store.createBrowserProfile({
          name: "Work",
          ownerId: f.owner,
          homeRunnerId: f.machine.runnerId,
          idempotencyKey: randomUUID(),
        })
      ).id;
    return cloud.keep(await keepCloud("x-" + ++made, "Work")).catalog.profileId;
  };
  const selected = async (profileId: BrowserProfileId) =>
    (
      await f.connect({
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId }],
      })
    ).client;
  const send = async (client: Client, command: object) => {
    const answer = await f.call(client, "opensteer_command", { command, onPending: "return" });
    const { error, status } = (answer.structuredContent ?? {}) as {
      error?: { code: string };
      status?: string;
    };
    return { result: error?.code ?? status ?? "done", text: JSON.stringify(answer.content) };
  };
  const result = async (client: Client, command: object) => (await send(client, command)).result;
  /** The record of what an agent did, and by whom. */
  const recorded = async (type: CommandType) =>
    (
      await f.host.store.database
        .selectFrom("commands")
        .select("authoritySource")
        .where("type", "=", type)
        .execute()
    ).filter((row) => (row.authoritySource as { kind?: string } | null)?.kind === "mcp").length;
  const attempts = (type: CommandType) =>
    f.host.store.database
      .selectFrom("commandAttempts")
      .select("state")
      .where("type", "=", type)
      .orderBy("startedAt")
      .execute();

  beforeAll(async () => {
    f = await commandHome(close);
    agents = {
      full: await f.runFor("full-access", "profiles-full"),
      below: await f.runFor("approval-required", "profiles-below"),
      everything: (await f.connect({ scope: "everything" })).client,
    };
    const account = new HostedAccount(f.host.store, new URL("https://account.test"), vi.fn());
    account.call = async (action, body) =>
      action === "make" ? onMake((body as { name: string }).name) : { queued: true };
    cloud = new HostedHome(await keepCloud("main", "Personal"), account);
    cloud.room = 5;
    onMake = async (name) => {
      const browserId = "x-" + ++made;
      cloud.keep(await keepCloud(browserId, name));
      return { browser: { browserId, main: false, name } };
    };
  }, 120_000);
  afterAll(async () => {
    f.host.runtime.browser.hosted = undefined;
    cloud.close();
    for (const end of close) await end();
  });

  it("makes one", async () => {
    const create = (name: string) => ({ type: "browser.profile.create", input: { name } });
    const answers = await inBoth(async (place) => {
      const before = await recorded("browser.profile.create");
      const holds = await selected(await profile(place));
      // One agent has one ask for a new profile open at a time.
      const below = await f.runFor("approval-required", "making-below-" + place);
      return {
        full: await result(agents.full, create("Full " + place)),
        below: await result(below, create("Below " + place)),
        everything: await result(agents.everything, create("Everything " + place)),
        selected: await result(holds, create("Selected " + place)),
        recorded: (await recorded("browser.profile.create")) - before,
      };
    });
    expect(answers.cloud).toEqual(answers.computer);
    expect(answers.computer).toEqual({
      full: "done",
      below: "pending",
      everything: "done",
      selected: "pending",
      recorded: 2,
    });
    const names = (await f.host.runtime.browser.listAgentProfiles(f.owner)).map(({ name }) => name);
    for (const name of ["Full computer", "Everything computer", "Full cloud", "Everything cloud"])
      expect(names).toContain(name);
    expect(names.filter((name) => /^(?:Below|Selected)/u.test(name))).toEqual([]);
  });

  it("is written down before the Account is asked, and a lost answer stays unknown", async () => {
    f.host.runtime.browser.hosted = cloud;
    const client = agents.everything;
    const create = (name: string) => ({ type: "browser.profile.create", input: { name } });
    const last = async () => (await attempts("browser.profile.create")).at(-1)?.state;
    const answer = onMake;
    try {
      let seen: string | undefined;
      onMake = async () => {
        seen = await last();
        throw new Error("The answer was lost");
      };
      const refresh = (cloud.refresh = vi.fn(async () => {}));
      const lost = await send(client, create("Lost"));
      expect(seen).toBe("running");
      expect(await last()).toBe("unknown");
      expect(lost.text).toContain("may have happened");
      // The list may have it.
      expect(refresh).toHaveBeenCalled();
      onMake = async () => ({ noRoom: true, limit: 3 });
      const full = await send(client, create("Full up"));
      expect(await last()).toBe("failed");
      expect(full.text).toContain("This Cloud Computer has room for 3 browser profiles.");
    } finally {
      onMake = answer;
      delete cloud.refresh;
    }
  });

  it("renames one", async () => {
    const rename = (profileId: string) => ({
      type: "browser.profile.rename",
      profileId,
      name: "Office",
    });
    const answers = await inBoth(async (place) => {
      const before = await recorded("browser.profile.rename");
      const [one, other] = [await profile(place), await profile(place)];
      const holds = await selected(one);
      return {
        full: await result(agents.full, rename(one)),
        below: await result(agents.below, rename(one)),
        everything: await result(agents.everything, rename(one)),
        selected: await result(holds, rename(one)),
        other: await result(holds, rename(other)),
        recorded: (await recorded("browser.profile.rename")) - before,
      };
    });
    expect(answers.cloud).toEqual(answers.computer);
    expect(answers.computer).toEqual({
      full: "done",
      below: "pending",
      everything: "done",
      selected: "done",
      other: "not_found",
      recorded: 3,
    });
  });

  it("deletes one, and nobody the Cloud Computer's first", async () => {
    const remove = (profileId: string) => ({ type: "browser.profile.delete", profileId });
    const { store } = f.host;
    const answers = await inBoth(async (place) => {
      const before = await recorded("browser.profile.delete");
      const [one, two, three, other] = [
        await profile(place),
        await profile(place),
        await profile(place),
        await profile(place),
      ];
      const holds = await selected(three);
      const outcome = {
        full: await result(agents.full, remove(one)),
        below: await result(agents.below, remove(three)),
        everything: await result(agents.everything, remove(two)),
        selected: await result(holds, remove(three)),
        other: await result(holds, remove(other)),
        recorded: (await recorded("browser.profile.delete")) - before,
      };
      const kept = await Promise.all(
        [one, two, three, other].map((id) => store.getBrowserProfile(id, f.owner)),
      );
      return { ...outcome, kept: kept.map((row) => !!row) };
    });
    expect(answers.cloud).toEqual(answers.computer);
    expect(answers.computer).toEqual({
      full: "done",
      below: "pending",
      everything: "done",
      selected: "pending",
      other: "not_found",
      recorded: 2,
      kept: [false, false, true, true],
    });
    // The Account is to erase both, and is asked until it has.
    expect(await store.listHostedBrowserErasures(f.owner)).toHaveLength(2);
    const first = await send(agents.full, remove(cloud.main.catalog.profileId));
    expect(first.text).toContain("This profile belongs to the Cloud Computer.");
    expect((await attempts("browser.profile.delete")).at(-1)?.state).toBe("failed");
    expect(await store.getBrowserProfile(cloud.main.catalog.profileId, f.owner)).toBeTruthy();
  });
});
