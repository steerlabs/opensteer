import { checkAttachment, checkDepartedInput } from "./attachment-contract.test-support.js";
import { once } from "node:events";
import { createId, everythingAgentGrant } from "@opensteer/core";
import {
  AgentConnectionStore,
  agentWorkBinding,
  openAgentWork,
  TriggerStore,
} from "@opensteer/database";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { describeStore, type StoreFixture } from "@opensteer/database/test-support/store";
import { BrowserPlacementSchema } from "@opensteer/protocol";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import { WebSocketServer } from "ws";
import { BrowserService } from "./browser-service.js";
import { page } from "./hosted-browser.test-support.js";
import { mainBrowserName } from "@opensteer/control-plane-protocol/browser-exit";
import { HostedCatalog, hostedProfileName } from "./hosted-catalog.js";
import { HostedAccount, HostedHome } from "./hosted-home.js";

/** A Home with two cloud browsers, "Personal" (the main one) and "Work", each with a page open. */
async function twoBrowsers(storeFixture: StoreFixture, key: string, holdCreate?: () => void) {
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
  const [personal, work] = [(await make("one", "Personal"))!, (await make("x-two", "Work"))!];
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
    "x-two": [target("desk")],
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
  const inputs = vi.fn();
  door.on("connection", (socket, request) => {
    const pages = inventory[request.url!.slice(1)]!;
    socket.on("message", (data) => {
      const { id, method, params } = JSON.parse(data.toString());
      const answer = (result: unknown) => socket.send(JSON.stringify({ id, result }));
      if (method === "Input.dispatchKeyEvent") {
        inputs();
        const targetInfo = { type: "iframe", targetId: "frame", parentId: pages[0]!.targetId };
        socket.send(JSON.stringify({ method: "Target.targetCreated", params: { targetInfo } }));
        socket.send(
          JSON.stringify({ method: "Target.targetDestroyed", params: { targetId: "frame" } }),
        );
        return;
      }
      if (method === "Target.createTarget") {
        if (holdCreate) return holdCreate();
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
      if (method === "Target.createBrowserContext") return answer({ browserContextId: "own" });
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
    inputs,
    inventory,
    make,
    authority,
    agent: { ...authority, owner: { kind: "task" as const, threadId } },
    actor: {
      kind: "browser-binding" as const,
      authority,
      owner: { kind: "task" as const, threadId },
    },
    connections: () => door.clients.size,
    disconnect: () => {
      for (const socket of door.clients) socket.terminate();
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
  it("keeps the attachment contract for departed input in the cloud", async ({ storeFixture }) => {
    const f = await twoBrowsers(storeFixture, "cloud-departed");
    try {
      const { sessionId } = f.work;
      await f.browser.openAgentSession({ ...f.authority, sessionId });
      const relay = await f.browser.attachCdpForAgent({ ...f.authority, sessionId }, () => {});
      await checkDepartedInput(relay, "T-desk");
      expect(f.inputs).toHaveBeenCalledTimes(1);
      relay.close();
    } finally {
      await f.close();
    }
  });

  for (const end of ["disconnect", "close"])
    it("keeps the attachment contract in the cloud at " + end, async ({ storeFixture }) => {
      const writes = vi.fn();
      const f = await twoBrowsers(storeFixture, "cloud-attachment", writes);
      try {
        const { sessionId } = f.work;
        await f.browser.openAgentSession({ ...f.authority, sessionId });
        const relay = await f.browser.attachCdpForAgent({ ...f.authority, sessionId }, () => {});
        await checkAttachment(
          relay,
          "T-desk",
          () => writes.mock.calls.length,
          () => {
            if (end === "close") relay.close();
            else f.disconnect();
            return "unknown";
          },
        );
      } finally {
        await f.close();
      }
    });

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

  it("confirms the close of a page its browser no longer has, to the person and to an agent", async ({
    storeFixture,
  }) => {
    const f = await twoBrowsers(storeFixture, "closed-unheard");
    const confirm = f.browser.pageTabs.confirmHostedClose!;
    const person = { kind: "person", ownerId: f.ownerId } as const;
    try {
      const row = (await f.work.tabs.get(f.ownerId, f.work.id("desk")))!;
      await f.browser.openAgentSession({ ...f.authority, sessionId: f.work.sessionId });
      // An open page asks the person itself before it goes.
      await expect(confirm(person, row)).rejects.toThrow("Close this page in the cloud browser.");
      f.inventory["x-two"] = [];
      await expect(confirm(person, row)).resolves.toBeUndefined();
      await expect(confirm(f.actor, row)).resolves.toBeUndefined();
      // None of these questions keeps the browser awake.
      await vi.waitFor(() => expect(f.connections()).toBe(0));
      // Who gets no answer of the browser knows nothing of its pages.
      f.tickets.get("x-two")!.mockRejectedValue(new Error("no answer"));
      await expect(confirm(person, row)).rejects.toThrow();
      await expect(confirm(f.actor, row)).rejects.toThrow();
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
      // Nor does it learn anything about a browser it was not given.
      const refusal = () =>
        browser
          .openAgentSession({ ...authority, profileId: personal.profileId })
          .then(String, (error: Error) => [error.name, error.message]);
      const before = await refusal();
      f.home.main.missing = "unlisted";
      expect(await refusal()).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it("lets another agent do nothing more over what it has open once the company allows none", async ({
    storeFixture,
  }) => {
    const f = await twoBrowsers(storeFixture, "agent-with-a-browser-and-a-limit");
    const { browser, database, ownerId, personal } = f;
    try {
      const connections = new AgentConnectionStore(database);
      const { id: connectionId } = await connections.create({
        userId: ownerId,
        label: "Outside agent",
        clientName: "Outside agent",
        accessMode: "full-access",
        resource: "http://127.0.0.1/mcp",
        expiresAt: new Date(Date.now() + 60 * 60 * 1_000),
        grant: everythingAgentGrant,
      });
      await connections.connect(connectionId, { accessHash: "outside-agent" });
      const { generation } = await openAgentWork(database, { connectionId, userId: ownerId });
      const authority = { ownerId, agentBindingId: agentWorkBinding(connectionId, generation) };
      const session = { ...authority, sessionId: personal.sessionId };
      await browser.openAgentSession(session);
      const { tabId } = await browser.openAgentTab(
        { ...authority, owner: { kind: "agent", connectionId } },
        { identity: { kind: "profile", profile: personal.profileId }, operationKey: "its own" },
      );
      const { ticket } = await browser.issueStandardCdpTicket({
        authority,
        browserSessionId: personal.sessionId,
        mode: "session",
        seedTabId: tabId,
      });
      const client = await browser.attachStandardCdpForAgent(
        browser.standardCdpTickets.consume(ticket)!,
        new AbortController().signal,
      );
      const relay = await browser.attachCdpForAgent(session, () => {});
      const roads = {
        "its open client": () => client.reauthorize(),
        "a command over its open connection": () => relay.request({ method: "Target.getTargets" }),
        "a new session": () => browser.openAgentSession(session),
      };
      const answers = () =>
        Promise.all(
          Object.values(roads).map((road) =>
            road().then(
              () => "goes on",
              () => "refused",
            ),
          ),
        );
      const all = (answer: string) => Object.values(roads).map(() => answer);
      const limited = (limits: object) =>
        putCompanyInForce(database, { name: "Acme", limits: { ...limits } });
      expect(await answers()).toEqual(all("goes on"));
      limited({ companyOnly: ["computers"] });
      expect(await answers()).toEqual(all("goes on"));
      limited({ companyOnly: ["agents"] });
      expect(await answers()).toEqual(all("refused"));
      // Its work ends as a narrowed grant ends it: what it had open is over for good. With the limit
      // gone its next call opens new work, in the same browser and without signing in again.
      await connections.endAllWork();
      await f.store.driveConnectionCleanups();
      putCompanyInForce(database, null);
      expect(await answers()).toEqual(all("refused"));
      const next = await openAgentWork(database, { connectionId, userId: ownerId });
      expect(next.generation).toBeGreaterThan(generation);
      const anew = { ownerId, agentBindingId: agentWorkBinding(connectionId, next.generation) };
      await browser.openAgentSession({ ...anew, sessionId: personal.sessionId });
      const another = await browser.attachCdpForAgent(
        { ...anew, sessionId: personal.sessionId },
        () => {},
      );
      expect(titles(await another.request({ method: "Target.getTargets" }))).toContain("T-mail");
      const { ticket: nextTicket } = await browser.issueStandardCdpTicket({
        authority: anew,
        browserSessionId: personal.sessionId,
        mode: "session",
        seedTabId: tabId,
      });
      const reopened = await browser.attachStandardCdpForAgent(
        browser.standardCdpTickets.consume(nextTicket)!,
        new AbortController().signal,
      );
      await reopened.reauthorize();
      reopened.close();
      client.close();
    } finally {
      await f.close();
    }
  });

  it("asks for the browser it means by name, before any answer too", async ({ storeFixture }) => {
    const f = await twoBrowsers(storeFixture, "named-cloud-browsers");
    const { account, call } = f;
    try {
      // The spies stand for the browser service above. These ask the Account.
      for (const ticket of f.tickets.values()) ticket.mockRestore();
      call.mockImplementation(async () => ({ url: "wss://browsers.example/ticket" }));
      const bodies = () => call.mock.calls.map(([action, body]) => [action, body]);
      // A Home that has just started knows one browser. The Account may have another main one by now,
      // and would open that for a request without a name.
      const alone = new HostedHome(f.personal, account);
      call.mockClear();
      await alone.main.agent();
      expect(bodies()).toEqual([["agent", { browserId: "one" }]]);
      alone.close();
      call.mockClear();
      await f.home.main.agent();
      await f.home.ofBrowser("x-two")!.agent();
      expect(bodies()).toEqual([
        ["agent", { browserId: "one" }],
        ["agent", { browserId: "x-two" }],
      ]);
      // An Account that went back to an earlier version takes no name, and has the main one only.
      const refused = vi.fn();
      f.home.onRefused = refused;
      f.home.earlier = true;
      call.mockClear();
      await f.home.main.agent();
      await expect(f.home.ofBrowser("x-two")!.agent()).rejects.toMatchObject({
        code: "runner_offline",
      });
      expect(bodies()).toEqual([["agent", {}]]);
      f.home.earlier = false;
      expect(refused).not.toHaveBeenCalled();
      call.mockRejectedValueOnce(new Error("refused"));
      await expect(f.home.main.agent()).rejects.toThrow("refused");
      call.mockResolvedValueOnce({ closed: true });
      await expect(f.home.main.agent()).rejects.toMatchObject({ code: "runner_offline" });
      expect(refused.mock.calls).toEqual([[false], [false]]);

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
      const watch = () =>
        f.home.open(f.ownerId, session, {
          watch: true,
          browserId: "x-two",
          tabId: f.work.id("desk"),
        });
      expect(await open("x-two")).toEqual({ url: "https://browsers.example/page" });
      expect(call.mock.calls[0]!.slice(0, 2)).toEqual([
        "open",
        expect.objectContaining({ browserId: "x-two", deviceSessionId: session }),
      ]);
      await expect(open("three")).rejects.toMatchObject({ code: "not_found" });
      expect(call).toHaveBeenCalledTimes(1);
      expect(refused).not.toHaveBeenCalled();
      call.mockResolvedValue({ closed: true });
      expect(await open("x-two")).toEqual({ closed: true });
      call.mockRejectedValue(new Error("refused"));
      await expect(open("x-two")).rejects.toMatchObject({ code: "runner_offline" });
      // A Watch asks by itself, without a person.
      await expect(watch()).rejects.toMatchObject({ code: "runner_offline" });
      expect(refused.mock.calls).toEqual([[true], [true], [false]]);
      // One that is missing is not asked for. Whether it is back is another question.
      call.mockReset().mockResolvedValue({ url: "https://browsers.example/page" });
      refused.mockClear();
      const two = f.home.ofBrowser("x-two")!;
      two.missing = "unlisted";
      await expect(open("x-two")).rejects.toMatchObject({ code: "runner_offline" });
      await expect(watch()).rejects.toMatchObject({ code: "runner_offline" });
      await expect(two.agent()).rejects.toMatchObject({ code: "runner_offline" });
      expect(refused.mock.calls).toEqual([[true], [false], [false]]);
      two.missing = "erased";
      await expect(open("x-two")).rejects.toMatchObject({ code: "runner_offline" });
      expect(refused).toHaveBeenCalledTimes(3);
      expect(call).not.toHaveBeenCalled();
      f.home.earlier = true;
      expect(await open("one")).toEqual({ url: "https://browsers.example/page" });
      expect(call.mock.calls[0]![1]).not.toHaveProperty("browserId");
    } finally {
      await f.close();
    }
  });

  it.for(["unlisted", "erased"] as const)(
    "lets nobody into a browser that is %s, with a ticket from before either",
    async (missing, { storeFixture }) => {
      const f = await twoBrowsers(storeFixture, "no-road-" + missing);
      const { browser, authority, work } = f;
      const { profileId, sessionId } = work;
      try {
        await browser.openAgentSession({ ...authority, profileId });
        const issue = () =>
          browser.issueStandardCdpTicket({
            authority,
            browserSessionId: sessionId,
            mode: "session",
          });
        const claims = browser.standardCdpTickets.consume((await issue()).ticket)!;
        const relay = await browser.attachCdpForAgent({ ...authority, sessionId }, () => {});
        await relay.request({ method: "Target.getTargets" });
        const desk = (await work.tabs.get(f.ownerId, work.id("desk")))!;
        f.tickets.get("x-two")!.mockClear();
        f.home.ofBrowser("x-two")!.missing = missing;
        for (const [road, attempt] of Object.entries({
          profile: () => browser.openAgentSession({ ...authority, profileId }),
          session: () => browser.openAgentSession({ ...authority, sessionId }),
          tab: () =>
            browser.openAgentTab(f.agent, {
              identity: { kind: "profile", profile: profileId },
              operationKey: "missing",
              url: "https://example.test/missing",
            }),
          script: () => browser.pageTabs.bindBrowserScript!(f.actor, desk),
          "a new connection": () =>
            browser.attachCdpForAgent({ ...authority, sessionId }, () => {}),
          "the connection from before": () => relay.request({ method: "Target.getTargets" }),
          "a new ticket": issue,
          "the ticket from before": () =>
            browser.attachStandardCdpForAgent(claims, new AbortController().signal),
        }))
          await expect(attempt(), road).rejects.toThrow("Cloud browser unavailable.");
        expect(f.tickets.get("x-two")).not.toHaveBeenCalled();
        // The other one is as before.
        const { personal } = f;
        const opened = await browser.openAgentSession({
          ...authority,
          profileId: personal.profileId,
        });
        expect(opened.session.id).toBe(personal.sessionId);
      } finally {
        await f.close();
      }
    },
  );

  it("keeps a trigger's separate session in the browser it began in", async ({ storeFixture }) => {
    const f = await twoBrowsers(storeFixture, "separate-session-stays");
    const { browser, home, ownerId } = f;
    try {
      const { trigger } = await new TriggerStore(f.database).create({
        actorThreadId: null,
        anchorThreadId: f.run.threadId,
        createdBy: ownerId,
        idempotencyKey: "separate-session-stays",
        name: "Watch",
        script: { interpreter: null, text: "true" },
        source: { kind: "watch" },
      });
      const watch = await f.database
        .selectFrom("triggerWatchActivations")
        .select("id")
        .where("triggerId", "=", trigger.id)
        .executeTakeFirstOrThrow();
      const authority = { ownerId, agentBindingId: "watch:" + watch.id };
      const { session } = await browser.openAgentSession({ ...authority, fresh: true });
      // The Account now calls the other one the main one.
      home.keep(f.work, true);
      const attach = () =>
        browser.attachCdpForAgent({ ...authority, sessionId: session.id }, () => {});
      const relay = await attach();
      await relay.request({ method: "Target.getTargets" });
      expect(f.tickets.get("one")).toHaveBeenCalledTimes(1);
      expect(f.tickets.get("x-two")).not.toHaveBeenCalled();
      relay.close();
      // It ends with that browser, not in another.
      home.drop("one");
      await expect(attach()).rejects.toThrow("Cloud browser unavailable.");
      home.main.missing = "unlisted";
      await expect(browser.openAgentSession({ ...authority, fresh: true })).rejects.toThrow(
        "Cloud browser unavailable.",
      );
      const separate = await f.database
        .selectFrom("browserSessions")
        .select("id")
        .where("placementKey", "like", "isolated:%")
        .execute();
      expect(separate).toEqual([{ id: session.id }]);
      expect(f.tickets.get("x-two")).not.toHaveBeenCalled();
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
        expect.objectContaining({
          hosted: place(personal),
          hostedOthers: [place(work)],
          hostedIcons: true,
        }),
      ]);
      // However many a person has kept, none of them costs an app the list.
      const [row] = placements();
      const hostedOthers = Array.from({ length: 127 }, (_, i) => ({
        ...place(work),
        browserId: "b" + i,
      }));
      expect(BrowserPlacementSchema.parse({ ...row, hostedOthers }).hostedOthers).toHaveLength(127);
      // A released app takes every `hbt:<browser>:` for the main browser, and must not know this one.
      expect([personal.id("mail"), work.id("desk")]).toEqual(["hbt:one:mail", "hbt::x-two:desk"]);
      expect(await states()).toMatchObject({
        [personal.id("mail")]: { state: "open" },
        [work.id("desk")]: { state: "open" },
      });
      home.ofBrowser("x-two")!.missing = "unlisted";
      expect(placements()[0]!.hostedOthers).toEqual([{ ...place(work), missing: "unlisted" }]);
      expect(await states()).toMatchObject({
        [personal.id("mail")]: { state: "open" },
        [work.id("desk")]: { state: "asleep" },
      });
      home.ofBrowser("x-two")!.missing = "erased";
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
      home.ofBrowser("x-two")!.missing = undefined;
      await expect(remove(work.profileId)).rejects.toMatchObject({ code: "conflict" });
      const { authority } = f;
      const { sessionId } = work;
      await browser.openAgentSession({ ...authority, sessionId });
      const ended = vi.fn();
      await browser.attachCdpForAgent({ ...authority, sessionId }, () => {}, ended);
      const { ticket } = await browser.issueStandardCdpTicket({
        authority,
        browserSessionId: sessionId,
        mode: "session",
      });
      const claims = browser.standardCdpTickets.consume(ticket)!;
      const other = { ...authority, sessionId: personal.sessionId };
      await browser.openAgentSession(other);
      const stays = vi.fn();
      const relay = await browser.attachCdpForAgent(other, () => {}, stays);
      home.ofBrowser("x-two")!.missing = "erased";
      await remove(work.profileId);
      expect(placements()[0]).not.toHaveProperty("hostedOthers");
      const { rows } = await work.tabs.snapshot(f.ownerId);
      expect(rows.map(({ id }) => id)).toEqual([personal.id("mail")]);
      // What was connected to it is not any more.
      expect(ended).toHaveBeenCalledTimes(1);
      await expect(
        browser.attachCdpForAgent({ ...authority, sessionId }, () => {}),
      ).rejects.toThrow();
      await expect(
        browser.attachStandardCdpForAgent(claims, new AbortController().signal),
      ).rejects.toThrow();
      expect(stays).not.toHaveBeenCalled();
      relay.close();
      // And it never comes back, however often it is named: not with its sign-ins, and not for the
      // agents that were once allowed in it.
      const { store, ownerId, runnerId } = f;
      const again = { browserId: "x-two", ownerId, runnerId };
      expect(await store.returnHostedBrowserProfile(again)).toBe("deleted");
      expect(await f.make("x-two", "Work")).toBeUndefined();
      expect((await store.listBrowserProfiles(ownerId)).map(({ name }) => name)).toEqual([
        "Personal",
      ]);
      // No computer is asked to erase it, and no app waits for one.
      expect(await store.listBrowserProfileErasureJobs(runnerId)).toEqual([]);
      expect(await store.listPendingBrowserProfileDeletions(ownerId)).toEqual([]);
      // The main one says so too, when it cannot open.
      expect(placements()[0]).toMatchObject({ available: true });
      home.main.missing = "unlisted";
      expect(placements()[0]).toMatchObject({ available: false });
    } finally {
      await f.close();
    }
  });

  it("deletes a profile whose browser the person erased elsewhere, while an agent works in it", async ({
    storeFixture,
  }) => {
    const f = await twoBrowsers(storeFixture, "erased-elsewhere");
    const { authority, browser, home, ownerId, personal, work } = f;
    const { sessionId } = work;
    const names = async () => (await f.store.listBrowserProfiles(ownerId)).map(({ name }) => name);
    const placed = { browserId: "x-two", main: false };
    try {
      // As the runtime has it, with an Account that keeps a list.
      home.room = 0;
      await browser.openAgentSession({ ...authority, sessionId });
      const ended = vi.fn();
      await browser.attachCdpForAgent({ ...authority, sessionId }, () => {}, ended);
      const before = await names();
      // Not on the list, erased with its computer, and the main one: none of it is the person's word.
      for (const said of [placed, { ...placed, erased: true as const }])
        expect(await browser.deleteErasedProfiles([said])).toBe(true);
      const main = { browserId: "one", main: true, erasedByPerson: true as const };
      expect(await browser.deleteErasedProfiles([main])).toBe(true);
      expect(await names()).toEqual(before);
      expect(ended).not.toHaveBeenCalled();

      home.ofBrowser("x-two")!.missing = "erased";
      const erased = { ...placed, erased: true, erasedByPerson: true } as const;
      expect(await browser.deleteErasedProfiles([erased])).toBe(true);
      expect(await names()).toEqual(["Personal"]);
      expect((await work.tabs.snapshot(ownerId)).rows.map(({ id }) => id)).toEqual([
        personal.id("mail"),
      ]);
      // The agent hears what it hears of any deleted profile.
      expect(ended).toHaveBeenCalledTimes(1);
      await expect(
        browser.attachCdpForAgent({ ...authority, sessionId }, () => {}),
      ).rejects.toThrow("This tab has ended");
      // Named again, there is nothing left to do.
      expect(await browser.deleteErasedProfiles([erased])).toBe(true);
    } finally {
      await f.close();
    }
  });

  it.for(["page", "putting away"] as const)(
    "saves a browser's first page or puts its profile away, never both: the %s came first",
    async (first, { storeFixture }) => {
      const f = await twoBrowsers(storeFixture, "first-page-" + first.length);
      const { database, ownerId, store } = f;
      const done = Promise.withResolvers<void>();
      try {
        const browserId = "empty";
        const empty = (await f.make(browserId, hostedProfileName))!;
        const save = () =>
          empty.hint({ browserId, tabs: [page("first")], closed: [], visits: [] }).then(
            () => "saved",
            (error: Error) => error.message,
          );
        const putAway = () =>
          store.putAwayEmptyHostedBrowserProfile({
            browserId,
            ownerId,
            givenNames: [hostedProfileName],
          });
        const waiting = (count: number) =>
          expect
            .poll(async () => {
              const { rows } = await sql<{ n: number }>`select count(*)::int as n from
                pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(
                database,
              );
              return rows[0]!.n;
            })
            .toBe(count);
        // Every change of a Home waits for this one row, and looks again once it has it.
        const held = Promise.withResolvers<void>();
        const other = database.transaction().execute(async (tx) => {
          await tx.selectFrom("clientSyncState").select("epoch").forNoKeyUpdate().execute();
          held.resolve();
          await done.promise;
        });
        await held.promise;
        const [one, two] = first === "page" ? [save, putAway] : [putAway, save];
        const early = one();
        await waiting(1);
        const late = two();
        await waiting(2);
        done.resolve();
        await other;
        const profiles = async () => (await store.listBrowserProfiles(ownerId)).map(({ id }) => id);
        if (first === "page") {
          expect([await early, await late]).toEqual(["saved", false]);
          expect(await profiles()).toContain(empty.profileId);
        } else {
          expect([await early, await late]).toEqual([true, "This browser session has ended."]);
          expect(await profiles()).not.toContain(empty.profileId);
          const { rows } = await empty.tabs.snapshot(ownerId);
          expect(rows.map(({ id }) => id)).not.toContain(empty.id("first"));
        }
      } finally {
        done.resolve();
        await f.close();
      }
    },
  );

  it("brings the name here and the name at the Account together, whoever changed it", async ({
    storeFixture,
  }) => {
    const f = await twoBrowsers(storeFixture, "names-of-cloud-browsers");
    const { store, ownerId, browser, personal, work } = f;
    try {
      const join = (browserId: string, listed?: string) =>
        store.joinHostedBrowserName({ browserId, ownerId, listed, givenName: hostedProfileName });
      const here = async (profileId: typeof work.profileId) =>
        (await store.getBrowserProfile(profileId, ownerId))!.name;
      const rename = (name: string) =>
        browser.renameProfile({ ownerId, profileId: work.profileId, name });
      // Made at the Account under this name.
      expect(await join("x-two", "Work")).toEqual({ name: "Work", tell: false });
      // Changed there only, then here only.
      expect(await join("x-two", "Studio")).toEqual({ name: "Studio", tell: false });
      expect(await here(work.profileId)).toBe("Studio");
      await rename("Office");
      expect(await join("x-two", "Studio")).toEqual({ name: "Office", tell: true });
      // As long as it is not told, it is still to be told, whatever comes from there.
      expect(await join("x-two", "Lab")).toEqual({ name: "Office", tell: true });
      expect(await join("x-two", "Office")).toEqual({ name: "Office", tell: false });
      // Told once. The next change there counts again.
      expect(await join("x-two", "Lab")).toEqual({ name: "Lab", tell: false });
      // Given here, and taken back while the Account was hearing of it: it hears of that too, and
      // that it heard the first one changes nothing here.
      await rename("Office");
      expect(await join("x-two", "Lab")).toEqual({ name: "Office", tell: true });
      await rename("Lab");
      await store.heardHostedBrowserName({ browserId: "x-two", ownerId, name: "Office" });
      expect(await here(work.profileId)).toBe("Lab");
      expect(await join("x-two", "Office")).toEqual({ name: "Lab", tell: true });
      await store.heardHostedBrowserName({ browserId: "x-two", ownerId, name: "Lab" });
      expect(await join("x-two", "Lab")).toEqual({ name: "Lab", tell: false });
      // The name it came with is the Account's: a change there before the first question counts.
      expect(await join("one", "Home")).toEqual({ name: "Home", tell: false });
      await browser.renameProfile({ ownerId, profileId: personal.profileId, name: "Personal" });
      // An Account that keeps no name yet: only a name somebody gave is told.
      expect(await join("one")).toEqual({ name: "Personal", tell: true });
      const unnamed = (await f.make("x-three", hostedProfileName))!;
      expect(await join("x-three")).toEqual({ name: hostedProfileName, tell: false });
      expect(await join("x-three", "Shop")).toEqual({ name: "Shop", tell: false });
      expect(await here(unnamed.profileId)).toBe("Shop");
      expect(await here(personal.profileId)).toBe("Personal");
      expect(await join("never", "Name")).toBeUndefined();
    } finally {
      await f.close();
    }
  });

  it("has the Account erase what the person deletes, and no computer", async ({ storeFixture }) => {
    const f = await twoBrowsers(storeFixture, "erasing-cloud-browsers");
    const { store, ownerId, runnerId, browser, home, work } = f;
    try {
      const remove = () => browser.deleteProfile({ ownerId, profileId: work.profileId });
      const refresh = vi.fn(async () => {});
      home.refresh = refresh;
      // An Account that erases nothing: one that it lists stays.
      await expect(remove()).rejects.toMatchObject({ code: "conflict" });
      home.room = 0;
      const removed = await store.deleteBrowserProfile({
        ownerId,
        profileId: (await f.make("x-three", "Shop"))!.profileId,
        hostedErases: true,
      });
      expect(removed.deletion).toMatchObject({ computerId: runnerId, state: "pending-computer" });
      await store.settleHostedBrowserErasure({ browserId: "x-three", state: "deleted" });
      await remove();
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(home.ofBrowser("x-two")).toBeUndefined();
      expect(await store.listHostedBrowserErasures(ownerId)).toEqual(["x-two"]);
      expect(await store.listBrowserProfileErasureJobs(runnerId)).toEqual([]);
      const pending = [
        { profileId: work.profileId, computerId: runnerId, state: "pending-computer" },
      ];
      expect(await store.listPendingBrowserProfileDeletions(ownerId)).toEqual(pending);
      expect(
        await store.returnHostedBrowserProfile({ browserId: "x-two", ownerId, runnerId }),
      ).toBe("deleted");
      await store.settleHostedBrowserErasure({ browserId: "x-two", state: "deleted" });
      expect(await store.listHostedBrowserErasures(ownerId)).toEqual([]);
      expect(await store.listPendingBrowserProfileDeletions(ownerId)).toEqual([]);
      expect(
        await store.returnHostedBrowserProfile({ browserId: "x-two", ownerId, runnerId }),
      ).toBe("deleted");
    } finally {
      await f.close();
    }
  });

  it("makes a profile as a browser of the Account's, once for each request", async ({
    storeFixture,
  }) => {
    const f = await twoBrowsers(storeFixture, "making-cloud-browsers");
    const { ownerId, runnerId, browser, home, call } = f;
    try {
      const create = (name: string) =>
        browser.createProfile({
          ownerId,
          name,
          homeRunnerId: runnerId,
          idempotencyKey: "make " + name,
        });
      call.mockClear();
      await expect(create("One")).rejects.toMatchObject({
        message: "This cloud browser has one profile.",
      });
      expect(call).not.toHaveBeenCalled();
      home.room = 1;
      // It appears with the list, like every other.
      call.mockResolvedValue({ browser: { browserId: "x-three", main: false, name: "Shop" } });
      home.refresh = async () => {
        home.keep((await f.make("x-three", "Shop"))!);
      };
      const made = await create("Shop");
      expect(made).toMatchObject({ name: "Shop", homeRunnerId: runnerId });
      expect(call).toHaveBeenCalledWith("make", {
        key: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
        name: "Shop",
      });
      // Not on the list yet, or no word at all: not confirmed, and never "failed".
      home.refresh = async () => {};
      call.mockResolvedValue({ browser: { browserId: "x-four", main: false, name: "Later" } });
      await expect(create("Later")).rejects.toMatchObject({ reason: "outcome-unknown" });
      call.mockRejectedValue(new Error("No answer"));
      await expect(create("Lost")).rejects.toMatchObject({ reason: "outcome-unknown" });
      // The same request after its profile was deleted.
      call.mockResolvedValue({
        browser: { browserId: "x-three", main: false, name: "Shop", erased: true },
      });
      await expect(create("Shop")).rejects.toMatchObject({ message: "This profile was deleted." });
    } finally {
      await f.close();
    }
  });

  it("makes a browser for an agent's request only when the request takes the answer", async ({
    storeFixture,
  }) => {
    const f = await twoBrowsers(storeFixture, "asked-cloud-browsers");
    const { ownerId, runnerId, browser, home, call, store, run } = f;
    const { requests } = store;
    try {
      home.room = 5;
      const made = new Map<string, string>();
      home.refresh = async () => {
        for (const [browserId, name] of made.entries())
          if (!home.ofBrowser(browserId)) home.keep((await f.make(browserId, name))!);
      };
      const keys = new Map<string, string>();
      let onMake = async () => {};
      call.mockImplementation(async (action, body) => {
        if (action !== "make") return { queued: true };
        const { key, name } = body as { key: string; name: string };
        const browserId = keys.get(key) ?? "x-made-" + keys.size;
        keys.set(key, browserId);
        if (!made.has(browserId)) made.set(browserId, name);
        await onMake();
        return { browser: { browserId, main: false, name: made.get(browserId) } };
      });
      const ask = async (callId: string) =>
        (
          await browser.requestAccess({
            callId,
            ownerId,
            runId: run.run.id,
            threadId: run.threadId,
            reason: "Separate work identity",
            suggestion: { kind: "new", suggestedName: "Client" },
          })
        ).requestId;
      const answer = (requestId: Awaited<ReturnType<typeof ask>>, revision: string, name: string) =>
        browser.resolveRequest({
          requestId,
          expectedRevision: revision,
          resolvedBy: ownerId,
          response: {
            kind: "external",
            value: { decision: "fulfilled", createProfile: { name, homeRunnerId: runnerId } },
          },
        });
      const revision = async (id: Awaited<ReturnType<typeof ask>>) =>
        (await requests.revision(id))!;
      const profiles = async () =>
        (await browser.listAgentProfiles(ownerId)).map(({ name }) => name).sort();
      const before = await profiles();

      // An outdated answer makes nothing.
      const first = await ask("first");
      await expect(answer(first, "outdated", "Client")).rejects.toMatchObject({
        reason: "request-changed",
      });
      expect(made.size).toBe(0);
      // Two devices answer at once: one browser, one answer.
      const now = await revision(first);
      const both = await Promise.allSettled([
        answer(first, now, "Client"),
        answer(first, now, "Client"),
      ]);
      expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
      expect((await requests.get(first))?.status).toBe("fulfilled");
      expect([...made.values()]).toEqual(["Client"]);
      expect(await profiles()).toEqual([...before, "Client"].sort());

      // The request changes while the browser is made: the next answer takes the same one, under
      // the name it gives.
      const second = await ask("second");
      const old = await revision(second);
      onMake = async () => {
        onMake = async () => {};
        await f.database
          .updateTable("requests")
          .set({ revision: sql`revision + 1` })
          .where("id", "=", second)
          .execute();
      };
      await expect(answer(second, old, "Shop")).rejects.toMatchObject({
        reason: "request-changed",
      });
      const { profile } = await answer(second, await revision(second), "Store");
      expect(profile).toMatchObject({ name: "Store" });
      expect(made.size).toBe(2);
      expect(await profiles()).toEqual([...before, "Client", "Store"].sort());

      // The answer to making is lost, the list brings the browser, and the person opens a page in
      // it. They answer again, and the request ends in between: their profile stays whole.
      const third = await ask("third");
      onMake = async () => {
        onMake = async () => {};
        throw new Error("The answer was lost");
      };
      await expect(answer(third, await revision(third), "Bank")).rejects.toMatchObject({
        reason: "outcome-unknown",
      });
      // Its profile is written first; the Home has the browser once all of it is ready.
      await expect.poll(() => home.ofBrowser("x-made-2"), { timeout: 10_000 }).toBeDefined();
      expect(await profiles()).toContain("Bank");
      const { catalog } = home.ofBrowser("x-made-2")!;
      await catalog.hint({
        browserId: "x-made-2",
        tabs: [page("account")],
        closed: [],
        visits: [],
      });
      const tabs = () =>
        f.database
          .selectFrom("personalTabs")
          .select(["id", "url"])
          .where("profileId", "=", catalog.profileId)
          .execute();
      const open = await tabs();
      expect(open).toHaveLength(1);
      onMake = async () => {
        onMake = async () => {};
        await f.database
          .updateTable("requests")
          .set({ status: "cancelled", cancellationReason: "run-ended", resolvedAt: new Date() })
          .where("id", "=", third)
          .execute();
      };
      await expect(answer(third, await revision(third), "Bank")).rejects.toMatchObject({
        code: "conflict",
      });
      expect(made.size).toBe(3);
      expect(await profiles()).toEqual([...before, "Client", "Store", "Bank"].sort());
      expect(await tabs()).toEqual(open);
      expect(await store.listHostedBrowserErasures(ownerId)).toEqual([]);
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
          givenNames: [hostedProfileName, mainBrowserName],
        });
      const listed = async () => (await store.listBrowserProfiles(ownerId)).map(({ name }) => name);
      const empty = (await f.make("empty", hostedProfileName))!;
      const named = (await f.make("named", hostedProfileName))!;
      await f.browser.renameProfile({ ownerId, profileId: named.profileId, name: "Shopping" });
      const visited = (await f.make("visited", hostedProfileName))!;
      const once = { ...page("gone"), documentId: "doc" };
      await visited.hint({ browserId: "visited", tabs: [once], closed: [], visits: [] });
      await visited.hint({ browserId: "visited", tabs: [], closed: ["gone"], visits: [] });
      for (const browserId of ["one", "x-two", "named", "visited"])
        expect([browserId, await putAway(browserId)]).toEqual([browserId, false]);
      expect(await putAway("empty")).toBe(true);
      expect(await putAway("empty")).toBe(false);
      // Neither is the name the Account gives one that nobody has named.
      await f.make("called", mainBrowserName);
      expect(await putAway("called")).toBe(true);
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
      expect((await f.make("x-two", "Another name"))!.profileId).toBe(f.work.profileId);
      expect((await f.make("named", hostedProfileName))!.profileName).toBe("Shopping");
    } finally {
      await f.close();
    }
  });
});
