import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, vi } from "vitest";

import {
  AgentWorkService,
  type PooledBrowserUseTrace,
} from "../apps/host/src/agent-work/agent-work-service.js";
import { BrowserScriptService } from "../apps/host/src/browser-use/browser-script-service.js";
import { TabService } from "../apps/host/src/tabs/tab-service.js";
import { agentWatchTab } from "../packages/client/src/host/agent-place-links.js";
import { createConnectionRpcHandlers } from "../apps/host/src/mcp/connections/connection-routes.js";
import { CommandTools } from "../apps/host/src/mcp/handlers/commands.js";
import { eventWait } from "./event-wait.test-support.js";
import { tabReadAuthority } from "../apps/host/src/tabs/tab-authority.js";
import { AgentConnectionStore } from "../packages/database/src/agent-connection-store.js";
import {
  AgentConnectionIdSchema,
  type AgentConnectionId,
  type AgentGrant,
  type AgentLivePlace,
  OpensteerError,
  type TabHolder,
  TabSchema,
  tabWorkOwner,
  type WorkOwner,
  workOwnerKey,
} from "../packages/core/src/index.js";
import {
  BrowserScriptConfinement,
  BrowserToolHandlers,
} from "../apps/host/src/mcp/handlers/browser.js";
import {
  commands,
  connection,
  serveMcp,
} from "../apps/host/src/mcp/connection-caller.test-support.js";
import {
  placeChanges,
  type AgentPlaceChange,
} from "../apps/host/src/agent-work/agent-live-work.test-support.js";
import { type TabRecord } from "../packages/database/src/index.js";

import { journey } from "./browser-pool-journey.test-support.js";

export type Journey = Awaited<ReturnType<typeof journey>>;
export type Home = Awaited<ReturnType<Journey["startHome"]>>;

/**
 * A connected agent's direct browser work on the pooled browser, through the one door and the
 * real script service. The tab list is the Home's own rows; authority stays in the database.
 */
export async function directWork(
  j: Journey,
  home: () => Home,
  options: {
    /** Read tabs as the Home's tab service does, through the tab authority (rule 1). */
    readonly realAuthority?: boolean;
    /** The connection's grant; selected on the profile unless given. */
    readonly grant?: AgentGrant;
    /** Runs after a script's bind decided its tab and bound the page, inside the call. */
    readonly afterBind?: () => Promise<void>;
    /** The end of the agent's work ends its browser work, as the Home wires it (its binding's scripts). */
    readonly endsBrowserWork?: boolean;
    /** Each call's own bound (two minutes). */
    readonly executionMs?: number;
    readonly onPooledBrowserUseTiming?: (trace: PooledBrowserUseTrace) => void;
    /**
     * The Home's holder record for each tab a script opens or binds is filed under the binding
     * this names (another agent's work), and a kept handle taken up again refreshes none: the
     * agent holds no record of the tabs it works in.
     */
    readonly misfileHolders?: () =>
      { readonly bindingId: string; readonly owner: WorkOwner } | undefined;
    /** Each command a script sends, after its recheck, with the tab it goes to. */
    readonly onScriptCommand?: (tabId: string) => void;
    /** Runs once a browser_connect ticket was issued, before its reply. */
    readonly afterTicket?: () => Promise<void>;
  } = {},
) {
  let tabChange: ((tab: TabRecord) => TabRecord | Promise<TabRecord>) | undefined;
  const ownerId = j.task.userId;
  const row = async (tabId: string) => {
    const tab = await j.tabs.get(ownerId, tabId as TabRecord["id"]);
    if (!tab) throw new Error("No such tab.");
    return tab;
  };
  const misfile = (actor: never) => {
    const elsewhere = options.misfileHolders?.();
    return elsewhere
      ? ({
          ...(actor as object),
          owner: elsewhere.owner,
          authority: {
            ...(actor as { authority: object }).authority,
            agentBindingId: elsewhere.bindingId,
          },
        } as never)
      : actor;
  };
  // The agent's own page: the Home's page service opens it and its tab row is written, as the
  // tab service does (whose authorization this fixture does not repeat).
  const open = async (actor: never, target: never, key: string) => {
    const write = await home().service.pageTabs.open(misfile(actor), target, `fixture:${key}`);
    await j.tabs.open(write, `fixture:${key}`);
    await home().service.pageTabs.admitted?.(write);
    return { tab: { tabId: write.id } };
  };
  const readable = async (actor: never, tab: TabRecord) =>
    !options.realAuthority || (await (await tabReadAuthority(actor, j.database))(tab));
  const scriptTabs = {
    browserScriptPages: async function* (actor: never) {
      const { rows } = await j.tabs.snapshot(ownerId);
      for (const tab of rows) if (tab.kind === "page" && (await readable(actor, tab))) yield tab;
    },
    bindBrowserScript: async (actor: never, tabId: string) => {
      const tab = await row(tabId);
      if (!(await readable(actor, tab)))
        throw new OpensteerError({ code: "not_found", message: "Tab not found." });
      const binding = await home().service.pageTabs.bindBrowserScript!(misfile(actor), tab);
      await options.afterBind?.();
      return binding;
    },
    open,
    get: async (_owner: unknown, tabId: string) => {
      const tab = await row(tabId);
      return { kind: tab.kind, profile: tab.profileId ? { profileId: tab.profileId } : null };
    },
  };
  let endBrowserWork: (bindingId: string, reason: string) => void = () => {};
  /** What the person who owns the Home was told of where each agent works, in order. */
  const workingIn: { readonly ownerUserId: string; readonly notice: AgentPlaceChange }[] = [];
  const { changed: workingChanged, until: untilWorking } = eventWait();
  const agentWork = new AgentWorkService({
    store: j.store,
    holdMs: 0,
    ...(options.onPooledBrowserUseTiming
      ? { onPooledBrowserUseTiming: options.onPooledBrowserUseTiming }
      : {}),
    onLiveWork: placeChanges((ownerUserId, notice) => {
      workingIn.push({ ownerUserId, notice });
      workingChanged();
    }),
    // As the Home's runtime wires it: work a narrowing leaves running starts afresh.
    resetBinding: (bindingId, revision) =>
      scripts.resetBrowserScriptsForBinding(bindingId, revision),
    releaseBindingPlaces: (bindingId) => home().service.releaseHolds(bindingId),
    pruneBindingTabs: (...args) => home().service.pruneBindingTabs(...args),
    ...(options.executionMs ? { executionMs: options.executionMs } : {}),
    ...(options.endsBrowserWork
      ? { closeBinding: (bindingId: string, reason: string) => endBrowserWork(bindingId, reason) }
      : {}),
  });
  const confinement = new BrowserScriptConfinement();
  const scripts = new BrowserScriptService({
    browser: options.misfileHolders
      ? new Proxy(home().service, {
          get: (target, key) =>
            key === "tabTakenUp"
              ? undefined
              : (Reflect.get(target, key) as unknown) instanceof Function
                ? (Reflect.get(target, key) as (...args: unknown[]) => unknown).bind(target)
                : Reflect.get(target, key),
        })
      : home().service,
    store: j.store,
    tabs: confinement.tabs(scriptTabs as never),
    // As the Home's runtime wires it.
    workingIn: (bindingId: string, tabId: never) => {
      options.onScriptCommand?.(tabId);
      agentWork.liveWork.note(bindingId, tabId);
    },
  } as never);
  // As the Home's runtime: the end of the agent's work closes its raw CDP and its scripts'
  // browser work.
  endBrowserWork = (bindingId, reason) => {
    home().service.closeStandardCdpForBinding(bindingId, reason);
    void scripts.closeBrowserScriptsForBinding(bindingId).catch(() => undefined);
  };
  /** The tab row a connection reads; a test can make the next reads see a changed tab. */
  const tabRow = async (tabId: string) => {
    const tab = await row(tabId);
    return tabChange ? await tabChange(tab) : tab;
  };
  const handlers = new BrowserToolHandlers({
    agentWork,
    tabs: {
      // The owner's own page tabs, as a connection with this grant lists them.
      list: async () => ({
        tabs: (await j.tabs.snapshot(ownerId)).rows
          .filter((tab) => tab.kind === "page")
          .map((tab) => ({ tabId: tab.id })),
      }),
      open,
      connectionTab: async (_actor: never, tabId: string) => tabRow(tabId),
      bindBrowserScript: async (actor: never, tabId: string) =>
        home().service.pageTabs.bindBrowserScript!(actor, await row(tabId)),
    } as never,
    scripts,
    confinement,
    profiles: (owner) => home().service.listProfiles(owner),
    requireDevice: (runnerId) => j.store.requireSelfDeviceId(runnerId),
    issueTicket: async (input) => {
      const issued = await home().service.issueStandardCdpTicket(input);
      await options.afterTicket?.();
      return issued;
    },
    pooledBrowser: (runnerId) => home().service.pooledDirectBrowser(runnerId),
    // As the Home wires it: the connection's own read of the tab row.
    pooledTab: async (_actor: never, tabId: string) => tabRow(tabId),
    origin: new URL("https://home.example.test"),
  });
  // The Home's command tools too, reading as the Home registers its reads (opensteer_state).
  const reads = createConnectionRpcHandlers({
    store: new AgentConnectionStore(j.database),
  } as never);
  const url = await serveMcp(j.fixture, {
    browser: handlers,
    commands: new CommandTools({
      database: j.database,
      registry: {} as never,
      administration: {} as never,
      requests: () => undefined,
      secretDigestKey: Buffer.alloc(32),
      reads: () => reads,
    }),
  });
  const agent = await connection(j.store, url, {
    userId: ownerId,
    accessMode: "full-access",
    grant: options.grant ?? {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId: j.profile!.id }],
    },
  });
  const use = (code: string) =>
    agent.client.callTool({
      name: "browser_use",
      arguments: { profileId: j.profile!.id, code, reason: "Read the draft" },
    });
  const resume = (code: string, operationId: string) =>
    agent.client.callTool({
      name: "browser_use",
      arguments: { profileId: j.profile!.id, code, reason: "Read the draft", operationId },
    });
  const connect = () =>
    agent.client.callTool({
      name: "browser_connect",
      arguments: { profileId: j.profile!.id, reason: "Drive the page" },
    });
  const useTab = (code: string, tabId: string, operationId?: string) =>
    agent.client.callTool({
      name: "browser_use",
      arguments: { tabId, code, reason: "Read the draft", ...(operationId ? { operationId } : {}) },
    });
  const connectTab = (tabId: string) =>
    agent.client.callTool({
      name: "browser_connect",
      arguments: { tabId, reason: "Drive the page" },
    });
  /** From now on, reads of a tab see it changed by `change`; undefined restores them. */
  const changeTabs = (change: ((tab: TabRecord) => TabRecord | Promise<TabRecord>) | undefined) => {
    tabChange = change;
  };
  /** Another connection of the same person, with the same grant: another agent. */
  const anotherAgent = async () => {
    const other = await connection(j.store, url, {
      userId: ownerId,
      accessMode: "full-access",
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: j.profile!.id }],
      },
    });
    const use = (code: string) =>
      other.client.callTool({
        name: "browser_use",
        arguments: { profileId: j.profile!.id, code, reason: "Read the draft" },
      });
    return Object.assign(use, {
      id: other.id,
      useTab: (code: string, tabId: string) =>
        other.client.callTool({
          name: "browser_use",
          arguments: { tabId, code, reason: "Read the draft" },
        }),
    });
  };
  /** Another connection of the same person, with this grant. */
  const connectAs = (grant: AgentGrant) =>
    connection(j.store, url, { userId: ownerId, accessMode: "full-access", grant });
  return {
    agentWork,
    scripts,
    workingIn,
    /** `check`'s value once it passes, checked again at each notice the owner is told. */
    untilWorking,
    connectAs,
    agent,
    use,
    resume,
    connect,
    useTab,
    connectTab,
    changeTabs,
    anotherAgent,
  };
}

/** The tab row the Home keeps for `tabId`. */
export const row = async (j: Journey, tabId: string) => {
  const tab = await j.tabs.get(j.task.userId, tabId as TabRecord["id"]);
  if (!tab) throw new Error("No such tab.");
  return tab;
};

export const text = (result: Awaited<ReturnType<Awaited<ReturnType<typeof directWork>>["use"]>>) =>
  JSON.stringify(result.content);

export async function unansweredAtChannelLoss(key: string, channelDeadlineMs: number) {
  const j = await journey(key, { profile: true, channelDeadlineMs });
  const home = await j.startHome();
  const { session } = await home.service.start({
    ownerId: j.task.userId,
    profileId: j.profile!.id,
  });
  const [tab] = await home.service.savedPages(j.task.userId, session.id);
  if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
  const page = await j.draft();
  const work = await directWork(j, () => home);
  const read = `return await page.js("document.querySelector('input').value")`;
  const bound = await work.use(`globalThis.page = await openPage(${JSON.stringify(tab.id)});`);
  expect(bound.isError, text(bound)).not.toBe(true);
  const sent = async () =>
    (
      await page.cdp.send<{ result: { value?: number } }>("Runtime.evaluate", {
        expression: "window.__sent ?? 0",
        returnByValue: true,
      })
    ).result.value;
  const document = home.service.pageInventory(session.id)?.records.get(tab.id)?.documentId;
  // The page receives the command and never answers it.
  const hanging = work.use(
    `return await page.js("(window.__sent = (window.__sent ?? 0) + 1, new Promise(() => {}))")`,
  );
  await vi.waitFor(async () => expect(await sent()).toBe(1));
  j.runnerDown();
  // The agent hears that the Home lost track of it, never that it failed.
  const result = await hanging;
  expect(result.structuredContent, text(result)).toMatchObject({ status: "unknown" });
  const operations = () =>
    j.database
      .selectFrom("agentOperations")
      .select(["state", "outcome"])
      .orderBy("createdAt", "asc")
      .execute();
  const settled = [
    { state: "completed", outcome: "completed" },
    { state: "unknown", outcome: "unknown" },
  ];
  expect(await operations()).toEqual(settled);
  return { j, home, session, tab, page, work, read, sent, document, operations, settled };
}

export async function parkedAfterWork(key: string) {
  const j = await journey(key, { profile: true });
  const home = await j.startHome();
  const { session } = await home.service.start({
    ownerId: j.task.userId,
    profileId: j.profile!.id,
  });
  const [tab] = await home.service.savedPages(j.task.userId, session.id);
  if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
  const page = await j.draft();
  const work = await directWork(j, () => home);
  const read = `return await page.js("document.querySelector('input').value")`;
  const first = await work.use(
    `globalThis.page = await openPage(${JSON.stringify(tab.id)}); ${read}`,
  );
  expect(first.isError, text(first)).not.toBe(true);
  await vi.waitFor(() => expect(home.coordinator.gate.held).toBe(0));
  expect(await home.coordinator.tryPark()).toBe("parked");
  const connection = commands(j.fixture, j.task.userId, {
    afterStop: (id, reason) =>
      work.agentWork.closeConnection(AgentConnectionIdSchema.parse(id), reason === "disconnect"),
  });
  return { j, home, session, tab, page, work, read, connection };
}

export function personTabs(
  j: Journey,
  home: Home,
  closed?: (ownerId: TabRecord["ownerId"], tabId: TabRecord["id"]) => void,
) {
  return new TabService({
    store: j.tabs,
    pages: home.service.pageTabs,
    nativeTargets: { onTargetAcquired: () => () => undefined },
    authorizeMembership: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
    ...(closed ? { closed } : {}),
  } as never);
}

/** The person changes the connection's grant (a new revision). */
export async function setGrant(j: Journey, connectionId: string, grant: AgentGrant) {
  const { grantRevision } = await j.database
    .selectFrom("agentConnections")
    .select("grantRevision")
    .where("id", "=", connectionId)
    .executeTakeFirstOrThrow();
  await new AgentConnectionStore(j.store.database).update(j.task.userId, {
    connectionId,
    expectedRevision: grantRevision,
    grant,
  });
}

/** The person narrows the connection to the profile: a selected grant reaches none of their tabs. */
export async function narrowToProfile(j: Journey, connectionId: string) {
  await setGrant(j, connectionId, {
    scope: "selected",
    tasks: false,
    resources: [{ kind: "browser-profile", profileId: j.profile!.id }],
  });
}

/** Waits until the Home has the new document of a tab its page navigated to. */
export async function navigated(home: Home, sessionId: string, tabId: string, previous: unknown) {
  await vi.waitFor(() =>
    expect(
      home.service.pageInventory(sessionId as never)?.records.get(tabId as never)?.documentId,
    ).not.toBe(previous),
  );
}

/**
 * A connection with everything binds the person's tab first (handle 1), listens to its page and
 * its console, and opens a page of its own (handle 2).
 */
export async function heldPersonTab(name: string, afterBind?: () => Promise<void>) {
  const site = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>Mine</title><p>${request.url}</p>`);
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const j = await journey(name, { profile: true });
  const home = await j.startHome();
  const { session } = await home.service.start({
    ownerId: j.task.userId,
    profileId: j.profile!.id,
  });
  const [own] = await home.service.savedPages(j.task.userId, session.id);
  if (!own?.pageBinding) throw new Error("The saved profile has no durable tab.");
  expect(own.openedBy).toBe("person");
  const person = await j.draft();
  const work = await directWork(j, () => home, {
    realAuthority: true,
    grant: { scope: "everything" },
    ...(afterBind ? { afterBind } : {}),
  });
  const close = async () => {
    await j.close();
    site.close();
  };
  return { site, origin, j, home, session, own, person, work, close };
}

export async function installClickTarget(
  person: Awaited<ReturnType<typeof heldPersonTab>>["person"],
  covered: boolean,
) {
  await person.cdp.send("Runtime.evaluate", {
    expression: `window.clicks = 0;
      document.body.innerHTML =
        '<button id="click-target" style="position:fixed;left:40px;top:40px;width:120px;height:50px">Click</button>' +
        (${covered} ? '<div id="cover" style="position:fixed;z-index:10;inset:0"></div>' : '');
      document.querySelector("#click-target").onclick = () => window.clicks++;`,
  });
  return async () =>
    (
      await person.cdp.send<{ result: { value: number } }>("Runtime.evaluate", {
        expression: "window.clicks",
        returnByValue: true,
      })
    ).result.value;
}

/** The script's returned lines. */
export const lines = (result: Awaited<ReturnType<Awaited<ReturnType<typeof directWork>>["use"]>>) =>
  JSON.parse(
    (result.content as { type: string; text: string }[]).find(({ type }) => type === "text")!.text,
  ) as string[];

/** Binds the person's tab (handle 1) and a page of the agent's own (handle 2), both heard. */
export const holdBoth = (ownId: string, origin: string) =>
  `globalThis.theirs = await openPage(${JSON.stringify(ownId)}); await theirs.cdp("Page.enable"); await theirs.cdp("Runtime.enable"); globalThis.mine = await newPage(${JSON.stringify(`${origin}/mine`)}); await mine.cdp("Page.enable"); return [mine.tabId];`;

/** In a later call: what of the old context is left, and what the person's tab reads now. */
export const afterChange = (ownId: string) =>
  `const out = []; try { await openPage(${JSON.stringify(ownId)}); out.push("bound"); } catch (error) { out.push(error.code + ": " + error.message); } out.push(typeof theirs, typeof mine); return out;`;

export const tabNotFound = /^not_found: (?:openPage\(\): )?Tab not found\.$/u;

/** What an agent reads back over MCP for a refusal: the receipt's error, as structured content. */
export const refusalOf = (
  result: Awaited<ReturnType<Awaited<ReturnType<typeof directWork>>["use"]>>,
) =>
  (result.structuredContent as { error?: { message?: string; next?: string } } | undefined)?.error;

/*
 * Where a connected agent's script works now (`workingIn`): set in the Home's memory at each
 * command that passed its recheck and at each page opened or taken up again, told to the person
 * who owns the Home when it changes, and read by Watch. It never reads the Home's holder records.
 */

/** A small site whose pages say their path. */
export async function pagesSite() {
  const site = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>${request.url}</title><p>${request.url}</p>`);
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  return { site, origin: `http://127.0.0.1:${(site.address() as AddressInfo).port}` };
}

/** What the person's client holds after these notices, as it applies them: each agent's place. */
export function heldWorkingIn(notices: readonly { readonly notice: AgentPlaceChange }[]) {
  const held: Record<string, AgentLivePlace> = {};
  for (const { notice } of notices)
    if (notice.place !== null) held[notice.connectionId] = notice.place;
    else delete held[notice.connectionId];
  return held;
}

/** Where the person's Watch on an agent lands, from the Home's own tab rows and the notices. */
export async function watchLands(
  j: Journey,
  home: Home,
  connectionId: string,
  notices: readonly { readonly notice: AgentPlaceChange }[],
) {
  const rows = new Map<string, unknown>();
  for (const tab of (await j.tabs.snapshot(j.task.userId)).rows) {
    if (tab.kind !== "page") continue;
    const state = await home.service.pageTabs.state!(j.task.userId, tab, j.database);
    rows.set(
      tab.id,
      TabSchema.parse({
        tabId: tab.id,
        kind: "page",
        title: tab.title || "Page",
        computer: { computerId: j.task.runnerId, name: "Main computer" },
        groupId: null,
        state: "open",
        usedBy: holdersOf(state.usedBy),
        openedBy: "person",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        url: tab.url ?? "https://example.test/",
        profile: { profileId: j.profile!.id, name: "Work" },
      }),
    );
  }
  const source = { tabs: { rows, get: (id: string) => rows.get(id) } };
  return (
    agentWatchTab(
      source as never,
      connectionId as AgentConnectionId,
      heldWorkingIn(notices)[connectionId] ?? null,
    )?.tabId ?? null
  );
}

export const parkedEffects = ["start", "pause"];

export const tabClosedSentence =
  "The person closed this tab while the command ran; whether it took effect is unknown. Open the page again if you still need it.";

/** An agent's open work, as the Home records it: its connection and the generation it runs in. */
export const workOf = (j: Journey, connectionId?: string) =>
  vi.waitFor(
    () => {
      let query = j.database
        .selectFrom("agentWork")
        .select(["connectionId", "generation"])
        .where("userId", "=", j.task.userId)
        .where("activeAt", "is not", null);
      if (connectionId)
        query = query.where("connectionId", "=", AgentConnectionIdSchema.parse(connectionId));
      return query.orderBy("activeAt", "desc").executeTakeFirstOrThrow();
    },
    { timeout: 10_000 },
  );

/**
 * A tab's holders as the tab service shows them: each task or agent once, at the latest time its
 * work took the tab up, in owner order. The port names an agent once for each way it holds the
 * tab (its script's bind and its last action there).
 */
export function holdersOf(usedBy: readonly TabHolder[]): TabHolder[] {
  const latest = new Map<string, TabHolder>();
  for (const holder of usedBy) {
    const key = workOwnerKey(tabWorkOwner(holder));
    const known = latest.get(key);
    if (!known || (holder.since !== undefined && (known.since ?? "") < holder.since))
      latest.set(key, holder);
  }
  return [...latest.keys()].sort().map((key) => latest.get(key)!);
}

/** The holder entry an agent's work leaves in a tab's `usedBy`. */
export const heldBy = (connectionId: string) => (holder: object) =>
  "connectionId" in holder && holder.connectionId === connectionId;

export const tabOf = (reply: unknown) => {
  const content = JSON.stringify((reply as { readonly content?: unknown }).content);
  const id = /(?:tab|surface)_[A-Za-z0-9-]+/u.exec(content)?.[0];
  if (!id) throw new Error(`The script returned no tab: ${content}`);
  return id;
};
