import { expect, it, vi } from "vitest";
import { standardCdpEndpoint } from "../apps/host/src/browser/standard-cdp-endpoint.test-support.js";
import { AgentSessionService } from "../apps/host/src/agent-sessions/agent-session-service.js";

import { TabService } from "../apps/host/src/tabs/tab-service.js";
import { operationRow } from "../packages/client/src/host/agent-work.js";

import { stateAreas } from "../packages/agent-tools/src/tools/commands.js";
import { listAgentOperations } from "../packages/database/src/agent-session-store.js";

import { commands } from "../apps/host/src/mcp/connection-caller.test-support.js";
import { type ThreadId } from "../packages/core/src/index.js";
import type { AgentPlace } from "../apps/host/src/agent-sessions/agent-live-work.js";
import { cdpLiveWorkOf } from "../apps/host/src/agent-sessions/agent-live-work.test-support.js";
import { type TabRecord } from "../packages/database/src/index.js";

import { journey } from "./browser-pool-journey.test-support.js";

import {
  afterChange,
  directWork,
  heldPersonTab,
  heldWorkingIn,
  holdBoth,
  lines,
  narrowToProfile,
  navigated,
  pagesSite,
  personTabs,
  row,
  sessionOf,
  setGrant,
  tabNotFound,
  tabOf,
  text,
  watchLands,
} from "./browser-pool-direct-work.test-support.js";

it("disposes a connection's script context when its grant changed: the person's tab reads as non-existent, its own page opens again, and an unchanged grant keeps everything", async () => {
  const held = await heldPersonTab("direct-narrowed-context");
  const { j, home, session, own, person, work, origin } = held;
  try {
    const bound = await work.use(holdBoth(own.id, origin));
    expect(bound.isError, text(bound)).not.toBe(true);
    const [mineId] = lines(bound);
    // The same grant: the context, its handles and globals are kept, and nothing is read for it.
    const same = await work.use(
      `return [typeof theirs, typeof mine, await mine.evaluate(() => document.title)];`,
    );
    expect(lines(same)).toEqual(["object", "object", "Mine"]);
    await narrowToProfile(j, work.agent.id);
    // The person's page moves on after the narrowing, and the Home has it before the next call.
    const before = home.service.pageInventory(session.id)?.records.get(own.id)?.documentId;
    await person.cdp.send("Page.navigate", { url: `${origin}/theirs-after-narrowing` });
    await navigated(home, session.id, own.id, before);
    // The next call runs in a fresh context: binding the person's tab again first reads as a tab
    // that does not exist, and nothing of the old context is left.
    const after = await work.use(afterChange(own.id));
    expect(after.isError, text(after)).not.toBe(true);
    expect(lines(after)).toEqual([expect.stringMatching(tabNotFound), "undefined", "undefined"]);
    // The agent's own page is listed and opens again, as after ten idle minutes; the new handle
    // (handle 1 again) hears nothing the old context heard.
    const again = await work.use(
      `const listed = (await pages()).map((page) => page.tabId); const page = await openPage(${JSON.stringify(mineId)}); return [JSON.stringify(listed), await page.evaluate(() => document.title), JSON.stringify(page.drainEvents())];`,
    );
    const [listed, title, events] = lines(again);
    expect(JSON.parse(listed!)).toContain(mineId);
    expect(JSON.parse(listed!)).not.toContain(own.id);
    expect(title).toBe("Mine");
    expect(events).not.toContain("theirs-after-narrowing");
    // The person's page and row are untouched.
    expect((await j.tabs.get(j.task.userId, own.id, true))?.closedAt).toBeNull();
    expect(home.service.tabStateOf(session.id, own.id)).toBeDefined();
  } finally {
    await held.close();
  }
});

it("keeps nothing of a held handle to the person's tab that a park detached after the narrowing", async () => {
  const held = await heldPersonTab("direct-narrowed-park");
  const { j, home, session, own, person, work, origin } = held;
  try {
    expect((await work.use(holdBoth(own.id, origin))).isError).not.toBe(true);
    await narrowToProfile(j, work.agent.id);
    const before = home.service.pageInventory(session.id)?.records.get(own.id)?.documentId;
    await person.cdp.send("Page.navigate", { url: `${origin}/theirs-after-narrowing` });
    await navigated(home, session.id, own.id, before);
    await vi.waitFor(() => expect(home.coordinator.gate.held).toBe(0));
    expect(await home.coordinator.tryPark()).toBe("parked");
    const after = await work.use(afterChange(own.id));
    expect(after.isError, text(after)).not.toBe(true);
    expect(lines(after)).toEqual([expect.stringMatching(tabNotFound), "undefined", "undefined"]);
    expect(text(after)).not.toContain("theirs-after-narrowing");
  } finally {
    await held.close();
  }
});

it("keeps nothing of a held handle to the person's tab that the person closed after the narrowing", async () => {
  const held = await heldPersonTab("direct-narrowed-person-close");
  const { j, home, own, work, origin } = held;
  try {
    expect((await work.use(holdBoth(own.id, origin))).isError).not.toBe(true);
    await narrowToProfile(j, work.agent.id);
    const tabs = new TabService({
      store: j.tabs,
      pages: home.service.pageTabs,
      nativeTargets: { onTargetAcquired: () => () => undefined },
      authorizeMembership: async () => undefined,
      onError: (error: unknown) => {
        throw error;
      },
    } as never);
    expect(
      (await tabs.close({ kind: "person", ownerId: j.task.userId }, [own.id], "person-close"))
        .closed,
    ).toEqual([own.id]);
    const after = await work.use(afterChange(own.id));
    expect(after.isError, text(after)).not.toBe(true);
    expect(lines(after)).toEqual([expect.stringMatching(tabNotFound), "undefined", "undefined"]);
  } finally {
    await held.close();
  }
});

it("never delivers what the person's tab did while the connection was outside it, after the grant is widened again", async () => {
  const held = await heldPersonTab("direct-narrowed-widened");
  const { j, home, session, own, person, work, origin } = held;
  try {
    expect((await work.use(holdBoth(own.id, origin))).isError).not.toBe(true);
    await narrowToProfile(j, work.agent.id);
    // The person uses their tab while the connection cannot reach it.
    const before = home.service.pageInventory(session.id)?.records.get(own.id)?.documentId;
    await person.cdp.send("Page.navigate", { url: `${origin}/while-outside` });
    await navigated(home, session.id, own.id, before);
    await person.cdp.send("Runtime.evaluate", { expression: "console.log('typed-while-outside')" });
    // The person gives it everything again.
    await setGrant(j, work.agent.id, { scope: "everything" });
    const after = await work.use(
      `const heard = []; if (typeof theirs !== "undefined") heard.push(theirs.drainEvents()); const page = await openPage(${JSON.stringify(own.id)}); heard.push(page.drainEvents()); return [typeof theirs, JSON.stringify(heard)];`,
    );
    expect(after.isError, text(after)).not.toBe(true);
    const [kept, heard] = lines(after);
    expect(kept).toBe("undefined");
    expect(heard).not.toContain("while-outside");
    expect(heard).not.toContain("typed-while-outside");
  } finally {
    await held.close();
  }
});

it("never delivers to a call after the narrowing what the person's tab said as the call before it ended", async () => {
  const held = await heldPersonTab("direct-narrowed-unacknowledged");
  const { j, own, work, origin } = held;
  try {
    // The person's page speaks as the first call settles: its console line is packed for the
    // context while no call reads it.
    const late = await work.use(
      `${holdBoth(own.id, origin).replace(/return \[mine\.tabId\];$/u, "")} await theirs.cdp("Runtime.evaluate", { expression: "setTimeout(() => console.log('said-as-it-ended'), 0)" }); return [mine.tabId];`,
    );
    expect(late.isError, text(late)).not.toBe(true);
    const [mineId] = lines(late);
    await narrowToProfile(j, work.agent.id);
    // Handle 1 in the next call's context is the agent's own page: nothing packed for the old
    // handle 1 reaches it, nor anything else of the old context.
    const after = await work.use(
      `const heard = []; if (typeof theirs !== "undefined") heard.push(theirs.drainEvents()); const page = await openPage(${JSON.stringify(mineId)}); heard.push(page.drainEvents()); return [typeof theirs, JSON.stringify(heard)];`,
    );
    expect(after.isError, text(after)).not.toBe(true);
    const [kept, heard] = lines(after);
    expect(kept).toBe("undefined");
    expect(heard).not.toContain("said-as-it-ended");
  } finally {
    await held.close();
  }
});

it("ends a connected agent's call on the pool when its grant changes in the middle of it: nothing more reaches the page", async () => {
  let narrow: (() => Promise<void>) | undefined;
  const held = await heldPersonTab("direct-narrowed-mid-call", async () => {
    const change = narrow;
    narrow = undefined;
    await change?.();
  });
  const { j, own, person, work } = held;
  try {
    narrow = () => narrowToProfile(j, work.agent.id);
    // The bind is decided, then the grant changes before the next command of the same call.
    const result = await work.use(
      `const page = await openPage(${JSON.stringify(own.id)}); await page.evaluate(() => { document.title = "after-narrowing"; }); return "ran";`,
    );
    expect(narrow).toBeUndefined();
    expect(result.isError, text(result)).toBe(true);
    expect(text(result)).not.toContain('"ran"');
    const title = await person.cdp.send<{ result: { value: string } }>("Runtime.evaluate", {
      expression: "document.title",
      returnByValue: true,
    });
    expect(title.result.value).not.toBe("after-narrowing");
  } finally {
    await held.close();
  }
});

it("loads a tab the person closed and reopened when the agent opens it first, on the pool: its address in a page of its own, never unknown", async () => {
  const held = await heldPersonTab("direct-reopened-agent-first");
  const { j, home, session, own, person, origin, work } = held;
  try {
    const address = `${origin}/before-close`;
    const before = home.service.pageInventory(session.id)?.records.get(own.id)?.documentId;
    await person.cdp.send("Page.navigate", { url: address });
    await navigated(home, session.id, own.id, before);
    await vi.waitFor(
      async () => {
        await home.service.flushPendingTabDescriptors();
        expect((await j.tabs.get(j.task.userId, own.id))?.url).toBe(address);
      },
      { timeout: 10_000 },
    );
    // The person closes the tab and reopens it at once: it has no page until it is used.
    const tabs = new TabService({
      store: j.tabs,
      pages: home.service.pageTabs,
      nativeTargets: { onTargetAcquired: () => () => undefined },
      authorizeMembership: async () => undefined,
      onError: (error: unknown) => {
        throw error;
      },
    } as never);
    await tabs.close({ kind: "person", ownerId: j.task.userId }, [own.id], "close");
    await j.tabs.reopen(j.task.userId, own.id, "reopen");
    expect((await j.tabs.get(j.task.userId, own.id))?.pageBinding).toBeNull();
    // The agent opens it before the person does: its address loads again.
    const opened = await work.use(
      `const page = await openPage(${JSON.stringify(own.id)}); return [await page.evaluate(() => location.href)];`,
    );
    expect(opened.isError, text(opened)).not.toBe(true);
    expect(lines(opened)).toEqual([address]);
    expect((await j.tabs.get(j.task.userId, own.id))?.pageBinding?.sessionId).not.toBe(session.id);
  } finally {
    await held.close();
  }
});

it("tells the person where a kept page handle works, with no holder record of the tab: two tabs, a later call on the earlier one", async () => {
  // Tester run 16: a script context kept its page handle across calls, and the Home named no
  // holder for the tab it worked in; Watch stayed on the launcher.
  const { site, origin } = await pagesSite();
  const j = await journey("direct-working-in-kept", { profile: true });
  try {
    const home = await j.startHome();
    let misfiled: { bindingId: string; threadId: string } | undefined;
    const work = await directWork(j, () => home, { misfileHolders: () => misfiled });
    // Another agent's session: the Home files this task's holder records under it.
    const other = await work.anotherAgent();
    tabOf(await other(`return (await newPage("${origin}/theirs")).tabId;`));
    const theirs = await sessionOf(j, other.id);
    misfiled = { bindingId: `session:${theirs.id}`, threadId: theirs.threadId };
    const first = tabOf(
      await work.use(`globalThis.a = await newPage("${origin}/one"); return a.tabId;`),
    );
    const second = tabOf(
      await work.use(`globalThis.b = await newPage("${origin}/two"); return b.tabId;`),
    );
    const { threadId } = await sessionOf(j, work.agent.id);
    expect(second).not.toBe(first);
    // The later call on the earlier tab, through the handle its context kept.
    let done = false;
    const later = work
      .use(
        `const page = await openPage(${JSON.stringify(first)}); if (page !== a) throw new Error("not kept"); await page.waitForTimeout(1500); await page.title(); await page.waitForTimeout(3000); return 1;`,
      )
      .finally(() => {
        done = true;
      });
    await work.untilWorking(async () => {
      expect(done).toBe(false);
      // The Home holds no record of the task in either tab.
      for (const tab of [first, second]) {
        const state = await home.service.pageTabs.state!(
          j.task.userId,
          await row(j, tab),
          j.database,
        );
        expect(state.usedBy.some(({ taskId }) => taskId === threadId)).toBe(false);
      }
      const last = work.workingIn.at(-1)!;
      expect(last.notice).toMatchObject({ threadId, tabId: first });
      expect(await watchLands(j, home, threadId, work.workingIn)).toBe(first);
    });
    const result = await later;
    expect(result.isError, text(result)).not.toBe(true);
    // Only the person who owns the Home heard it; nothing of it reached the agent.
    expect(new Set(work.workingIn.map(({ ownerUserId }) => ownerUserId))).toEqual(
      new Set([j.task.userId]),
    );
    expect(text(result)).not.toContain("workingIn");
  } finally {
    await j.close();
    site.close();
  }
});

it("publishes the first page from a pooled call after its delayed admission", async () => {
  const { site, origin } = await pagesSite();
  const j = await journey("direct-working-in-cold", { profile: true });
  const blocked = Promise.withResolvers<void>();
  const wake = Promise.withResolvers<void>();
  let result: Promise<unknown> | undefined;
  try {
    const home = await j.startHome();
    const pooled = home.service.pooledDirectBrowser.bind(home.service);
    vi.spyOn(home.service, "pooledDirectBrowser").mockImplementation((runnerId) => {
      const pool = pooled(runnerId);
      if (!pool) return pool;
      return {
        ...pool,
        reserve: async (...args) => {
          blocked.resolve();
          await wake.promise;
          return pool.reserve(...args);
        },
      };
    });
    const work = await directWork(j, () => home);
    const opening = work.use(`return (await newPage("${origin}/cold")).tabId;`);
    result = opening;
    await blocked.promise;
    const { threadId } = await sessionOf(j);
    expect(work.sessions.liveWork.places(j.task.userId)).toEqual([]);
    wake.resolve();
    const tab = tabOf(await opening);
    await work.untilWorking(async () =>
      expect(await watchLands(j, home, threadId, work.workingIn)).toBe(tab),
    );
  } finally {
    wake.resolve();
    await result?.catch(() => undefined);
    await j.close();
    site.close();
  }
});

it("tells the person where a script works once it opens a page, before any command on it", async () => {
  const { site, origin } = await pagesSite();
  const j = await journey("direct-working-in-open", { profile: true });
  try {
    const home = await j.startHome();
    const work = await directWork(j, () => home);
    const tab = tabOf(await work.use(`return (await newPage("${origin}/one")).tabId;`));
    const other = tabOf(await work.use(`return (await newPage("${origin}/two")).tabId;`));
    const { threadId } = await sessionOf(j);
    expect(work.workingIn.at(-1)?.notice.tabId).toBe(other);
    let done = false;
    // A fresh context opens the first tab again and sends nothing on it.
    const opening = work
      .useTab(
        `await openPage(${JSON.stringify(tab)}); await new Promise((resolve) => setTimeout(resolve, 3000)); return 1;`,
        tab,
      )
      .finally(() => {
        done = true;
      });
    await work.untilWorking(async () => {
      expect(done).toBe(false);
      expect(work.workingIn.at(-1)?.notice).toMatchObject({ threadId, tabId: tab });
      expect(await watchLands(j, home, threadId, work.workingIn)).toBe(tab);
    });
    const result = await opening;
    expect(result.isError, text(result)).not.toBe(true);
  } finally {
    await j.close();
    site.close();
  }
});

it("tells only the owner, within one notice of the first command, and no read an agent makes carries it", async () => {
  // The narrow look, finding 1: opensteer_state's activity forwarded the owner's activity rows,
  // the in-flight operation's tab included, to the connection (and to a Selected grant with no
  // resources). The value now rides one notice, to the owner, and nothing else.
  const { site, origin } = await pagesSite();
  const j = await journey("direct-working-in-owner-only", { profile: true });
  try {
    const home = await j.startHome();
    const work = await directWork(j, () => home);
    let done = false;
    const working = work
      .use(
        `const page = await newPage("${origin}/one"); await page.title(); await page.waitForTimeout(3000); await page.title(); return page.tabId;`,
      )
      .finally(() => {
        done = true;
      });
    const { threadId, id: sessionId } = await sessionOf(j);
    await work.untilWorking(() => expect(work.workingIn.length).toBeGreaterThan(0));
    const tab = work.workingIn[0]!.notice.tabId!;
    // One notice for the page it opened and every command on it: the tab did not change.
    expect(work.workingIn).toEqual([
      { ownerUserId: j.task.userId, notice: { threadId, sessionId, tabId: tab } },
    ]);
    // The owner's socket, attaching now, is told the same.
    expect(work.sessions.liveWork.places(j.task.userId)).toEqual([work.workingIn[0]!.notice]);
    // While it works there: every area this connection reads, and a Selected connection with no
    // resources, name no tab of it.
    const empty = await work.connectAs({ scope: "selected", tasks: false, resources: [] });
    const readers = [work.agent, empty];
    for (const reader of readers)
      for (const area of stateAreas) {
        const read = JSON.stringify(
          await reader.client
            .callTool({ name: "opensteer_state", arguments: { area } })
            .catch((error: unknown) => String(error)),
        );
        expect(done, area).toBe(false);
        expect(read, area).not.toContain(tab);
        expect(read, area).not.toContain("workingIn");
      }
    const result = await working;
    expect(result.isError, text(result)).not.toBe(true);
    expect(tabOf(result)).toBe(tab);
    // Its end changes nothing the owner is told: the session's one value stays its last tab.
    expect(work.workingIn).toHaveLength(1);
  } finally {
    await j.close();
    site.close();
  }
});

it("keeps each connection's workingIn to its own task, and starts over after the person's Stop and a new task", async () => {
  const { site, origin } = await pagesSite();
  const j = await journey("direct-working-in-two", { profile: true });
  try {
    const home = await j.startHome();
    const work = await directWork(j, () => home, { endsBrowserWork: true });
    const mine = tabOf(await work.use(`return (await newPage("${origin}/mine")).tabId;`));
    const first = await sessionOf(j, work.agent.id);
    const other = await work.anotherAgent();
    const theirs = tabOf(await other(`return (await newPage("${origin}/theirs")).tabId;`));
    const second = await sessionOf(j, other.id);
    expect(second.threadId).not.toBe(first.threadId);
    expect(heldWorkingIn(work.workingIn)).toMatchObject({
      [first.threadId]: { tabId: mine },
      [second.threadId]: { tabId: theirs },
    });
    expect(await watchLands(j, home, first.threadId, work.workingIn)).toBe(mine);
    expect(await watchLands(j, home, second.threadId, work.workingIn)).toBe(theirs);
    // The person stops the first agent's task: its record goes; the other's stays.
    await work.sessions.stopSession({
      ownerUserId: j.task.userId,
      threadId: first.threadId as ThreadId,
      sessionId: first.id,
    });
    await work.untilWorking(() =>
      expect(work.workingIn.at(-1)?.notice).toMatchObject({
        threadId: first.threadId,
        sessionId: first.id,
        tabId: null,
      }),
    );
    expect(heldWorkingIn(work.workingIn)).not.toHaveProperty(first.threadId);
    expect(heldWorkingIn(work.workingIn)).toHaveProperty(second.threadId);
    // Its next call hears of the Stop; the one after is a new task, in its own tab, and nothing
    // carries over.
    expect(text(await work.use(`return 1;`))).toContain("stopped_by_person");
    const next = tabOf(await work.use(`return (await newPage("${origin}/next")).tabId;`));
    const third = await sessionOf(j, work.agent.id);
    expect(third.threadId).not.toBe(first.threadId);
    expect(heldWorkingIn(work.workingIn)[third.threadId]).toMatchObject({
      sessionId: third.id,
      tabId: next,
    });
    expect(await watchLands(j, home, third.threadId, work.workingIn)).toBe(next);
  } finally {
    await j.close();
    site.close();
  }
});

it("clears the tab badge and Watch before publishing a connected agent's task as Done", async () => {
  const { site, origin } = await pagesSite();
  const j = await journey("direct-working-in-done", { profile: true });
  try {
    const home = await j.startHome();
    const work = await directWork(j, () => home, { endsBrowserWork: true });
    const tabId = tabOf(await work.use(`return (await newPage("${origin}/done")).tabId;`));
    const { id, threadId } = await sessionOf(j, work.agent.id);
    expect(await watchLands(j, home, threadId, work.workingIn)).toBe(tabId);
    const holder = async () =>
      (await home.service.pageTabs.state!(j.task.userId, await row(j, tabId), j.database)).usedBy;
    expect(await holder()).toContainEqual(expect.objectContaining({ taskId: threadId }));
    const published = Promise.withResolvers<{
      watch: readonly AgentPlace[];
      holders: Awaited<ReturnType<typeof holder>>;
    }>();
    const removeHooks = j.fixture.observePersonalReactions({
      notice: (notice) => {
        if (!notice.doneAgentSessions) return;
        work.sessions.taskDone(notice.doneAgentSessions);
        const watch = work.sessions.liveWork.places(j.task.userId);
        void holder().then((holders) => published.resolve({ watch, holders }), published.reject);
      },
      reaction: () => undefined,
    });
    try {
      const result = await j.store.setThreadDone({
        threadId: threadId as ThreadId,
        requestedBy: j.task.userId,
        idempotencyKey: "done-connected-task",
        done: true,
      });
      expect(result.thread.doneAt).not.toBeNull();
      expect(await published.promise).toEqual({ watch: [], holders: [] });
      expect(work.workingIn.at(-1)?.notice).toEqual({ threadId, sessionId: id, tabId: null });
      expect(await watchLands(j, home, threadId, work.workingIn)).toBeNull();
    } finally {
      removeHooks();
    }
  } finally {
    await j.close();
    site.close();
  }
});

it("names no tab for a whole-context browser_connect client: neither at its attach nor at its frames", async () => {
  // The narrow look, finding 2: a whole-context client may work in any page of its context; the
  // ticket's own tab is not where its frames go.
  const { site, origin } = await pagesSite();
  const j = await journey("direct-working-in-connect", { profile: true });
  let endpoint: Awaited<ReturnType<typeof standardCdpEndpoint>> | undefined;
  try {
    const home = await j.startHome();
    const work = await directWork(j, () => home);
    endpoint = await standardCdpEndpoint(() => home.service, cdpLiveWorkOf(work.sessions));
    const first = tabOf(await work.use(`return (await newPage("${origin}/one")).tabId;`));
    const second = tabOf(await work.use(`return (await newPage("${origin}/two")).tabId;`));
    const { threadId } = await sessionOf(j);
    expect(work.workingIn.at(-1)?.notice).toMatchObject({ threadId, tabId: second });
    const told = work.workingIn.length;
    const issued = await work.connectTab(first);
    expect(issued.isError, text(issued)).not.toBe(true);
    const cdp = await endpoint.open((issued.structuredContent as { endpoint: string }).endpoint);
    const targets = (await cdp.send("Target.getTargets")) as {
      result: { targetInfos: { targetId: string; type: string }[] };
    };
    for (const target of targets.result.targetInfos.filter(({ type }) => type === "page")) {
      const attached = (await cdp.send("Target.attachToTarget", {
        targetId: target.targetId,
        flatten: true,
      })) as { result: { sessionId: string } };
      await cdp.send("Runtime.evaluate", { expression: "1" }, attached.result.sessionId);
    }
    // Nothing new was said: the session's value is still the tab its script worked in last.
    expect(work.workingIn).toHaveLength(told);
    expect(work.sessions.liveWork.places(j.task.userId)).toEqual([
      expect.objectContaining({ threadId, tabId: second }),
    ]);
  } finally {
    await endpoint?.close();
    await j.close();
    site.close();
  }
});

it("clears where an agent works when the person closes that tab, and tells the owner", async () => {
  // The narrow look, finding 4.
  const { site, origin } = await pagesSite();
  const j = await journey("direct-working-in-closed", { profile: true });
  try {
    const home = await j.startHome();
    const work = await directWork(j, () => home);
    const tab = tabOf(await work.use(`return (await newPage("${origin}/one")).tabId;`));
    const { threadId, id: sessionId } = await sessionOf(j);
    const saved = await row(j, tab);
    const readHold = async () =>
      (await home.service.pageTabs.state!(j.task.userId, saved, j.database)).usedBy;
    expect(await readHold()).toEqual([{ taskId: threadId, since: expect.any(String) }]);
    expect(work.sessions.liveWork.places(j.task.userId)).toEqual([
      { threadId, sessionId, tabId: tab },
    ]);
    await personTabs(j, home, (ownerId, tabId) =>
      work.sessions.liveWork.forgetTab(ownerId, tabId),
    ).close({ kind: "person", ownerId: j.task.userId }, [tab as TabRecord["id"]], "person-close");
    expect(await readHold()).toEqual([]);
    expect(work.workingIn.at(-1)?.notice).toEqual({ threadId, sessionId, tabId: null });
    expect(work.sessions.liveWork.places(j.task.userId)).toEqual([]);
  } finally {
    await j.close();
    site.close();
  }
});

it("resets old script attachments and releases only inaccessible tabs on narrowing", async () => {
  // The narrow looks, findings 6 and 1: Everything narrowed to the same browser profile after a
  // profile-scoped script used a person's tab and a page of its own. The session stays (its
  // profile is still lent); what its next call would throw away on the grant revision change is
  // thrown away at once.
  const { site, origin } = await pagesSite();
  const j = await journey("direct-holder-narrowed", { profile: true });
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [own] = await home.service.savedPages(j.task.userId, session.id);
    if (!own?.pageBinding) throw new Error("The saved profile has no durable tab.");
    expect(own.openedBy).toBe("person");
    await j.draft();
    // Each script page attachment the session opens, and whether it was closed since.
    const attachments: { closed: boolean }[] = [];
    const attach = home.service.attachCdpForAgent.bind(home.service);
    vi.spyOn(home.service, "attachCdpForAgent").mockImplementation(async (...args) => {
      const relay = await attach(...args);
      const attachment = { closed: false };
      attachments.push(attachment);
      const close = relay.close;
      return Object.assign(relay, {
        close: () => {
          attachment.closed = true;
          close();
        },
      });
    });
    const work = await directWork(j, () => home, {
      grant: { scope: "everything" },
      realAuthority: true,
    });
    const mine = tabOf(
      await work.use(
        `globalThis.person = await openPage(${JSON.stringify(own.id)}); globalThis.mine = await newPage("${origin}/mine"); await person.title(); return mine.tabId;`,
      ),
    );
    const { threadId, id: sessionId } = await sessionOf(j);
    const holds = async (tabId: string) =>
      (
        await home.service.pageTabs.state!(j.task.userId, await row(j, tabId), j.database)
      ).usedBy.some(({ taskId }) => taskId === threadId);
    expect([await holds(own.id), await holds(mine)]).toEqual([true, true]);
    expect(work.sessions.liveWork.places(j.task.userId)).toHaveLength(1);
    expect(attachments.length).toBeGreaterThan(0);
    expect(attachments.every(({ closed }) => !closed)).toBe(true);
    const connection = commands(j.fixture, j.task.userId, {
      afterStop: (id, reason) => work.sessions.closeConnection(id, reason === "disconnect"),
    });
    await connection.update(work.agent.id, {
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: j.profile!.id }],
      },
    });
    await j.store.driveConnectionCleanups();
    // The session lives on under the profile it still holds.
    expect(
      (
        await j.database
          .selectFrom("agentSessions")
          .select("status")
          .where("id", "=", sessionId as never)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("active");
    // The agent keeps its page's hold. No old script attachment still sends.
    expect([await holds(own.id), await holds(mine)]).toEqual([false, true]);
    expect(work.workingIn.at(-1)?.notice).toEqual({ threadId, sessionId, tabId: null });
    expect(work.sessions.liveWork.places(j.task.userId)).toEqual([]);
    expect(attachments.map(({ closed }) => closed)).toEqual(attachments.map(() => true));
    // Its next command can still bind its own page, while the person's reads as absent.
    const refused = await work.use(`await openPage(${JSON.stringify(own.id)}); return 1;`);
    expect(text(refused)).toMatch(/not_found|not found/iu);
    const again = await work.use(
      `const page = await openPage(${JSON.stringify(mine)}); return await page.title();`,
    );
    expect(again.isError, text(again)).not.toBe(true);
    expect([await holds(own.id), await holds(mine)]).toEqual([false, true]);
    expect(work.sessions.liveWork.places(j.task.userId)).toEqual([
      { threadId, sessionId, tabId: mine },
    ]);
  } finally {
    await j.close();
    site.close();
  }
});

it("records no hold for a bind that a narrowing ended while it ran", async () => {
  // The narrow look, finding 2: a narrowing while openPage's bind waited at the browser use
  // record; the bind went on and noted its hold after the release.
  const j = await journey("direct-holder-narrowed-bind", { profile: true });
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [own] = await home.service.savedPages(j.task.userId, session.id);
    if (!own?.pageBinding) throw new Error("The saved profile has no durable tab.");
    await j.draft();
    const work = await directWork(j, () => home, { grant: { scope: "everything" } });
    const record = j.store.recordAgentBrowserUse.bind(j.store);
    vi.spyOn(j.store, "recordAgentBrowserUse").mockImplementation(async (...args) => {
      reached.resolve();
      await release.promise;
      return record(...args);
    });
    const stopped = Promise.withResolvers<void>();
    const stop = work.sessions.stopDirectOperation.bind(work.sessions);
    vi.spyOn(work.sessions, "stopDirectOperation").mockImplementation(async (...args) => {
      await stop(...args);
      stopped.resolve();
    });
    // The agent's first bind of the person's tab, paused inside the bind.
    const binding = work.use(
      `const page = await openPage(${JSON.stringify(own.id)}); await page.title(); return 1;`,
    );
    await reached.promise;
    const { threadId } = await sessionOf(j);
    const connection = commands(j.fixture, j.task.userId, {
      afterStop: (id, reason) => work.sessions.closeConnection(id, reason === "disconnect"),
    });
    await connection.update(work.agent.id, {
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: j.profile!.id }],
      },
    });
    const cleaning = j.store.driveConnectionCleanups();
    // The narrowing ends the call in flight; the bind resumes only after that.
    await stopped.promise;
    release.resolve();
    await cleaning;
    await binding.catch(() => undefined);
    expect(
      (
        await home.service.pageTabs.state!(j.task.userId, await row(j, own.id), j.database)
      ).usedBy.some(({ taskId }) => taskId === threadId),
    ).toBe(false);
  } finally {
    release.resolve();
    await j.close();
  }
});

it.each([false, true])(
  "releases only newly unreachable tabs after a call under the new grant (retry: %s)",
  async (retry) => {
    const { site, origin } = await pagesSite();
    const j = await journey("direct-narrowed-hold-after-new-call", { profile: true });
    try {
      const home = await j.startHome();
      const { session } = await home.service.start({
        ownerId: j.task.userId,
        profileId: j.profile!.id,
      });
      const [person] = await home.service.savedPages(j.task.userId, session.id);
      if (!person) throw new Error("The saved profile has no tab.");
      expect(person.openedBy).toBe("person");
      const work = await directWork(j, () => home, {
        realAuthority: true,
        grant: { scope: "everything" },
      });
      const kept = tabOf(await work.use(`return (await newPage("${origin}/kept")).tabId;`));
      const result = await work.use(
        `await (await openPage(${JSON.stringify(person.id)})).title();`,
      );
      expect(result.isError, text(result)).not.toBe(true);
      const { threadId, id: sessionId } = await sessionOf(j);
      const holders = async (tabId: string) =>
        (await home.service.pageTabs.state!(j.task.userId, await row(j, tabId), j.database)).usedBy;
      const keptHolders = await holders(kept);
      expect(keptHolders).toEqual([{ taskId: threadId, since: expect.any(String) }]);
      expect(await holders(person.id)).toEqual([{ taskId: threadId, since: expect.any(String) }]);
      const watched = [{ threadId, sessionId, tabId: person.id }];
      expect(work.sessions.liveWork.places(j.task.userId)).toEqual(watched);

      // The update commits before the cleanup callback. Run a call with the new grant on the
      // same task before invoking that cleanup, without taking up a different place in Watch.
      await narrowToProfile(j, work.agent.id);
      const answer = await work.use('return "new grant";');
      expect(answer.isError, text(answer)).not.toBe(true);
      expect(text(answer)).toContain("new grant");
      expect(await sessionOf(j)).toMatchObject({ id: sessionId, threadId });
      expect(work.sessions.liveWork.places(j.task.userId)).toEqual(watched);
      if (retry) {
        vi.spyOn(home.service, "pruneBindingTabs").mockRejectedValueOnce(
          new Error("The authority read failed."),
        );
        await expect(work.sessions.closeConnection(work.agent.id, false)).rejects.toThrow(
          "The authority read failed.",
        );
      }
      const cleanup = await j.store.driveConnectionCleanups({
        onCleanup: ({ connectionId }) => work.sessions.closeConnection(connectionId, false),
      });
      expect(cleanup.failures).toEqual([]);
      expect(cleanup.settled).toContain(work.agent.id);
      expect(await sessionOf(j)).toMatchObject({ id: sessionId, threadId });
      expect.soft(await holders(person.id)).toEqual([]);
      expect.soft(await holders(kept)).toEqual(keptHolders);
      expect(work.sessions.liveWork.places(j.task.userId)).toEqual([]);
    } finally {
      await j.close();
      site.close();
    }
  },
);

it("keeps a later call's tab and Watch until it settles across two narrowings", async () => {
  const { site, origin } = await pagesSite();
  const j = await journey("direct-overlapping-narrowings", { profile: true });
  const running: Promise<unknown>[] = [];
  const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  try {
    const home = await j.startHome();
    const work = await directWork(j, () => home, {
      realAuthority: true,
      grant: { scope: "everything" },
    });
    const tabA = tabOf(await work.use(`return (await newPage("${origin}/a")).tabId;`));
    const profileB = await j.store.createBrowserProfile({
      name: "Second profile",
      ownerId: j.task.userId,
      homeRunnerId: j.task.runnerId,
      idempotencyKey: "second-profile",
    });
    const tabB = tabOf(
      await work.agent.client.callTool({
        name: "browser_use",
        arguments: {
          profileId: profileB.id,
          code: `return (await newPage("${origin}/b", { profileId: ${JSON.stringify(profileB.id)} })).tabId;`,
          reason: "Read the second tab",
        },
      }),
    );
    const { threadId, id: sessionId } = await sessionOf(j, work.agent.id);
    const run = work.sessions.run.bind(work.sessions);
    const start = async (index: 0 | 1, tab: string) => {
      vi.spyOn(work.sessions, "run").mockImplementationOnce((operation) =>
        run({
          ...operation,
          execute: async (context) => {
            const result = await operation.execute(context);
            entered[index].resolve();
            await release[index].promise;
            return result;
          },
        }),
      );
      const call = work.useTab(
        `return await (await openPage(${JSON.stringify(tab)})).title();`,
        tab,
      );
      running.push(call);
      await Promise.race([
        entered[index].promise,
        call.then((answer) => {
          throw new Error(`Call settled before it could be paused: ${text(answer)}`);
        }),
      ]);
    };
    const firstPrune = Promise.withResolvers<void>();
    const prune = home.service.pruneBindingTabs.bind(home.service);
    vi.spyOn(home.service, "pruneBindingTabs").mockImplementationOnce(async (...args) => {
      try {
        return await prune(...args);
      } finally {
        firstPrune.resolve();
      }
    });

    // Exercise the Home's cleanup callbacks separately from ending the durable session.
    await start(0, tabA);
    await setGrant(j, work.agent.id, {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId: profileB.id }],
    });
    await work.sessions.closeConnection(work.agent.id, false);
    await start(1, tabB);
    await setGrant(j, work.agent.id, { scope: "selected", tasks: false, resources: [] });
    await work.sessions.closeConnection(work.agent.id, false);
    release[0].resolve();
    await running[0];
    await firstPrune.promise;

    const holders = async (tab: string) =>
      (await home.service.pageTabs.state!(j.task.userId, await row(j, tab), j.database)).usedBy;
    expect.soft(await holders(tabB)).toEqual([{ taskId: threadId, since: expect.any(String) }]);
    expect
      .soft(work.sessions.liveWork.places(j.task.userId))
      .toEqual([{ threadId, sessionId, tabId: tabB }]);

    release[1].resolve();
    await running[1];
    await work.untilWorking(() => expect(work.sessions.liveWork.places(j.task.userId)).toEqual([]));
    expect(await holders(tabA)).toEqual([]);
    expect(await holders(tabB)).toEqual([]);
  } finally {
    for (const gate of release) gate.resolve();
    await Promise.allSettled(running);
    await j.close();
    site.close();
  }
});

it.each([false, true])(
  "keeps a reachable tab after narrowed work settles, with a new-grant call: %s",
  async (newCall) => {
    const { site, origin } = await pagesSite();
    const j = await journey("direct-running-holder-narrowed", { profile: true });
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let running: Promise<unknown> | undefined;
    try {
      const home = await j.startHome();
      const work = await directWork(j, () => home, {
        grant: { scope: "everything" },
      });
      const tab = tabOf(await work.use(`return (await newPage("${origin}/one")).tabId;`));
      const { threadId, id: sessionId } = await sessionOf(j);
      const holders = async () =>
        (await home.service.pageTabs.state!(j.task.userId, await row(j, tab), j.database)).usedBy;
      expect(await holders()).toEqual([{ taskId: threadId, since: expect.any(String) }]);
      const run = work.sessions.run.bind(work.sessions);
      vi.spyOn(work.sessions, "run").mockImplementationOnce((operation) =>
        run({
          ...operation,
          execute: async (context) => {
            const result = await operation.execute(context);
            reached.resolve();
            await release.promise;
            return result;
          },
        }),
      );
      running = work.useTab(
        `const page = await openPage(${JSON.stringify(tab)}); return await page.title();`,
        tab,
      );
      await reached.promise;
      const connection = commands(j.fixture, j.task.userId, {
        afterStop: (id, reason) => work.sessions.closeConnection(id, reason === "disconnect"),
      });
      await connection.update(work.agent.id, {
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: j.profile!.id }],
        },
      });
      // The abort has cut off sends, but its executor still owns the old presentation until it ends.
      expect.soft(await holders()).toEqual([{ taskId: threadId, since: expect.any(String) }]);
      expect.soft(work.workingIn.at(-1)?.notice).toEqual({ threadId, sessionId, tabId: tab });
      const openAgain = () => work.use(`return (await newPage("${origin}/next")).tabId;`);
      const nextTab = newCall ? tabOf(await openAgain()) : null;
      release.resolve();
      await running;
      await work.sessions.drain();
      expect(await holders()).toEqual([{ taskId: threadId, since: expect.any(String) }]);
      if (nextTab) {
        expect(work.sessions.liveWork.places(j.task.userId)).toEqual([
          { threadId, sessionId, tabId: nextTab },
        ]);
        expect(
          (await home.service.pageTabs.state!(j.task.userId, await row(j, nextTab), j.database))
            .usedBy,
        ).toEqual([{ taskId: threadId, since: expect.any(String) }]);
        return;
      }
      expect(work.sessions.liveWork.places(j.task.userId)).toEqual([
        { threadId, sessionId, tabId: tab },
      ]);
      expect(
        (
          await work.useTab(
            `const page = await openPage(${JSON.stringify(tab)}); return await page.title();`,
            tab,
          )
        ).isError,
      ).not.toBe(true);
      expect(await holders()).toEqual([{ taskId: threadId, since: expect.any(String) }]);
    } finally {
      release.resolve();
      await running?.catch(() => undefined);
      await j.close();
      site.close();
    }
  },
);

it.each(["idle", "interrupted"] as const)(
  "publishes the newly unreachable tab's badge removal after narrowing %s work",
  async (phase) => {
    let subscriber: { tabId: string; read: () => Promise<void> } | undefined;
    // The runtime publishes the tab resource only when stateChanged is true.
    const publications: Promise<void>[] = [];
    const j = await journey("direct-narrowed-tab-subscriber", {
      profile: true,
      onTabsChanged: (_owner, ids, stateChanged) => {
        if (stateChanged && subscriber && (!ids || ids.some((id) => id === subscriber?.tabId)))
          publications.push(subscriber.read());
      },
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let running: Promise<unknown> | undefined;
    try {
      const home = await j.startHome();
      const { session } = await home.service.start({
        ownerId: j.task.userId,
        profileId: j.profile!.id,
      });
      const [person] = await home.service.savedPages(j.task.userId, session.id);
      if (!person) throw new Error("The saved profile has no tab.");
      const tab = person.id;
      const work = await directWork(j, () => home, {
        grant: { scope: "everything" },
        realAuthority: true,
      });
      const held = await work.use(`return await (await openPage(${JSON.stringify(tab)})).title();`);
      expect(held.isError, text(held)).not.toBe(true);
      const { threadId } = await sessionOf(j);
      const readTab = async () =>
        (await home.service.pageTabs.state!(j.task.userId, await row(j, tab), j.database)).usedBy;
      let shown = await readTab();
      expect(shown).toEqual([{ taskId: threadId, since: expect.any(String) }]);
      if (phase === "interrupted") {
        const run = work.sessions.run.bind(work.sessions);
        vi.spyOn(work.sessions, "run").mockImplementationOnce((operation) =>
          run({
            ...operation,
            execute: async (context) => {
              const result = await operation.execute(context);
              entered.resolve();
              await release.promise;
              return result;
            },
          }),
        );
        running = work.useTab(
          `return await (await openPage(${JSON.stringify(tab)})).title();`,
          tab,
        );
        await entered.promise;
      }
      subscriber = {
        tabId: tab,
        async read() {
          shown = await readTab();
        },
      };
      await commands(j.fixture, j.task.userId, {
        afterStop: (id, reason) => work.sessions.closeConnection(id, reason === "disconnect"),
      }).update(work.agent.id, {
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: j.profile!.id }],
        },
      });
      if (running) {
        expect(shown).toEqual([{ taskId: threadId, since: expect.any(String) }]);
        release.resolve();
        await running;
      }
      await vi.waitFor(
        async () => {
          await Promise.all(publications);
          expect(shown).toEqual([]);
        },
        { timeout: 1_000 },
      );
      expect(await readTab()).toEqual([]);
      expect(
        text(await work.use(`return await (await openPage(${JSON.stringify(tab)})).title();`)),
      ).toMatch(/not_found|not found/iu);
      await Promise.all(publications);
      expect(shown).toEqual([]);
    } finally {
      release.resolve();
      await running?.catch(() => undefined);
      await Promise.allSettled(publications);
      await j.close();
    }
  },
);

it("records profile deletion as the reason a handed-off browser call is uncertain", async () => {
  const { site, origin } = await pagesSite();
  let sessions: AgentSessionService | undefined;
  const j = await journey("direct-receipt-profile-deleted", {
    profile: true,
    onProfileArchived: (id) => sessions?.profileDeleted(id),
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let running: Promise<unknown> | undefined;
  try {
    const home = await j.startHome();
    const work = await directWork(j, () => home);
    sessions = work.sessions;
    const tab = tabOf(await work.use(`return (await newPage("${origin}/one")).tabId;`));
    const run = work.sessions.run.bind(work.sessions);
    vi.spyOn(work.sessions, "run").mockImplementationOnce((operation) =>
      run({
        ...operation,
        execute: async (context) => {
          const result = await operation.execute(context);
          entered.resolve();
          await release.promise;
          await context.recheck();
          return result;
        },
      }),
    );
    const call = work.useTab(`return await (await openPage(${JSON.stringify(tab)})).title();`, tab);
    running = call;
    await entered.promise;
    await home.service.deleteProfile({ ownerId: j.task.userId, profileId: j.profile!.id });
    release.resolve();
    const reply = await call;
    expect(reply).toMatchObject({
      isError: true,
      structuredContent: {
        status: "unknown",
        error: {
          message: "The connected agent's access to this work ended.",
          next: "Part of it may have happened. Check the current state before doing anything else.",
        },
      },
    });
    const { operations } = await listAgentOperations(j.database, {
      userId: j.task.userId,
      connectionId: work.agent.id,
      limit: 10,
    });
    const operation = operations.find(({ outcome }) => outcome === "unknown")!;
    expect(operation.ending).toBe("profile-deleted");
    expect(operationRow(operation).detail).toBe(
      "You deleted the browser profile while this ran. Part of it may have happened. Check before trying again.",
    );
  } finally {
    release.resolve();
    await running?.catch(() => undefined);
    await j.close();
    site.close();
  }
});

it("clears where an agent works and its holds when its browser session ends, as a profile's deletion ends it", async () => {
  // The narrow look, finding 4: a deleted profile ends its browser sessions, and their holds
  // go with them, at the one place a session's holds are let go of.
  const { site, origin } = await pagesSite();
  const told: { ownerId: string; tabIds: readonly string[] }[] = [];
  let forget: ((ownerId: string, tabIds: readonly string[]) => void) | undefined;
  const j = await journey("direct-holder-profile-deleted", {
    profile: true,
    onHoldsDropped: (ownerId, tabIds) => {
      told.push({ ownerId, tabIds });
      forget?.(ownerId, tabIds);
    },
  });
  try {
    const home = await j.startHome();
    const work = await directWork(j, () => home);
    forget = (ownerId, tabIds) => {
      for (const tabId of tabIds) work.sessions.liveWork.forgetTab(ownerId as never, tabId);
    };
    const tab = tabOf(await work.use(`return (await newPage("${origin}/one")).tabId;`));
    const { threadId, id: sessionId } = await sessionOf(j);
    expect(work.sessions.liveWork.places(j.task.userId)).toEqual([
      { threadId, sessionId, tabId: tab },
    ]);
    // A deleted profile stops each of its browser sessions (deleteProfile -> stop); in this pooled
    // fixture the deletion then waits on the computer, so the same stop is driven here.
    await home.service.stop(j.task.userId, (await row(j, tab)).pageBinding!.sessionId);
    // Let go of with the session's end, which republishes the tabs' rows.
    await j.untilTabs(() => expect(told.some(({ tabIds }) => tabIds.includes(tab))).toBe(true));
    expect(work.workingIn.at(-1)?.notice).toEqual({ threadId, sessionId, tabId: null });
    expect(work.sessions.liveWork.places(j.task.userId)).toEqual([]);
  } finally {
    await j.close();
    site.close();
  }
});

it.each([
  ["the person's Stop of its task", "session"],
  ["a stop of the operation alone, as the Disconnect worker sends it", "operation"],
] as const)(
  "ends browser_connect with the stop's receipt and no endpoint when %s comes between the ticket and the reply",
  async (_, stop) => {
    // The narrow look, finding 7.
    const { site, origin } = await pagesSite();
    const ticketed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let pause = false;
    const j = await journey(`direct-connect-stopped-${stop}`, { profile: true });
    try {
      const home = await j.startHome();
      const work = await directWork(j, () => home, {
        endsBrowserWork: true,
        afterTicket: async () => {
          if (!pause) return;
          ticketed.resolve();
          await release.promise;
        },
      });
      const tab = tabOf(await work.use(`return (await newPage("${origin}/one")).tabId;`));
      const { threadId, id: sessionId } = await sessionOf(j);
      pause = true;
      const connecting = work.connectTab(tab);
      await ticketed.promise;
      if (stop === "session")
        await work.sessions.stopSession({
          ownerUserId: j.task.userId,
          threadId: threadId as ThreadId,
          sessionId,
        });
      else {
        const { id } = await j.database
          .selectFrom("agentOperations")
          .select("id")
          .where("sessionId", "=", sessionId as never)
          .where("tool", "=", "browser_connect")
          .executeTakeFirstOrThrow();
        await work.sessions.stopDirectOperation(id, "stopped");
      }
      release.resolve();
      const reply = await connecting;
      expect(text(reply)).not.toContain("endpoint");
      expect(reply.structuredContent).not.toMatchObject({ status: "completed" });
    } finally {
      release.resolve();
      await j.close();
      site.close();
    }
  },
);

it.each([
  ["Disconnect", "revoke"],
  ["narrowed grant", "narrow"],
] as const)(
  "ends a connected agent's holds on its tabs with its session's end by a %s, after its calls finished",
  async (_, end) => {
    // Measured on a Cloud Computer: a disconnected connection's task stayed its tabs' holder
    // until the person closed them; a Stop removed it.
    const { site, origin } = await pagesSite();
    const j = await journey(`direct-holder-ends-${end}`, { profile: true });
    try {
      const home = await j.startHome();
      const work = await directWork(j, () => home, { endsBrowserWork: true });
      const tab = tabOf(await work.use(`return (await newPage("${origin}/one")).tabId;`));
      const { threadId, id: sessionId } = await sessionOf(j);
      const holds = async () =>
        (
          await home.service.pageTabs.state!(j.task.userId, await row(j, tab), j.database)
        ).usedBy.some(({ taskId }) => taskId === threadId);
      expect(await holds()).toBe(true);
      expect(work.sessions.liveWork.places(j.task.userId)).toEqual([
        { threadId, sessionId, tabId: tab },
      ]);
      const connection = commands(j.fixture, j.task.userId, {
        afterStop: (id, reason) => work.sessions.closeConnection(id, reason === "disconnect"),
      });
      if (end === "revoke") await connection.revoke(work.agent.id);
      else {
        const other = await j.store.createBrowserProfile({
          name: "Other profile",
          ownerId: j.task.userId,
          homeRunnerId: j.task.runnerId,
          idempotencyKey: "other-profile-after-narrowing",
        });
        await setGrant(j, work.agent.id, {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: other.id }],
        });
        const result = await work.agent.client.callTool({
          name: "browser_use",
          arguments: { profileId: other.id, code: 'return "new grant";', reason: "Continue work" },
        });
        expect(result.isError, text(result)).not.toBe(true);
        expect(await sessionOf(j)).toMatchObject({ id: sessionId, threadId });
        // With a withdrawn operation target, the Disconnect set ends this session outright.
        const cleanup = await j.store.driveConnectionCleanups({
          onCleanup: ({ connectionId }) => work.sessions.closeConnection(connectionId, false),
        });
        expect(cleanup.failures).toEqual([]);
        expect(cleanup.settled).toContain(work.agent.id);
        expect(
          await j.database
            .selectFrom("agentSessions")
            .select("status")
            .where("id", "=", sessionId)
            .executeTakeFirst(),
        ).toEqual({ status: "ended" });
      }
      await j.store.driveConnectionCleanups();
      await j.untilTabs(async () => expect(await holds()).toBe(false));
      expect(work.sessions.liveWork.places(j.task.userId)).toEqual([]);
      expect(work.workingIn.at(-1)?.notice).toEqual({ threadId, sessionId, tabId: null });
    } finally {
      await j.close();
      site.close();
    }
  },
);

it("names the task as the holder of the tab it works in while the person's viewers watch it: one before the call, a second during it", async () => {
  // The owner's setup, run 16: the Mac app and a web app both had the task's tab open. The
  // holder must be found by the tab itself, whatever session its page is bound to now.
  /** Taken while sampling is on: at each command of the script, and at each tabs publish. */
  const samples: Promise<boolean>[] = [];
  let sample: (() => void) | undefined;
  const j = await journey("direct-holder-viewers", {
    profile: true,
    onTabsChanged: () => sample?.(),
  });
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [tab] = await home.service.savedPages(j.task.userId, session.id);
    if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
    await j.draft();
    const work = await directWork(j, () => home, { onScriptCommand: () => sample?.() });
    const first = j.viewer(home, session.id, "watch");
    await first.attaching;
    const bound = (await row(j, tab.id)).pageBinding?.sessionId;
    let done = false;
    const working = work
      .useTab(
        `const page = await openPage(${JSON.stringify(tab.id)}); for (let step = 0; step < 8; step++) { await page.title(); await page.waitForTimeout(500); } await page.title(); return 1;`,
        tab.id,
      )
      .finally(() => {
        done = true;
      });
    const { threadId } = await sessionOf(j);
    const holds = async () =>
      (
        await home.service.pageTabs.state!(j.task.userId, await row(j, tab.id), j.database)
      ).usedBy.some(({ taskId }) => taskId === threadId);
    await j.untilTabs(async () => expect(await holds()).toBe(true));
    // A second viewer of the same tab, while the call works in it.
    const second = j.viewer(home, (await row(j, tab.id)).pageBinding!.sessionId, "control");
    await second.attaching;
    // From now until the call ends, each command it sends and each tabs publish reads the holder.
    expect(done).toBe(false);
    sample = () => {
      if (!done) samples.push(holds());
    };
    const result = await working;
    sample = undefined;
    expect(result.isError, text(result)).not.toBe(true);
    const seen = await Promise.all(samples);
    // Whether the person's viewing moved the tab's page to another session, it named the task.
    const now = (await row(j, tab.id)).pageBinding?.sessionId;
    console.info(`holder viewers: bound ${bound} -> ${now}; held ${seen.join(",")}`);
    // Its last command at least, and others before it while both viewers watched.
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every(Boolean)).toBe(true);
  } finally {
    await j.close();
  }
});
