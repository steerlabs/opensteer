import { once } from "node:events";
import { createId } from "@opensteer/core";
import { AgentConnectionStore } from "@opensteer/database";
import { describeStore, type StoreFixture } from "@opensteer/database/test-support/store";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import { WebSocketServer } from "ws";
import { BrowserService } from "./browser-service.js";
import { page } from "./hosted-browser.test-support.js";
import { HostedCatalog, hostedProfileName } from "./hosted-catalog.js";
import { HostedAccount, HostedHome } from "./hosted-home.js";

/** A Home with two cloud browsers, "Personal" (the main one) and "Work", each with a page open. */
async function twoBrowsers(storeFixture: StoreFixture, key: string) {
  const run = await storeFixture.startRunFixture(key);
  const { store, database } = storeFixture;
  const { userId: ownerId, runnerId, environmentId, threadId } = run;
  await database
    .updateTable("runners")
    .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
    .where("id", "=", runnerId)
    .execute();
  const make = (browserId: string, name: string) =>
    HostedCatalog.create(store, browserId, ownerId, runnerId, [environmentId], () => {}, name);
  const [personal, work] = [await make("one", "Personal"), await make("two", "Work")];
  const browser = new BrowserService({
    deploymentId: createId("deployment"),
    hostOrigin: new URL("https://host.test"),
    repository: store,
    tabs: personal.tabs,
    tabPlaces: { write: (input) => store.recordRunTabPlace(input), notice: () => {} },
    signer: {} as never,
    personal: true,
    onSessionsChanged: () => {},
    targetResolver: { placements: () => [], resolve: () => undefined },
  });
  const account = new HostedAccount(store, new URL("https://account.test"), vi.fn());
  const call = vi.spyOn(account, "call").mockResolvedValue({ queued: true });
  const home = new HostedHome(personal, account);
  home.keep(work);
  browser.hosted = home;

  // The browser service: each browser at an address of its own, with pages of its own.
  const inventory: Record<string, ReturnType<typeof target>[]> = {
    one: [target("mail")],
    two: [target("desk")],
  };
  function target(id: string) {
    return { ...page(id), targetId: "T-" + id };
  }
  const door = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(door, "listening");
  const address = door.address() as { port: number };
  const tickets = new Map(
    [personal, work].map(({ browserId }) => [
      browserId,
      vi
        .spyOn(home.ofBrowser(browserId)!, "agent")
        .mockResolvedValue(`ws://127.0.0.1:${address.port}/${browserId}`),
    ]),
  );
  door.on("connection", (socket, request) => {
    const pages = inventory[request.url!.slice(1)]!;
    socket.on("message", (data) => {
      const { id, method, params } = JSON.parse(data.toString());
      const answer = (result: unknown) => socket.send(JSON.stringify({ id, result }));
      if (method === "Target.createTarget") {
        pages.push(target("made"));
        return answer({ targetId: "T-made" });
      }
      if (method === "Opensteer.tabs") return answer({ tabs: pages });
      if (method === "Target.getTargets")
        return answer({
          targetInfos: pages.map((t) => ({ ...t, type: "page", attached: false })),
        });
      if (method === "Target.attachToTarget")
        return answer({ sessionId: "channel:" + params.targetId });
      return answer({});
    });
  });
  for (const [catalog, id] of [
    [personal, "mail"],
    [work, "desk"],
  ] as const)
    await catalog.hint({ browserId: catalog.browserId, tabs: [page(id)], closed: [], visits: [] });

  const authority = { ownerId, agentBindingId: "run:" + run.run.id };
  return {
    run,
    ownerId,
    runnerId,
    store,
    database,
    browser,
    home,
    account,
    call,
    personal,
    work,
    tickets,
    inventory,
    make,
    authority,
    agent: { ...authority, owner: { kind: "task" as const, threadId } },
    actor: {
      kind: "browser-binding" as const,
      authority,
      owner: { kind: "task" as const, threadId },
    },
    close: async () => {
      for (const socket of door.clients) socket.terminate();
      door.close();
      home.close();
      await browser.close();
    },
  };
}
const titles = (answer: unknown) =>
  (answer as { targetInfos: { targetId: string }[] }).targetInfos.map((t) => t.targetId);

describeStore("Several cloud browsers of one Home", (it) => {
  it("gives work the browser of its profile, and never another", async ({ storeFixture }) => {
    const f = await twoBrowsers(storeFixture, "two-cloud-browsers");
    const { browser, authority } = f;
    try {
      for (const [catalog, id] of [
        [f.personal, "mail"],
        [f.work, "desk"],
      ] as const) {
        const { profileId, sessionId, browserId } = catalog;
        const opened = await browser.openAgentSession({ ...authority, profileId });
        expect(opened.session).toMatchObject({ id: sessionId, profileId });
        const again = await browser.openAgentSession({ ...authority, sessionId });
        expect(again.session.id).toBe(sessionId);
        // A script's own connection, and a browser client's.
        const relay = await browser.attachCdpForAgent({ ...authority, sessionId }, () => {});
        expect(titles(await relay.request({ method: "Target.getTargets" }))).toEqual(["T-" + id]);
        const { ticket } = await browser.issueStandardCdpTicket({
          authority,
          browserSessionId: sessionId,
          mode: "session",
        });
        const claims = browser.standardCdpTickets.consume(ticket)!;
        expect(claims.facts).toMatchObject({ profileId, profileBindingId: browserId });
        const link = await browser.attachStandardCdpForAgent(claims, new AbortController().signal);
        const reply = Promise.withResolvers<Buffer>();
        link.onFrame(reply.resolve);
        await link.send(Buffer.from(JSON.stringify({ id: 1, method: "Target.getTargets" })));
        expect(titles(JSON.parse((await reply.promise).toString()).result)).toEqual(["T-" + id]);
        relay.close();
        // What a person asks about a page is answered by the browser it is in.
        const tabId = catalog.id(id);
        await expect(
          browser.readContextCandidate(f.ownerId, { sessionId, tabId }),
        ).resolves.toMatchObject({ sessionId, tabId });
        const other = catalog === f.work ? f.personal.id("mail") : f.work.id("desk");
        await expect(
          browser.readContextCandidate(f.ownerId, { sessionId, tabId: other }),
        ).rejects.toThrow();
        const row = (await catalog.tabs.get(f.ownerId, tabId))!;
        await expect(browser.pageTabs.bindBrowserScript!(f.actor, row)).resolves.toMatchObject({
          tabId,
          sessionId,
        });
        await expect(browser.pageTabs.activate(f.ownerId, row, "activate")).resolves.toMatchObject({
          sessionId,
        });
      }
      // By name, as an agent asks.
      const made = await browser.openAgentTab(f.agent, {
        identity: { kind: "profile", profile: "Work" },
        operationKey: "made",
        url: "https://example.test/made",
      });
      expect(made).toMatchObject({ tabId: f.work.id("made"), sessionId: f.work.sessionId });
      expect(f.inventory.one).toHaveLength(1);
      // Ending one leaves the other.
      expect(await browser.closeAgentSession({ ...authority, sessionId: f.work.sessionId })).toBe(
        f.work.sessionId,
      );
      const held = await f.store.listActiveBrowserSessionsForAgentBinding(authority.agentBindingId);
      expect(held.map(({ id }) => id)).toEqual([f.personal.sessionId]);
      // Off for this computer is off in all of its browsers.
      f.call.mockClear();
      await browser.disableAgentAccess(f.runnerId);
      await vi.waitFor(() =>
        expect(f.call).toHaveBeenCalledWith("end", { deviceSessionId: null }, expect.anything()),
      );
    } finally {
      await f.close();
    }
  });

  it("keeps an agent allowed in one profile out of the other", async ({ storeFixture }) => {
    const f = await twoBrowsers(storeFixture, "one-of-two-cloud-browsers");
    const { browser, authority, database } = f;
    try {
      const connections = new AgentConnectionStore(database);
      const connection = await connections.create({
        userId: f.ownerId,
        label: "Work agent",
        clientName: "Work agent",
        accessMode: "full-access",
        resource: "http://127.0.0.1/mcp",
        expiresAt: new Date(Date.now() + 60 * 60 * 1_000),
        grant: {
          scope: "selected",
          tasks: true,
          resources: [{ kind: "browser-profile", profileId: f.work.profileId }],
        },
      });
      expect(await connections.connect(connection.id, { accessHash: "work-agent" })).toBe(true);
      await database
        .updateTable("runs")
        .set({ connectionId: connection.id })
        .where("id", "=", f.run.run.id)
        .execute();
      const { personal, work } = f;
      const allowed = await browser.openAgentSession({ ...authority, profileId: work.profileId });
      expect(allowed.session.id).toBe(work.sessionId);
      const mail = (await personal.tabs.get(f.ownerId, personal.id("mail")))!;
      for (const [road, attempt] of Object.entries({
        profile: () => browser.openAgentSession({ ...authority, profileId: personal.profileId }),
        session: () => browser.openAgentSession({ ...authority, sessionId: personal.sessionId }),
        tab: () =>
          browser.openAgentTab(f.agent, {
            identity: { kind: "profile", profile: personal.profileId },
            operationKey: "personal",
          }),
        name: () =>
          browser.openAgentTab(f.agent, {
            identity: { kind: "profile", profile: "Personal" },
            operationKey: "personal-by-name",
          }),
        script: () => browser.pageTabs.bindBrowserScript!(f.actor, mail),
        relay: () =>
          browser.attachCdpForAgent({ ...authority, sessionId: personal.sessionId }, () => {}),
        client: () =>
          browser.issueStandardCdpTicket({
            authority,
            browserSessionId: personal.sessionId,
            mode: "session",
          }),
        "a page of it in the other's session": () =>
          browser.issueStandardCdpTicket({
            authority,
            browserSessionId: work.sessionId,
            mode: "session",
            seedTabId: personal.id("mail"),
          }),
      }))
        await expect(attempt(), road).rejects.toThrow();
      expect(f.tickets.get("one")).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it("names the browser to an Account that keeps a list, and always when it has two", async ({
    storeFixture,
  }) => {
    const f = await twoBrowsers(storeFixture, "named-cloud-browsers");
    const { account, call } = f;
    try {
      // The spies stand for the browser service above. These ask the Account.
      for (const ticket of f.tickets.values()) ticket.mockRestore();
      call.mockImplementation(async () => ({ url: "wss://browsers.example/ticket" }));
      const bodies = () => call.mock.calls.map(([action, body]) => [action, body]);
      const alone = new HostedHome(f.personal, account);
      call.mockClear();
      await alone.main.agent();
      expect(bodies()).toEqual([["agent", {}]]);
      account.lists = true;
      call.mockClear();
      await alone.main.agent();
      expect(bodies()).toEqual([["agent", { browserId: "one" }]]);
      // Before any answer.
      account.lists = undefined;
      call.mockClear();
      await f.home.main.agent();
      await f.home.ofBrowser("two")!.agent();
      expect(bodies()).toEqual([
        ["agent", { browserId: "one" }],
        ["agent", { browserId: "two" }],
      ]);
      alone.close();
      // An Account that went back to an earlier version takes no name, and has the main one only.
      const refused = vi.fn();
      f.home.onRefused = refused;
      account.lists = false;
      call.mockClear();
      await f.home.main.agent();
      await expect(f.home.ofBrowser("two")!.agent()).rejects.toMatchObject({
        code: "runner_offline",
      });
      expect(bodies()).toEqual([["agent", {}]]);
      account.lists = true;
      expect(refused).toHaveBeenCalledTimes(1);
      refused.mockClear();
      call.mockRejectedValueOnce(new Error("refused"));
      await expect(f.home.main.agent()).rejects.toThrow("refused");
      call.mockResolvedValueOnce({ closed: true });
      await expect(f.home.main.agent()).rejects.toMatchObject({ code: "runner_offline" });
      expect(refused).toHaveBeenCalledTimes(2);

      const session = createId("authSession");
      const now = new Date();
      const expiresAt = new Date(+now + 60_000);
      await f.database
        .insertInto("authSessions")
        .values({
          id: session,
          token: session,
          userId: f.ownerId,
          absoluteExpiresAt: expiresAt,
          createdAt: now,
          expiresAt,
          ipAddress: null,
          userAgent: null,
          deviceLabel: "Device",
          lastSeenAt: now,
          updatedAt: now,
        })
        .execute();
      refused.mockClear();
      call.mockReset().mockResolvedValue({ url: "https://browsers.example/page" });
      const open = (browserId: string) =>
        f.home.open(f.ownerId, session, { watch: false, browserId });
      expect(await open("two")).toEqual({ url: "https://browsers.example/page" });
      expect(call.mock.calls[0]!.slice(0, 2)).toEqual([
        "open",
        expect.objectContaining({ browserId: "two", deviceSessionId: session }),
      ]);
      await expect(open("three")).rejects.toMatchObject({ code: "not_found" });
      expect(call).toHaveBeenCalledTimes(1);
      expect(refused).not.toHaveBeenCalled();
      call.mockResolvedValue({ closed: true });
      expect(await open("two")).toEqual({ closed: true });
      call.mockRejectedValue(new Error("refused"));
      await expect(open("two")).rejects.toMatchObject({ code: "runner_offline" });
      expect(refused).toHaveBeenCalledTimes(2);
      // Of an earlier Account, the second browser is not even asked for.
      account.lists = false;
      call.mockReset().mockResolvedValue({ url: "https://browsers.example/page" });
      await expect(open("two")).rejects.toMatchObject({ code: "runner_offline" });
      expect(call).not.toHaveBeenCalled();
      expect(await open("one")).toEqual({ url: "https://browsers.example/page" });
      expect(call.mock.calls[0]![1]).not.toHaveProperty("browserId");
    } finally {
      await f.close();
    }
  });

  it("shows one row for the computer, and says what is missing without losing a tab", async ({
    storeFixture,
  }) => {
    const f = await twoBrowsers(storeFixture, "missing-cloud-browser");
    const { browser, home, personal, work } = f;
    const place = ({ browserId, computerId, profileId }: HostedCatalog) => ({
      browserId,
      computerId,
      profileId,
    });
    const placements = () => browser.resourcePlacements([f.runnerId]);
    const states = async () => {
      const { rows } = await work.tabs.snapshot(f.ownerId);
      const found = await browser.pageTabs.states!(f.ownerId, rows, f.database);
      return Object.fromEntries(
        [personal.id("mail"), work.id("desk")].map((id) => [id, found.get(id)]),
      );
    };
    try {
      expect(placements()).toEqual([
        expect.objectContaining({ hosted: place(personal), hostedOthers: [place(work)] }),
      ]);
      expect(await states()).toMatchObject({
        [personal.id("mail")]: { state: "open" },
        [work.id("desk")]: { state: "open" },
      });
      home.ofBrowser("two")!.missing = "unlisted";
      expect(placements()[0]!.hostedOthers).toEqual([{ ...place(work), missing: "unlisted" }]);
      expect(await states()).toMatchObject({
        [personal.id("mail")]: { state: "open" },
        [work.id("desk")]: { state: "asleep" },
      });
      home.ofBrowser("two")!.missing = "erased";
      expect(await states()).toMatchObject({
        [personal.id("mail")]: { state: "open" },
        [work.id("desk")]: {
          state: "unavailable",
          unavailableReason: "This cloud browser was erased.",
        },
      });

      // The main one is the computer's. Another goes when the person says so, once it is missing.
      const remove = (profileId: typeof work.profileId) =>
        browser.deleteProfile({ ownerId: f.ownerId, profileId });
      await expect(remove(personal.profileId)).rejects.toMatchObject({ code: "conflict" });
      home.ofBrowser("two")!.missing = undefined;
      await expect(remove(work.profileId)).rejects.toMatchObject({ code: "conflict" });
      home.ofBrowser("two")!.missing = "erased";
      await remove(work.profileId);
      expect(placements()[0]).not.toHaveProperty("hostedOthers");
      const { rows } = await work.tabs.snapshot(f.ownerId);
      expect(rows.map(({ id }) => id)).toEqual([personal.id("mail")]);
    } finally {
      await f.close();
    }
  });

  it("puts away only a profile nothing was ever in, and brings one back that is named again", async ({
    storeFixture,
  }) => {
    const f = await twoBrowsers(storeFixture, "put-away-cloud-browsers");
    const { store, ownerId, runnerId } = f;
    try {
      const putAway = (browserId: string) =>
        store.putAwayEmptyHostedBrowserProfile({
          browserId,
          ownerId,
          givenName: hostedProfileName,
        });
      const listed = async () => (await store.listBrowserProfiles(ownerId)).map(({ name }) => name);
      const empty = await f.make("empty", hostedProfileName);
      const named = await f.make("named", hostedProfileName);
      await f.browser.renameProfile({ ownerId, profileId: named.profileId, name: "Shopping" });
      const visited = await f.make("visited", hostedProfileName);
      const once = { ...page("gone"), documentId: "doc" };
      await visited.hint({ browserId: "visited", tabs: [once], closed: [], visits: [] });
      await visited.hint({ browserId: "visited", tabs: [], closed: ["gone"], visits: [] });
      for (const browserId of ["one", "two", "named", "visited"])
        expect([browserId, await putAway(browserId)]).toEqual([browserId, false]);
      expect(await putAway("empty")).toBe(true);
      expect(await putAway("empty")).toBe(false);
      expect((await listed()).sort()).toEqual(
        [hostedProfileName, "Personal", "Shopping", "Work"].sort(),
      );
      const back = await store.returnHostedBrowserProfile({
        browserId: "empty",
        ownerId,
        runnerId,
      });
      expect(back).toMatchObject({ id: empty.profileId, name: hostedProfileName });
      expect(await listed()).toHaveLength(5);
      expect(
        await store.returnHostedBrowserProfile({ browserId: "never", ownerId, runnerId }),
      ).toBeUndefined();
      // The same browser keeps its profile and its name, however often it is made.
      expect((await f.make("two", "Another name")).profileId).toBe(f.work.profileId);
      expect((await f.make("named", hostedProfileName)).profileName).toBe("Shopping");
    } finally {
      await f.close();
    }
  });
});
