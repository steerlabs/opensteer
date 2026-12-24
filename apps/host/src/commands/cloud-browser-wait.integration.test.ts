import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { isRaisedBeforeEffect } from "@opensteer/core";
import { AgentConnectionStore } from "@opensteer/database";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { browserNotOpened } from "../browser/browser-not-opened.js";
import { page } from "../browser/hosted-browser.test-support.js";
import { HostedCatalog } from "../browser/hosted-catalog.js";
import { HostedCdp } from "../browser/hosted-cdp.js";
import { HostedAccount, HostedHome } from "../browser/hosted-home.js";
import { commandHome } from "./command-home.test-support.js";

/**
 * What an agent hears of a cloud browser that does not open. "Nothing was done" is said only where
 * no command left the Home. Where one may have, the outcome is unknown, in the words of old.
 */
describe("An agent and a cloud browser that does not open", () => {
  const close: (() => Promise<unknown>)[] = [];
  let f: Awaited<ReturnType<typeof commandHome>>;
  let home: HostedHome;
  let work: HostedCatalog;
  let run: Client;
  let connected: Awaited<ReturnType<(typeof f)["connect"]>>;
  /** What the Account answers to an agent's request for the browser. */
  let answer: () => Promise<object>;
  let door: WebSocketServer;
  /** What the browser is asked, and whether it breaks off at a command instead of answering. */
  const heard: string[] = [];
  let breaksAt: string | undefined;
  const ticket = async () => {
    const { port } = door.address() as { port: number };
    return `ws://127.0.0.1:${port}/`;
  };

  const script = (client: Client, code: string) =>
    f.call(client, "browser_use", { profileId: work.profileId, code });
  const newPage = () =>
    `await newPage("https://example.test/", { profileId: ${JSON.stringify(work.profileId)} })`;
  const begin = async (client: Client) => {
    const { isError, content } = await script(client, 'print("here")');
    expect(isError, JSON.stringify(content)).not.toBe(true);
  };

  beforeAll(async () => {
    f = await commandHome(close);
    const { host, machine, owner } = f;
    await host.store.database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", machine.runnerId)
      .execute();
    const make = async (id: string, name: string) =>
      (await HostedCatalog.create(
        host.store,
        id,
        owner,
        machine.runnerId,
        [machine.environmentId],
        () => {},
        name,
      ))!;
    const account = new HostedAccount(host.store, new URL("https://account.test"), vi.fn());
    account.call = async (action) => (action === "agent" ? answer() : { queued: true });
    home = new HostedHome(await make("one", "Personal"), account);
    work = await make("x-two", "Work");
    home.keep(work);
    host.runtime.browser.hosted = home;
    await work.hint({ browserId: "x-two", tabs: [page("desk")], closed: [], visits: [] });
    run = await f.runFor("full-access", "cloud-browser-wait");
    connected = await f.connect({ scope: "everything" });
    // A connected agent opens tabs from work of its own.
    await begin(connected.client);

    door = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(door, "listening");
    door.on("connection", (socket) => {
      const pages = [{ ...page("desk"), targetId: "T-desk" }];
      socket.on("message", (data) => {
        const { id, method, params } = JSON.parse(data.toString());
        heard.push(method);
        if (method === breaksAt) return socket.terminate();
        const reply = (result: unknown) => socket.send(JSON.stringify({ id, result }));
        if (method === "Target.createTarget") {
          pages.push({ ...page("made"), targetId: "T-made" });
          return reply({ targetId: "T-made" });
        }
        if (method === "Opensteer.tabs") return reply({ tabs: pages });
        if (method === "Target.getTargets")
          return reply({
            targetInfos: pages.map((t) => ({ ...t, type: "page", attached: false })),
          });
        if (method === "Target.attachToTarget")
          return reply({ sessionId: "channel:" + params.targetId });
        return reply({});
      });
    });
  }, 120_000);
  beforeEach(() => {
    // A minute of patience, in a second.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      timeout(ms === 60_000 ? 1_200 : ms),
    );
    heard.length = 0;
    breaksAt = undefined;
    delete (home.ofBrowser("x-two") as { agent?: unknown }).agent;
  });
  afterAll(async () => {
    f.host.runtime.browser.hosted = undefined;
    home.close();
    for (const socket of door.clients) socket.terminate();
    door.close();
    for (const end of close) await end();
  });

  const target = () => ({
    kind: "page",
    url: "https://example.test/",
    profileId: work.profileId,
  });
  const attempt = async () =>
    (
      await f.host.store.database
        .selectFrom("commandAttempts")
        .select("state")
        .orderBy("startedAt", "desc")
        .executeTakeFirst()
    )?.state;
  const error = async (client: Client, tool: string, args: Record<string, unknown>) => {
    const { structuredContent, isError } = await f.call(client, tool, args);
    expect(isError).toBe(true);
    return structuredContent?.error;
  };
  const reachable = () => {
    home.ofBrowser("x-two")!.agent = ticket;
  };

  it.each([
    ["full", "No room for this cloud browser right now.", "Try again in a minute."],
    ["opening", "This cloud browser did not open in time.", "Try again."],
  ])("says that nothing was done while it waits (%s)", async (waiting, message, next) => {
    answer = async () => ({ waiting });
    const done = { code: "computer_offline", message: message + " Nothing was done.", next };
    const operationKey = randomUUID();
    expect(await error(run, "tab_open", { target: target(), operationKey })).toMatchObject(done);
    expect(await attempt()).toBe("failed");
    expect(
      await error(connected.client, "opensteer_command", {
        command: { type: "tab.open", target: target() },
      }),
    ).toMatchObject(done);
    expect(await attempt()).toBe("failed");
    // Each closed page has a word of its own.
    const [desk] = await f.host.store.database
      .selectFrom("personalTabs")
      .select("id")
      .where("profileId", "=", work.profileId)
      .execute();
    expect(
      (await f.call(run, "tab_close", { tabIds: [desk!.id] })).structuredContent,
    ).toMatchObject({
      closed: [],
      failed: [{ error: { code: "computer_offline", message, next } }],
    });
    expect(heard).toEqual([]);
    // The same request is good once the browser is there.
    reachable();
    const opened = await f.call(run, "tab_open", { target: target(), operationKey });
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
    expect(heard).toContain("Target.createTarget");
  });

  it("never says so of a script, which may have done something before", async () => {
    answer = async () => ({ waiting: "full" });
    const { structuredContent, content } = await script(connected.client, newPage());
    expect(structuredContent).toMatchObject({
      status: "failed",
      next: "Earlier steps may have taken effect. Check the current state before trying again.",
      error: {
        code: "runner_offline",
        message: "No room for this cloud browser right now.",
        next: "Try again in a minute.",
      },
    });
    expect(JSON.stringify(content)).not.toContain("Nothing was done");
    expect(heard).toEqual([]);
  });

  it("leaves unknown what the browser may have done", async () => {
    reachable();
    breaksAt = "Target.createTarget";
    const unknown = {
      code: "outcome_unknown",
      message: "This change may have happened. Check before trying again.",
      next: "Observe before repeating an effectful call.",
    };
    expect(await error(run, "tab_open", { target: target() })).toEqual(unknown);
    expect(await attempt()).toBe("unknown");
    expect(heard.filter((method) => method === breaksAt)).toHaveLength(1);
    expect((await script(connected.client, newPage())).structuredContent).toMatchObject({
      status: "unknown",
      error: {
        code: "outcome-unknown",
        message:
          "The browser did not confirm the outcome. The action may have happened. Observe the page before trying again.",
      },
    });
    breaksAt = "Target.closeTarget";
    const [desk] = await f.host.store.database
      .selectFrom("personalTabs")
      .select("id")
      .where("profileId", "=", work.profileId)
      .execute();
    expect(await error(run, "tab_close", { tabIds: [desk!.id] })).toEqual({
      ...unknown,
      message:
        "The browser did not confirm the outcome. The action may have happened. Observe the page before trying again.",
    });
  });

  it("proves nothing of a connection that was used before", async () => {
    const attached = (grant: () => Promise<string>) =>
      new HostedCdp({
        catalog: work,
        grant,
        authorize: async () => {},
        onEvent: () => {},
        targets: async () => {},
      });
    const refused = async () => {
      throw browserNotOpened(true);
    };
    const proved = (cdp: HostedCdp) => cdp.open().then(() => undefined, isRaisedBeforeEffect);
    expect(await proved(attached(refused))).toBe(true);
    let grant = ticket;
    const used = attached(() => grant());
    await used.open();
    expect(heard).not.toEqual([]);
    grant = refused;
    for (const socket of door.clients) socket.terminate();
    await expect.poll(() => proved(used)).toBe(false);
    used.close();
  });

  it("tells an agent that lost its access meanwhile nothing of the browser", async () => {
    const connections = new AgentConnectionStore(f.host.store.database);
    const narrowed = await f.connect({
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId: work.profileId }],
    });
    await begin(narrowed.client);
    let asked = 0;
    answer = async () => {
      if (++asked === 1)
        await connections.update(f.owner, {
          connectionId: narrowed.id,
          expectedRevision: 1,
          grant: { scope: "selected", tasks: false, resources: [] },
        });
      return { waiting: "full" };
    };
    const { content } = await script(narrowed.client, newPage());
    expect(asked).toBeGreaterThan(0);
    expect(JSON.stringify(content)).not.toMatch(/room|in time|Nothing was done/u);
  });
});
