import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { type PooledBrowserUseTrace } from "../apps/host/src/agent-sessions/agent-session-service.js";
import { threadAgentPage } from "../packages/client/src/host/agent-place-links.js";

import { commands } from "../apps/host/src/mcp/connection-caller.test-support.js";
import { TabSchema, type RequestId } from "../packages/core/src/index.js";

import {
  listBrowserPoolDocumentLosses,
  before,
  holdResume,
  journey,
  until,
} from "./browser-pool-journey.test-support.js";
import { TabSleeper } from "../packages/browser-runtime-core/src/browser/tab-sleeper.js";

import {
  directWork,
  parkedAfterWork,
  parkedEffects,
  row,
  text,
  unansweredAtChannelLoss,
  type Home,
  type Journey,
} from "./browser-pool-direct-work.test-support.js";

it("makes a tab a pooled browser_use script binds the agent's at the bind, before any input (V5)", async () => {
  // The runtime's sleeper hears every session state the Home sends (TS12's agentTabs).
  const states: { sessionId: string; agentTabs: readonly string[] }[] = [];
  const setSessionState = TabSleeper.prototype.setSessionState;
  const spy = vi.spyOn(TabSleeper.prototype, "setSessionState").mockImplementation(function (
    this: TabSleeper,
    id,
    state,
  ) {
    states.push({ sessionId: id, agentTabs: state.agentTabs ?? [] });
    return setSessionState.call(this, id, state);
  });
  const j = await journey("direct-script-bound", { profile: true });
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [tab] = await home.service.savedPages(j.task.userId, session.id);
    if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
    await j.draft();
    const work = await directWork(j, () => home);
    // A read only: no input, no action; the bind alone makes the tab the agent's.
    const read = await work.use(
      `const page = await openPage(${JSON.stringify(tab.id)}); return await page.js("document.title")`,
    );
    expect(read.isError, text(read)).not.toBe(true);
    await vi.waitFor(() =>
      expect(
        states.some((state) => state.sessionId === session.id && state.agentTabs.includes(tab.id)),
      ).toBe(true),
    );
  } finally {
    spy.mockRestore();
    await j.close();
  }
});

it.each([
  ["", false],
  [", the browser parked between them", true],
] as const)(
  "names a connected agent's task as the holder of a tab its earlier call opened, while a later call works in it%s",
  async (_, park) => {
    // Tester run 14: one call opens a tab with newPage and ends; the next names that tab and works
    // in it for half a minute. The person's Watch found no page of the task.
    const site = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><title>Example Domain</title><p>example</p>");
    });
    site.listen(0, "127.0.0.1");
    await once(site, "listening");
    const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    // The person's tab rows as the Home publishes them, each with who holds each tab named at that
    // moment: what the person's snapshot (and so Watch, which reads it once at the click) holds.
    let home: Home | undefined;
    const published: Promise<ReadonlyMap<string, unknown>>[] = [];
    const j: Journey = await journey("direct-script-later-holder", {
      profile: true,
      onTabsChanged: (_owner, ids) => {
        published.push(
          (async () => {
            const rows = (await j.tabs.snapshot(j.task.userId)).rows.filter(
              (tab) => tab.kind === "page" && (!ids || ids.includes(tab.id)),
            );
            return new Map(
              await Promise.all(
                rows.map(
                  async (tab) =>
                    [
                      tab.id,
                      (await home!.service.pageTabs.state!(j.task.userId, tab, j.database)).usedBy,
                    ] as const,
                ),
              ),
            );
          })().catch(() => new Map()),
        );
      },
    });
    try {
      home = await j.startHome();
      const work = await directWork(j, () => home!);
      const opened = await work.use(
        `const page = await newPage(${JSON.stringify(`${origin}/`)}); return page.tabId;`,
      );
      expect(opened.isError, text(opened)).not.toBe(true);
      const tabId = /(?:tab|surface)_[A-Za-z0-9-]+/u.exec(text(opened))?.[0];
      if (!tabId) throw new Error(`The script returned no tab: ${text(opened)}`);
      // The pooled browser sleeps between the calls, as a Cloud Computer's does when idle: once
      // the first call's hold on its gate is let go, as every other park in this file waits for.
      if (park) {
        await vi.waitFor(() => expect(home!.coordinator.gate.held).toBe(0));
        expect(await home.coordinator.tryPark()).toBe("parked");
      }
      let done = false;
      const working = work
        .useTab(
          `const page = await openPage(${JSON.stringify(tabId)}); await page.js("document.title"); await page.waitForTimeout(4000); return 1;`,
          tabId,
        )
        .finally(() => {
          done = true;
        });
      const { threadId } = await j.database
        .selectFrom("agentSessions")
        .select("threadId")
        .where("userId", "=", j.task.userId)
        .executeTakeFirstOrThrow();
      await vi.waitFor(
        async () => {
          expect(done).toBe(false);
          const state = await home!.service.pageTabs.state!(
            j.task.userId,
            await row(j, tabId),
            j.database,
          );
          expect(state.usedBy).toEqual([{ taskId: threadId, since: expect.any(String) }]);
          // And the person's row says so: the last time it was published, it named the task.
          const last = (await Promise.all(published)).filter((rows) => rows.has(tabId)).at(-1);
          expect(last?.get(tabId)).toEqual([{ taskId: threadId, since: expect.any(String) }]);
        },
        { timeout: 4_000 },
      );
      const result = await working;
      expect(result.isError, text(result)).not.toBe(true);
    } finally {
      await j.close();
      site.close();
    }
  },
);

it("names a second connection's task as the holder of its tab, after the person disconnected the first", async () => {
  // Tester run 14, its second cloud trial: the first connection worked in a tab and was
  // disconnected; a new connection opened a tab with newPage, and its next call worked in it.
  const site = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Example Domain</title><p>example</p>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  let home: Home | undefined;
  const published: Promise<ReadonlyMap<string, unknown>>[] = [];
  const j: Journey = await journey("direct-script-second-connection", {
    profile: true,
    onTabsChanged: (_owner, ids) => {
      published.push(
        (async () => {
          const rows = (await j.tabs.snapshot(j.task.userId)).rows.filter(
            (tab) => tab.kind === "page" && (!ids || ids.includes(tab.id)),
          );
          return new Map(
            await Promise.all(
              rows.map(
                async (tab) =>
                  [
                    tab.id,
                    (await home!.service.pageTabs.state!(j.task.userId, tab, j.database)).usedBy,
                  ] as const,
              ),
            ),
          );
        })().catch(() => new Map()),
      );
    },
  });
  try {
    home = await j.startHome();
    const work = await directWork(j, () => home!, { endsBrowserWork: true });
    const tabOf = (reply: Awaited<ReturnType<typeof work.use>>) => {
      const id = /(?:tab|surface)_[A-Za-z0-9-]+/u.exec(text(reply))?.[0];
      if (!id) throw new Error(`The script returned no tab: ${text(reply)}`);
      return id;
    };
    // The first connection opens a tab and works in it; the person disconnects it.
    const first = tabOf(
      await work.use(
        `const page = await newPage(${JSON.stringify(`${origin}/one`)}); return page.tabId;`,
      ),
    );
    const firstWork = await work.useTab(
      `const page = await openPage(${JSON.stringify(first)}); return await page.js("document.title");`,
      first,
    );
    expect(firstWork.isError, text(firstWork)).not.toBe(true);
    const connection = commands(j.fixture, j.task.userId, {
      afterStop: (id, reason) => work.sessions.closeConnection(id, reason === "disconnect"),
    });
    await connection.revoke(work.agent.id);
    await j.store.driveConnectionCleanups();
    // A new connection opens a tab, and its next call works in it by its id.
    const other = await work.anotherAgent();
    const second = tabOf(
      await other(
        `const page = await newPage(${JSON.stringify(`${origin}/two`)}); return page.tabId;`,
      ),
    );
    let done = false;
    const working = other
      .useTab(
        `const page = await openPage(${JSON.stringify(second)}); await page.js("document.title"); await page.waitForTimeout(4000); return 1;`,
        second,
      )
      .finally(() => {
        done = true;
      });
    const { threadId } = await j.database
      .selectFrom("agentSessions")
      .innerJoin("agentConnections", "agentConnections.id", "agentSessions.connectionId")
      .select("agentSessions.threadId")
      .where("agentSessions.connectionId", "=", other.id)
      .executeTakeFirstOrThrow();
    await vi.waitFor(
      async () => {
        expect(done).toBe(false);
        const state = await home!.service.pageTabs.state!(
          j.task.userId,
          await row(j, second),
          j.database,
        );
        expect(state.usedBy).toEqual([{ taskId: threadId, since: expect.any(String) }]);
        const last = (await Promise.all(published)).filter((rows) => rows.has(second)).at(-1);
        expect(last?.get(second)).toEqual([{ taskId: threadId, since: expect.any(String) }]);
      },
      { timeout: 4_000 },
    );
    const result = await working;
    expect(result.isError, text(result)).not.toBe(true);
  } finally {
    await j.close();
    site.close();
  }
});

it("says which of a task's tabs its work took up last, and tells the person when that changes", async () => {
  // Tester run 15, trial 4: the task holds two tabs; its call works in the first again. Watch
  // takes the tab whose holder says the latest `since`.
  const site = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Example Domain</title><p>example</p>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const published: (readonly string[] | "all")[] = [];
  const j = await journey("direct-script-since", {
    profile: true,
    onTabsChanged: (_owner, ids) => published.push(ids ?? "all"),
  });
  try {
    const home = await j.startHome();
    const work = await directWork(j, () => home);
    const open = async (path: string) => {
      const reply = await work.use(
        `const page = await newPage(${JSON.stringify(`${origin}/${path}`)}); return page.tabId;`,
      );
      const id = /(?:tab|surface)_[A-Za-z0-9-]+/u.exec(text(reply))?.[0];
      if (!id) throw new Error(`The script returned no tab: ${text(reply)}`);
      return id;
    };
    const first = await open("one");
    const second = await open("two");
    const since = async (tabId: string) =>
      (await home.service.pageTabs.state!(j.task.userId, await row(j, tabId), j.database)).usedBy[0]
        ?.since;
    expect(await since(second)).toBeDefined();
    expect((await since(second))! > (await since(first))!).toBe(true);
    const before = published.length;
    let done = false;
    const working = work
      .useTab(
        `const page = await openPage(${JSON.stringify(first)}); await page.js("document.title"); await page.waitForTimeout(3000); return 1;`,
        first,
      )
      .finally(() => {
        done = true;
      });
    await vi.waitFor(
      async () => {
        expect(done).toBe(false);
        // Its work took the first tab up again: that is now the latest, and the person's row for
        // it was published again since.
        expect((await since(first))! > (await since(second))!).toBe(true);
        expect(published.slice(before).some((ids) => ids === "all" || ids.includes(first))).toBe(
          true,
        );
      },
      { timeout: 3_000 },
    );
    const result = await working;
    expect(result.isError, text(result)).not.toBe(true);
  } finally {
    await j.close();
    site.close();
  }
});

it("names a connected agent's task as the holder of the tab its script binds, so the person's Watch lands on it", async () => {
  // Tester run 12: a connected agent's script working in a tab of the pooled browser; the
  // person's Watch found no page of its task (threadAgentPage) and stayed on the launcher.
  const j = await journey("direct-script-holder", { profile: true });
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [tab] = await home.service.savedPages(j.task.userId, session.id);
    if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
    await j.draft();
    const work = await directWork(j, () => home);
    // The agent's script binds the person's tab and keeps working in it.
    let done = false;
    const working = work
      .useTab(
        `const page = await openPage(${JSON.stringify(tab.id)}); await page.js("document.title"); await page.waitForTimeout(4000); return 1;`,
        tab.id,
      )
      .finally(() => {
        done = true;
      });
    const { threadId } = await vi.waitFor(
      () =>
        j.database
          .selectFrom("agentSessions")
          .select("threadId")
          .where("userId", "=", j.task.userId)
          .executeTakeFirstOrThrow(),
      { timeout: 10_000 },
    );
    // While it works, the Home names its task as the tab's holder, and Watch picks that tab.
    await vi.waitFor(
      async () => {
        expect(done).toBe(false);
        const state = await home.service.pageTabs.state!(
          j.task.userId,
          await row(j, tab.id),
          j.database,
        );
        expect(state.usedBy).toEqual([{ taskId: threadId, since: expect.any(String) }]);
      },
      { timeout: 4_000 },
    );
    const listed = TabSchema.parse({
      tabId: tab.id,
      kind: "page",
      title: "Draft",
      computer: { computerId: j.task.runnerId, name: "Main computer" },
      groupId: null,
      state: "open",
      usedBy: [{ taskId: threadId }],
      openedBy: "person",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      url: "https://example.test/",
      profile: { profileId: j.profile!.id, name: "Work" },
    });
    expect(
      threadAgentPage({ tabs: { rows: new Map([[tab.id, listed]]) } } as never, threadId),
    ).toEqual({ tabId: tab.id });
    const result = await working;
    expect(result.isError, text(result)).not.toBe(true);
  } finally {
    await j.close();
  }
});

it("runs a connected agent's script on a parked browser after one wake, and rebinds its cached page only with its witnesses", async () => {
  const j = await journey("direct-script", { profile: true });
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [tab] = await home.service.savedPages(j.task.userId, session.id);
    if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
    const page = await j.draft();
    const timings: PooledBrowserUseTrace[] = [];
    const work = await directWork(j, () => home, {
      onPooledBrowserUseTiming: (trace) => timings.push(trace),
    });
    const read = `return await page.js("document.querySelector('input').value")`;
    const first = await work.use(
      `globalThis.page = await openPage(${JSON.stringify(tab.id)}); ${read}`,
    );
    expect(first.isError, text(first)).not.toBe(true);
    expect(text(first)).toContain("unsent draft");
    // The script's state update is a protection fact: it is delivered before a park.
    await vi.waitFor(() => expect(home.coordinator.gate.held).toBe(0));
    expect(await home.coordinator.tryPark()).toBe("parked");
    // The call arrives while parked: it waits for one wake before anything is handed off.
    const resume = holdResume(j.controller);
    const parkedCall = work.use(read);
    await before(resume.seen, parkedCall, "The parked script");
    const waiting = await j.database
      .selectFrom("agentOperations")
      .select(["state", "handedOffAt"])
      .orderBy("createdAt", "desc")
      .executeTakeFirstOrThrow();
    expect(waiting).toMatchObject({ handedOffAt: null });
    resume.allow();
    const second = await parkedCall;
    expect(second.isError, text(second)).not.toBe(true);
    expect(text(second)).toContain("unsent draft");
    expect(timings).toHaveLength(2);
    expect(timings[0]).toMatchObject({ waited: false, target: { epoch: 1 } });
    expect(timings[1]).toMatchObject({
      waited: true,
      operationId: expect.stringMatching(/^aop_/u),
      target: { epoch: 2 },
    });
    const {
      reservingMs,
      reservedMs,
      handedOffMs,
      firstFrameMs,
      firstReplyMs,
      lastReplyMs,
      scriptFinishedMs,
      totalMs,
    } = timings[1]!;
    const marks = [
      reservingMs,
      reservedMs,
      handedOffMs,
      firstFrameMs,
      firstReplyMs,
      lastReplyMs,
      scriptFinishedMs,
      totalMs,
    ];
    expect(marks).toEqual(Array.from({ length: marks.length }, () => expect.any(Number)));
    expect(marks).toEqual([...marks].sort((a, b) => a! - b!));
    expect(j.controller.effects).toEqual(["start", "pause", "resume"]);
    expect(await j.slot()).toMatchObject({ phase: "running", epoch: 2 });
    expect(await page.value()).toBe('["unsent draft",99]');
    // The page moves to another document while awake; the cached handle's witness no longer
    // matches after the next park, so it is not rebound.
    await page.cdp.send("Runtime.evaluate", { expression: "location.hash = '#moved'" });
    const previous = home.service.pageInventory(session.id)?.records.get(tab.id)?.documentId;
    await page.cdp.send("Page.navigate", { url: "about:blank" });
    // A navigation in progress vetoes a park: wait until the new document is committed.
    await vi.waitFor(() =>
      expect(home.service.pageInventory(session.id)?.records.get(tab.id)?.documentId).not.toBe(
        previous,
      ),
    );
    await vi.waitFor(async () => {
      const state = await page.cdp.send<{ result: { value: string } }>("Runtime.evaluate", {
        expression: "document.readyState",
        returnByValue: true,
      });
      expect(state.result.value).toBe("complete");
      expect(home.coordinator.gate.held).toBe(0);
    });
    expect(await home.coordinator.tryPark()).toBe("parked");
    const third = await work.use(read);
    // Its witness names the old document: it is not rebound, and nothing reaches the page.
    expect(third.structuredContent).toMatchObject({
      error: { message: "The browser page attachment has ended.", performed: [] },
    });
    // Handed off, then the Home's own witness refused the script's page before any command left:
    // the script's failure, with nothing performed, and never unknown, since nothing left.
    expect(
      await j.database
        .selectFrom("agentOperations")
        .select(["state", "outcome", "handedOffAt"])
        .orderBy("createdAt", "desc")
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ state: "failed", outcome: "failed", handedOffAt: expect.any(Date) });
    expect(j.controller.effects).toEqual(["start", "pause", "resume", "pause", "resume"]);
  } finally {
    await j.close();
  }
});

it("keeps a connected agent's pooled browser_use page attachment alive across multiple commands, navigations, and openPage, and settles unknown if attachment ends after a command was sent", async () => {
  const site = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const step = url.searchParams.get("r") ?? "0";
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      `<!doctype html><title>Step ${step}</title><p id="step">step-${step}</p><a href="/?r=linked">Next</a>`,
    );
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const j = await journey("direct-script-goto", { profile: true });
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const work = await directWork(j, () => home);
    // 1. newPage + multiple commands (url, title, goto, url, title, locator click + waitForURL)
    const first = await work.use(
      `globalThis.p = await newPage(${JSON.stringify(`${origin}/?r=0`)}); print(await p.url()); print(await p.title()); await p.goto(${JSON.stringify(`${origin}/?r=1`)}); print(await p.url(), await p.title()); await p.locator("a").first().click(); await p.waitForURL(${JSON.stringify(`${origin}/?r=linked`)}); print(await p.title()); return p.tabId;`,
    );
    expect(first.isError, text(first)).not.toBe(true);
    expect(text(first)).toContain(`${origin}/?r=0`);
    expect(text(first)).toContain("Step 0");
    expect(text(first)).toContain(`${origin}/?r=1 Step 1`);
    expect(text(first)).toContain("Step linked");

    // 2. A second script using openPage(tabId) on the tab created by the first script succeeds on
    // its first and subsequent commands (including goto).
    // The page's own navigation (the link click) is saved shortly after the script returns.
    const createdTab = await j.untilTabs(async () => {
      const pages = await home.service.savedPages(j.task.userId, session.id);
      const tab = pages.find((row) => row.url?.includes("r=linked"));
      if (!tab?.pageBinding) throw new Error("Expected the navigated page tab.");
      return tab;
    });
    const second = await work.use(
      `const q = await openPage(${JSON.stringify(createdTab.id)}); print(await q.url()); await q.goto(${JSON.stringify(`${origin}/?r=2`)}); return await q.title();`,
    );
    expect(second.isError, text(second)).not.toBe(true);
    expect(text(second)).toContain(`${origin}/?r=linked`);
    expect(text(second)).toContain("Step 2");

    // Read the reported large DOM, plus a shorter answer whose JSON escapes put it over budget.
    const largeRead = await work.use(`
      const demo = await openPage(${JSON.stringify(createdTab.id)});
      const form = await newPage(${JSON.stringify(origin + "/?r=form")});
      print({ two: await Promise.all([demo.title(), form.title()]) });
      await demo.evaluate(() => {
        const content = document.createElement("div");
        content.hidden = true;
        content.textContent = "x".repeat(600 * 1024);
        document.body.append(content);
        const link = document.createElement("a");
        link.id = "large-popup";
        link.textContent = "Open test popup";
        link.href = "/popup";
        link.target = "_blank";
        document.body.prepend(link);
      });
      print({ htmlCharacters: await demo.evaluate(() => document.documentElement.outerHTML.length) });
      try {
        print({ unexpectedLargeLength: (await demo.evaluate(() => document.documentElement.outerHTML)).length });
      } catch (error) {
        print({ largeReadError: error.message });
      }
      try {
        await demo.evaluate(() => String.fromCharCode(34).repeat(300 * 1024));
        print({ unexpectedEscapedSuccess: true });
      } catch (error) {
        print({ escapedReadError: error.message });
      }
      print({ continued: await demo.title() });
      await demo.locator("#large-popup").click();
      await demo.waitForTimeout(2000);
      print({ afterPopup: await pages() });
    `);
    expect(largeRead.structuredContent, text(largeRead)).toMatchObject({
      status: "completed",
    });
    expect(text(largeRead)).toMatch(/answer is 60[0-9] KiB, over the 432 KiB limit/u);
    expect(text(largeRead)).toMatch(/escapedReadError.*over the 432 KiB limit/u);
    expect(text(largeRead)).toMatch(/afterPopup.*\/popup/u);
    const { rows: popupRows } = await j.tabs.snapshot(j.task.userId);
    expect(popupRows.find((row) => row.url === origin + "/popup")).toMatchObject({
      openedBy: createdTab.openedBy,
      openerTabId: createdTab.id,
    });
    const uncaught = await work.use(
      `const demo = await openPage(${JSON.stringify(createdTab.id)});
       return await demo.evaluate(() => document.documentElement.outerHTML);`,
    );
    expect(uncaught.structuredContent, text(uncaught)).toMatchObject({
      status: "failed",
      error: { message: expect.stringMatching(/answer is 60[0-9] KiB, over the 432 KiB limit/u) },
    });

    // 2b. Tab-targeted browser_use({ tabId, code }) also stays attached across its own goto.
    const tabTargeted = await work.useTab(
      `const t = await openPage(${JSON.stringify(createdTab.id)}); await t.goto(${JSON.stringify(`${origin}/?r=tab-nav`)}); return await t.title();`,
      createdTab.id,
    );
    expect(tabTargeted.isError, text(tabTargeted)).not.toBe(true);
    expect(text(tabTargeted)).toContain("Step tab-nav");

    // 3. A park/wake after the script's own navigation still rebinds the cached handle to the new document.
    await vi.waitFor(() => expect(home.coordinator.gate.held).toBe(0));
    expect(await home.coordinator.tryPark()).toBe("parked");
    const afterWake = await work.use(`return await p.title()`);
    expect(afterWake.isError, text(afterWake)).not.toBe(true);
    expect(text(afterWake)).toContain("Step tab-nav");

    // 4. Rule 4: if the attachment ends after a command was sent (e.g. target closes mid-script),
    // the operation settles as `unknown`, never `failed`.
    const lostCode = `await p.goto(${JSON.stringify(`${origin}/?r=3`)}); print("before close"); await p.close();
        try { await p.title(); } catch {}
        const recovery = await newPage(${JSON.stringify(`${origin}/?r=recovered`)});
        print("reopened", await recovery.title());`;
    const endedAfterSend = await work.use(lostCode);
    expect(endedAfterSend.structuredContent, text(endedAfterSend)).toMatchObject({
      status: "unknown",
      error: { code: "outcome-unknown", method: "Runtime.evaluate" },
    });
    expect(text(endedAfterSend)).toContain("before close");
    expect(text(endedAfterSend)).toContain("reopened Step recovered");
    expect(
      await j.database
        .selectFrom("agentOperations")
        .select(["state", "outcome", "resultSummary"])
        .orderBy("createdAt", "desc")
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      state: "unknown",
      outcome: "unknown",
      resultSummary: {
        texts: expect.any(Number),
        scriptError: { code: "outcome-unknown", method: "Runtime.evaluate" },
      },
    });
    const operationId = (endedAfterSend.structuredContent as { operationId: string }).operationId;
    const replay = await work.resume(lostCode, operationId);
    expect(replay.structuredContent, text(replay)).toMatchObject({
      status: "unknown",
      operationId,
      error: { code: "outcome-unknown", method: "Runtime.evaluate" },
    });
  } finally {
    site.close();
    await j.close();
  }
});

/** A connected agent's unanswered command on a saved profile's page, then the Runner's channel drops. */

it("keeps a session whose unanswered command was settled unknown when the Runner's channel dropped, and the Runner came back in time", async () => {
  const w = await unansweredAtChannelLoss("direct-unknown", 20_000);
  try {
    // The Runner comes back inside the window: the same page is reattached and usable, and the
    // command is never sent again.
    w.j.runnerUp();
    // The gate opens once the Runner is reachable; this session is back when its own reattach
    // is (a call meanwhile waits for it, per session). Read on the gate alone, the pages were
    // read before the reattach had them (workbench-1, 1 run in 3 to 11).
    await vi.waitFor(
      () => {
        expect(w.home.coordinator.gate.phase).toBe("open");
        expect(w.home.coordinator.reattaching(w.session.id)).toBe(false);
      },
      { timeout: 10_000 },
    );
    expect((await w.j.row(w.session.id))?.state).toBe("ready");
    expect(w.home.service.pageInventory(w.session.id)?.records.get(w.tab.id)?.documentId).toBe(
      w.document,
    );
    const again = await w.work.use(w.read);
    expect(again.isError, text(again)).not.toBe(true);
    expect(text(again)).toContain("unsent draft");
    expect(await w.sent()).toBe(1);
    expect((await w.operations()).slice(0, 2)).toEqual(w.settled);
  } finally {
    await w.j.close();
  }
});

it("lets a tab-targeted call made while the Runner's channel reconnects wait for it, never refuse it as not found", async () => {
  const w = await unansweredAtChannelLoss("direct-tab-reconnecting", 20_000);
  try {
    await vi.waitFor(() => expect(w.home.coordinator.gate.phase).toBe("reconnecting"));
    // The broker is gone with its channel: the page's document stands from when it was lost.
    expect(w.home.service.pageInventory(w.session.id)).toBeUndefined();
    let settled = false;
    const call = w.work.useTab(w.read, w.tab.id).finally(() => {
      settled = true;
    });
    // The call passed its witness and waits on admission for the browser to come back.
    await vi.waitFor(() => expect(w.home.coordinator.gate.demand).toBe(true));
    expect(settled).toBe(false);
    expect(w.home.coordinator.gate.phase).toBe("reconnecting");
    w.j.runnerUp();
    const result = await call;
    expect(result.isError, text(result)).not.toBe(true);
    expect(text(result)).toContain("unsent draft");
    expect(w.home.service.pageInventory(w.session.id)?.records.get(w.tab.id)?.documentId).toBe(
      w.document,
    );
    // The unanswered command is never sent again.
    expect(await w.sent()).toBe(1);
  } finally {
    w.j.runnerUp();
    await w.j.close();
  }
});

it("lets a tab-targeted call made while a crashed Home reattaches its sessions wait for them, never refuse it as not found", async () => {
  const j = await journey("direct-tab-crash", { profile: true, channelDeadlineMs: 20_000 });
  try {
    let home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [tab] = await home.service.savedPages(j.task.userId, session.id);
    if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
    await j.draft();
    const document = home.service.pageInventory(session.id)?.records.get(tab.id)?.documentId;
    // The Home dies while its Runner is away: the new Home has its tab rows, a session with no
    // channel, and no document it knows for the page.
    j.runnerDown();
    home = await j.crashHome(home);
    await vi.waitFor(() => expect(home.coordinator.gate.phase).toBe("reconnecting"), {
      timeout: 10_000,
    });
    expect(home.service.pageInventory(session.id)).toBeUndefined();
    const work = await directWork(j, () => home);
    let settled = false;
    const call = work
      .useTab(
        `const page = await openPage(${JSON.stringify(tab.id)});
         return await page.js("document.querySelector('input').value")`,
        tab.id,
      )
      .finally(() => {
        settled = true;
      });
    // Prevent an unhandled MCP 'Connection closed' rejection if an earlier assertion fails before await call.
    void call.catch(() => undefined);
    // The call passed the checks it can make now and waits on admission for the reattach.
    await until(() => expect(home.coordinator.gate.demand).toBe(true));
    expect(settled).toBe(false);
    j.runnerUp();
    const result = await call;
    expect(result.isError, text(result)).not.toBe(true);
    expect(text(result)).toContain("unsent draft");
    expect(home.service.pageInventory(session.id)?.records.get(tab.id)?.documentId).toBe(document);
    expect((await j.row(session.id))?.state).toBe("ready");
  } finally {
    j.runnerUp();
    await j.close();
  }
});

it("waits for the named profile before a script opens its existing tab", async () => {
  const j = await journey("direct-profile-crash", { profile: true, channelDeadlineMs: 60_000 });
  const reattaching = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    let home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [tab] = await home.service.savedPages(j.task.userId, session.id);
    if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
    await j.draft();
    j.runnerDown();
    home = await j.crashHome(home);
    const attach = j.guest.attach.bind(j.guest);
    vi.spyOn(j.guest, "attach").mockImplementationOnce(async (...args) => {
      reattaching.resolve();
      await resume.promise;
      return attach(...args);
    });
    j.runnerUp();
    await reattaching.promise;
    expect(home.coordinator.gate.phase).toBe("open");
    expect(home.service.pageInventory(session.id)?.ready).toBe(false);
    const work = await directWork(j, () => home);
    let settled = false;
    const call = work
      .use(
        `const page = await openPage(${JSON.stringify(tab.id)});
            return await page.js("document.querySelector('input').value")`,
      )
      .finally(() => {
        settled = true;
      });
    void call.catch(() => undefined);
    await until(() => expect(settled || home.coordinator.gate.demand).toBe(true));
    expect(settled, settled ? text(await call) : undefined).toBe(false);
    const other = await j.store.createBrowserProfile({
      name: "Other saved browser",
      ownerId: j.task.userId,
      homeRunnerId: j.task.runnerId,
      idempotencyKey: "other-saved-profile",
    });
    expect(
      await home.service.openTab(j.task.userId, {
        ...j.command("other-profile"),
        identity: { kind: "profile", profileId: other.id },
      }),
    ).toMatchObject({ tabId: expect.any(String) });
    expect(settled).toBe(false);
    resume.resolve();
    const result = await call;
    expect(result.isError, text(result)).not.toBe(true);
    expect(text(result)).toContain("unsent draft");
  } finally {
    resume.resolve();
    j.runnerUp();
    await j.close();
  }
});

it("reattaches a pooled profile and serves scripts after a crashed Home finds a session's last page closed", async () => {
  const j = await journey("direct-crash-gone-page", { profile: true, channelDeadlineMs: 60_000 });
  try {
    let home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [tab] = await home.service.savedPages(j.task.userId, session.id);
    if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
    await j.draft();
    const gone = await home.service.openTab(j.task.userId, j.command("gone"));
    const gonePage = await j.draft();
    j.runnerDown();
    await gonePage.page.close();
    home = await j.crashHome(home);
    j.runnerUp();
    await until(async () => expect((await j.row(gone.sessionId))?.state).toBe("failed"));
    await until(() => expect(home.coordinator.gate.phase).toBe("open"));
    expect((await j.row(session.id))?.state).toBe("ready");
    expect(
      await listBrowserPoolDocumentLosses(j.database, j.task.userId, gone.tabId),
    ).toMatchObject([{ sessionId: gone.sessionId, surfaceId: gone.tabId, reason: "session-gone" }]);
    const work = await directWork(j, () => home);
    const result = await work.use(
      `const page = await openPage(${JSON.stringify(tab.id)});
       return await page.js("document.querySelector('input').value")`,
    );
    expect(result.isError, text(result)).not.toBe(true);
    expect(text(result)).toContain("unsent draft");
  } finally {
    j.runnerUp();
    await j.close();
  }
});

it("ends a session whose unanswered command was settled unknown with its note when the Runner does not come back", async () => {
  const w = await unansweredAtChannelLoss("direct-unknown-gone", 1_500);
  try {
    await vi.waitFor(() => expect(w.home.coordinator.gate.phase).toBe("open"), {
      timeout: 10_000,
    });
    expect((await w.j.row(w.session.id))?.state).toBe("failed");
    expect(
      await listBrowserPoolDocumentLosses(w.j.database, w.j.task.userId, w.tab.id),
    ).toMatchObject([{ sessionId: w.session.id, surfaceId: w.tab.id, reason: "not-adopted" }]);
    await vi.waitFor(() => expect(w.page.page.isClosed()).toBe(true), { timeout: 10_000 });
    expect(await w.operations()).toEqual(w.settled);
  } finally {
    w.j.runnerUp();
    await w.j.close();
  }
});

it("restarts only once a command in flight has its recorded outcome, and once per idempotency key", async () => {
  const j = await journey("direct-restart", { profile: true });
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [tab] = await home.service.savedPages(j.task.userId, session.id);
    if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
    const page = await j.draft();
    const work = await directWork(j, () => home);
    const bound = await work.use(`globalThis.page = await openPage(${JSON.stringify(tab.id)});`);
    expect(bound.isError, text(bound)).not.toBe(true);
    const hanging = work.use(`return await page.js("(window.__sent = 1, new Promise(() => {}))")`);
    await vi.waitFor(async () => {
      const sent = await page.cdp.send<{ result: { value?: number } }>("Runtime.evaluate", {
        expression: "window.__sent ?? 0",
        returnByValue: true,
      });
      expect(sent.result.value).toBe(1);
    });
    const latest = () =>
      j.database
        .selectFrom("agentOperations")
        .select(["state", "outcome"])
        .orderBy("createdAt", "desc")
        .executeTakeFirstOrThrow();
    expect(await latest()).toMatchObject({ state: "handed-off" });
    // When the controller is asked to stop the guest, the command already has its outcome.
    let atStop: unknown;
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    j.controller.hold("stop", async () => {
      atStop = await latest();
      reached.resolve();
      await release.promise;
    });
    const asked = vi.spyOn(home.coordinator, "restart");
    const restarting = home.service.restartPooledBrowser(j.task.userId, j.task.runnerId, "key-1");
    await reached.promise;
    // A second restart asked while one runs joins it.
    const joined = home.service.restartPooledBrowser(j.task.userId, j.task.runnerId, "key-2");
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
    release.resolve();
    await Promise.all([restarting, joined]);
    expect(atStop).toEqual({ state: "unknown", outcome: "unknown" });
    expect((await hanging).structuredContent).toMatchObject({ status: "unknown" });
    expect(j.controller.effects).toEqual(["start", "stop", "start"]);
    expect((await j.row(session.id))?.state).toBe("failed");
    expect(await listBrowserPoolDocumentLosses(j.database, j.task.userId, tab.id)).toMatchObject([
      { sessionId: session.id, reason: "person" },
    ]);
    // A retry after a lost response, with the same key: the first outcome, nothing discarded.
    await home.service.restartPooledBrowser(j.task.userId, j.task.runnerId, "key-1");
    expect(j.controller.effects).toEqual(["start", "stop", "start"]);
    expect(home.coordinator.gate.phase).toBe("open");
    // The joined restart's own retry: its key was recorded with the same start.
    await home.service.restartPooledBrowser(j.task.userId, j.task.runnerId, "key-2");
    expect(j.controller.effects).toEqual(["start", "stop", "start"]);
    // A later cold start that was not a restart (the saved state expired while parked) keeps
    // both keys handled.
    expect(await home.coordinator.tryPark()).toBe("parked");
    j.controller.observe({ phase: "stopped", savedState: null, epoch: null });
    (await home.coordinator.gate.reserve(AbortSignal.timeout(10_000))).release();
    expect(j.controller.effects).toEqual(["start", "stop", "start", "pause", "start"]);
    expect(await j.slot()).toMatchObject({
      lastStart: { reason: expect.not.stringMatching(/^person$/) },
    });
    for (const key of ["key-1", "key-2"])
      await home.service.restartPooledBrowser(j.task.userId, j.task.runnerId, key);
    expect(j.controller.effects).toEqual(["start", "stop", "start", "pause", "start"]);
    expect(home.coordinator.gate.phase).toBe("open");
  } finally {
    await j.close();
  }
});

/** A connected agent that already used the profile, with the browser parked afterwards. */

it("honours a Disconnect that arrives while the browser is parked, with its end shown and no wake", async () => {
  const p = await parkedAfterWork("parked-disconnect");
  try {
    await p.connection.revoke(p.work.agent.id);
    await p.j.store.driveConnectionCleanups();
    // A validly parked browser has no outstanding attempt: Disconnect shows its end at once.
    const [row] = (await p.connection.list()).filter(({ id }) => id === p.work.agent.id);
    expect(row).toMatchObject({ state: "stopped" });
    expect(p.j.controller.effects).toEqual(parkedEffects);
    expect(await p.j.slot()).toMatchObject({ phase: "parked" });
    const after = await p.work.use(p.read).catch((error: unknown) => error);
    expect(after).toBeInstanceOf(Error);
    expect(p.j.controller.effects).toEqual(parkedEffects);
    expect(await p.page.value()).toBe('["unsent draft",99]');
  } finally {
    await p.j.close();
  }
});

it("honours a grant cut that arrives while the browser is parked, refusing before any wake", async () => {
  const p = await parkedAfterWork("parked-grant");
  try {
    await p.connection.update(p.work.agent.id, {
      grant: { scope: "selected", tasks: false, resources: [] },
    });
    // A connection names only what it holds: with no browser profile left, the tool is gone, and
    // a name the session does not offer reads as not found.
    const refused = await p.work.use(p.read);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/not found/iu);
    expect(p.j.controller.effects).toEqual(parkedEffects);
    expect(await p.j.slot()).toMatchObject({ phase: "parked" });
  } finally {
    await p.j.close();
  }
});

it("honours a mode cut that arrives while the browser is parked: the call waits for the person, not for a wake", async () => {
  const p = await parkedAfterWork("parked-mode");
  try {
    await p.j.store.updateThreadAccessMode({
      threadId: p.taskId,
      requestedBy: p.j.task.userId,
      accessMode: "approval-required",
    });
    await p.work.sessions.lowerTaskMode(p.taskId, "approval-required");
    const after = await p.work.use(p.read);
    expect(after.structuredContent).toMatchObject({ status: "pending" });
    expect(p.j.controller.effects).toEqual(parkedEffects);
    expect(await p.j.slot()).toMatchObject({ phase: "parked" });
  } finally {
    await p.j.close();
  }
});

it("never wakes a parked browser for an approved call whose grant was cut before its hand-off", async () => {
  const p = await parkedAfterWork("parked-grant-after-approval");
  try {
    const ownerId = p.j.task.userId;
    await p.j.store.updateThreadAccessMode({
      threadId: p.taskId,
      requestedBy: ownerId,
      accessMode: "approval-required",
    });
    await p.work.sessions.lowerTaskMode(p.taskId, "approval-required");
    const pending = (await p.work.use(p.read)).structuredContent as {
      status: string;
      requestId: RequestId;
      operationId: string;
    };
    expect(pending.status).toBe("pending");
    await p.work.sessions.respond({
      requestId: pending.requestId,
      expectedRevision: (await p.j.store.requests.revision(pending.requestId))!,
      resolvedBy: ownerId,
      response: { kind: "form", answers: { decision: ["allow"] } },
    });
    // Between the person's approval and the hand-off, the grant is cut: the profile goes, a
    // second one keeps the tool listed.
    {
      const other = await p.j.store.createBrowserProfile({
        name: "Other",
        ownerId,
        homeRunnerId: p.j.task.runnerId,
        idempotencyKey: "other-profile",
      });
      await p.connection.update(p.work.agent.id, {
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: other.id }],
        },
      });
    }
    const resumed = await p.work.resume(p.read, pending.operationId);
    expect(text(resumed)).not.toContain("unsent draft");
    // Refused before anything could wake the browser.
    expect(p.j.controller.effects).toEqual(parkedEffects);
    expect(await p.j.slot()).toMatchObject({ phase: "parked" });
    const operation = await p.j.database
      .selectFrom("agentOperations")
      .select(["state", "handedOffAt"])
      .where("id", "=", pending.operationId as never)
      .executeTakeFirstOrThrow();
    expect(operation).toMatchObject({ state: "refused", handedOffAt: null });
  } finally {
    await p.j.close();
  }
});

it("never wakes a parked browser for a tab-targeted call whose tab changed before its hand-off", async () => {
  const p = await parkedAfterWork("parked-tab-changed");
  try {
    // The call's own target and witness read the tab as it was; from the next read on, the tab
    // has changed (another generation), as if the person rebound it in that interval.
    let reads = 0;
    p.work.changeTabs((tab) => (++reads > 2 ? { ...tab, generation: tab.generation + 1 } : tab));
    const result = await p.work.useTab(p.read, p.tab.id);
    expect(reads).toBe(3);
    expect(text(result)).not.toContain("unsent draft");
    // Refused before anything could wake the browser, and recorded so.
    expect(p.j.controller.effects).toEqual(parkedEffects);
    expect(await p.j.slot()).toMatchObject({ phase: "parked" });
    expect(
      await p.j.database
        .selectFrom("agentOperations")
        .select(["state", "handedOffAt"])
        .orderBy("createdAt", "desc")
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ state: "refused", handedOffAt: null });
  } finally {
    p.work.changeTabs(undefined);
    await p.j.close();
  }
});
