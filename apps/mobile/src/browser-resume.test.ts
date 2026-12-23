import type { HostClient } from "@opensteer/client/host";
import {
  MemoryPrivateFilesystem,
  tabFixture,
  tabStoreFixture,
} from "@opensteer/client/test-support";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import { createId, TabIdSchema, type Tab } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { testDeploymentConnection } from "../test-support/deployment-fixtures.js";
import { browserLoginId, BrowserResume } from "./browser-resume.js";
import { rememberOpener } from "./browser/popup-openers.js";
import { selectedTabParams } from "./browser/surface-route.js";
import { describeDeploymentRow } from "./client/deployment-rows.js";
import type { MobileSelection } from "./client/mobile-client.js";
import { showing, type StackRoute } from "./navigation-places.js";
import { deploymentRoot, deploymentsRoot, threadRoot } from "./navigation-state.js";
import { PendingDestination } from "./pending-destination.js";

const path = "/private/resume.json";
const login = "this-login";
const connection = testDeploymentConnection({});
const { deploymentId } = connection.authority.document;
const userId = createId("user");
const profileId = createId("browserProfile");
const tab = tabFixture({
  tabId: TabIdSchema.parse("tab-a"),
  profile: { profileId, name: "Personal" },
});
const task = { key: "home", name: "Home", params: { deploymentId } };
const grid = showing(task, "Tabs");
const page = {
  key: "page",
  name: "WorkspaceBrowser",
  params: {
    deploymentId,
    tabId: tab.tabId,
    arrival: "card",
    goTo: { typed: true, url: "https://example.org/" },
  },
};
const gridRoot = {
  index: 0,
  routes: [{ name: "Home", params: { deploymentId }, state: grid.state }],
};
const stack = (...routes: StackRoute[]) => ({ index: routes.length - 1, routes });
function fixture(listed: Tab = tab) {
  const files = new MemoryPrivateFilesystem();
  const tabs = tabStoreFixture([listed]);
  const listeners = new Set<() => void>();
  const host = { user: { id: userId }, deploymentId, session: "authenticated", tabs };
  const selection: MobileSelection = {
    status: "ready",
    connection,
    deploymentId,
    row: null,
    hostClient: {
      getSnapshot: () => host,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as HostClient,
  };
  const coldStart = async () => {
    const fresh = new BrowserResume(files, path);
    await fresh.load();
    return fresh;
  };
  return { files, selection, coldStart, host, listeners, resume: new BrowserResume(files, path) };
}

describe("browser launch preference", () => {
  it("starts at New task, returns to the grid, then forgets it on a deliberate switch back", async () => {
    const { resume, selection, coldStart } = fixture();
    expect((await coldStart()).initialState(selection, login)).toEqual(
      deploymentRoot(deploymentId),
    );
    await resume.record(stack(grid), selection, login);
    const relaunched = await coldStart();
    expect(relaunched.initialState({ ...selection, hostClient: null }, login)).toEqual(gridRoot);
    await relaunched.record(stack(task), selection, login);
    expect((await coldStart()).initialState(selection, login)).toEqual(
      deploymentRoot(deploymentId),
    );
  });

  it("restores one page over Tabs, excludes transient params and keeps it through slow startup", async () => {
    const { files, resume, selection, coldStart } = fixture();
    await resume.record(stack(grid, page), selection, login);
    const fresh = await coldStart();
    const offline = { ...selection, hostClient: null };
    const initial = fresh.initialState(offline, login);
    const params = { deploymentId, tabId: tab.tabId, resume: { userId, profileId } };
    expect(initial).toEqual({
      index: 1,
      routes: [...gridRoot.routes, { name: "WorkspaceBrowser", params }],
    });
    const raw = new TextDecoder().decode((await files.readFile(path, 4096))!);
    expect(raw).not.toContain(tab.url);
    expect(Object.keys(JSON.parse(raw).page).sort()).toEqual(["profileId", "tabId", "userId"]);
    await fresh.record(stack(grid, { ...page, params }), offline, login);
    expect((await coldStart()).initialState(offline, login)).toEqual(initial);
    await fresh.record(stack(grid), selection, login);
    expect((await coldStart()).initialState(selection, login)).toEqual(gridRoot);
  });

  it("records a page when its row arrives without another navigation event", async () => {
    const { resume, selection, host, listeners, coldStart } = fixture();
    host.tabs.replaceRows([], true);
    host.tabs.markInventoryStale();
    await resume.record(stack(grid, page), selection, login);
    expect((await coldStart()).initialState(selection, login)).toEqual(gridRoot);
    host.tabs.upsertLocalTab(tab);
    expect(listeners.size).toBe(0);
    await vi.waitFor(async () =>
      expect((await coldStart()).initialState(selection, login).index).toBe(1),
    );
  });

  it("keeps a known page through reauthentication and never applies a delayed row to another choice", async () => {
    const { resume, selection, host, listeners, coldStart } = fixture();
    await resume.record(stack(grid, page), selection, login);
    host.session = "connecting";
    await resume.record(stack(grid, page), selection, login);
    expect((await coldStart()).initialState(selection, login).index).toBe(1);
    const next = tabFixture({ ...tab, tabId: TabIdSchema.parse("next") });
    await resume.record(
      stack(grid, { ...page, params: { deploymentId, tabId: next.tabId } }),
      selection,
      login,
    );
    expect((await coldStart()).initialState(selection, login)).toEqual(gridRoot);
    host.tabs.upsertLocalTab(next);
    host.session = "authenticated";
    for (const notify of listeners) notify();
    expect(listeners.size).toBe(0);
    await vi.waitFor(async () =>
      expect((await coldStart()).initialState(selection, login).routes[1]?.params).toMatchObject({
        tabId: next.tabId,
      }),
    );
    host.tabs.replaceRows([], true);
    host.tabs.markInventoryStale();
    await resume.record(stack(grid, page), selection, login);
    const queued = [...listeners];
    expect(queued).toHaveLength(1);
    await resume.record(stack(task), selection, login);
    host.tabs.upsertLocalTab(tab);
    for (const notify of queued) notify();
    expect(listeners.size).toBe(0);
    expect(resume.initialState(selection, login)).toEqual(deploymentRoot(deploymentId));
  });

  it("returns to the newest tab opened from a page without rebuilding the chain", async () => {
    const { resume, selection, coldStart } = fixture();
    const opener = { ...page, key: "opener", params: { deploymentId, tabId: "old" } };
    await resume.record(stack(grid, opener, page), selection, login);
    expect((await coldStart()).initialState(selection, login).routes).toMatchObject([
      ...gridRoot.routes,
      { name: "WorkspaceBrowser", params: { tabId: tab.tabId } },
    ]);
  });

  it("ignores other logins, deployments and mismatched navigation commits", async () => {
    const { resume, selection, coldStart } = fixture();
    await resume.record(stack(grid, page), selection, login);
    const other = testDeploymentConnection({ deploymentId: createId("deployment") });
    const different = {
      ...selection,
      deploymentId: other.authority.document.deploymentId,
      connection: other,
    };
    await resume.record(stack(task), different, login);
    const fresh = await coldStart();
    expect(fresh.initialState(selection, "another-login")).toEqual(deploymentRoot(deploymentId));
    expect(fresh.initialState(different, login)).toEqual(deploymentRoot(different.deploymentId));
    expect(fresh.initialState({ ...selection, deploymentId: null }, login)).toEqual(
      deploymentsRoot(),
    );
    expect(fresh.initialState(selection, login).index).toBe(1);
    await fresh.clear();
    expect((await coldStart()).initialState(selection, login)).toEqual(
      deploymentRoot(deploymentId),
    );
  });

  it("forgets a signed-out selection and rejects a replacement computer with the same deployment ID", async () => {
    const { resume, selection, coldStart } = fixture();
    await resume.record(stack(grid, page), selection, login);
    const fresh = await coldStart();
    const replaced = {
      ...connection,
      authority: {
        ...connection.authority,
        document: { ...connection.authority.document, hostInstanceId: createId("hostInstance") },
      },
    };
    expect(fresh.initialState({ ...selection, connection: replaced }, login)).toEqual(
      deploymentRoot(deploymentId),
    );
    const signedOut = {
      ...selection,
      hostClient: null,
      row: describeDeploymentRow(connection, {
        attachment: null,
        credentialed: false,
        signedOut: true,
        verification: null,
      }),
    };
    expect(fresh.initialState(signedOut, login)).toEqual(deploymentRoot(deploymentId));
    await fresh.record(stack(grid), signedOut, login);
    expect((await coldStart()).initialState(selection, login)).toEqual(
      deploymentRoot(deploymentId),
    );
  });

  it("uses the login that owns the connection and skips missing account IDs or a sign-in gate", async () => {
    const { resume, selection, coldStart } = fixture();
    const managed = {
      ...selection,
      connection: testDeploymentConnection({
        source: {
          kind: "account",
          issuer: "https://account.example.com",
          subject: ControlPlaneAccountIdSchema.parse("acct_0192f4a1-7777-4000-8000-000000000007"),
        },
      }),
    };
    const home = { ...selection, connection: testDeploymentConnection({ home: true }) };
    const oauth = { accountViewLoginId: () => login, hostViewLoginId: () => "host-login" };
    expect(browserLoginId(managed, oauth)).toBe(login);
    expect(browserLoginId(home, oauth)).toBe("host-login");
    await resume.record(stack(grid), managed, login);
    const fresh = await coldStart();
    expect(fresh.initialState(managed, login)).toEqual(gridRoot);
    expect(fresh.initialState(managed, null)).toEqual(deploymentRoot(deploymentId));
    const row = describeDeploymentRow(managed.connection, {
      attachment: null,
      credentialed: false,
      verification: null,
    });
    expect(row.signIn).toBeTruthy();
    expect(fresh.initialState({ ...managed, row }, login)).toEqual(deploymentRoot(deploymentId));
    await fresh.record(stack(grid), managed, null);
    expect((await coldStart()).initialState(managed, login)).toEqual(deploymentRoot(deploymentId));
  });

  it.each([
    ["Guest", tabFixture({ tabId: tab.tabId })],
    ["phone", tabFixture({ tabId: tab.tabId, kind: "phone" })],
    ["window", tabFixture({ tabId: tab.tabId, kind: "window" })],
    ["app", tabFixture({ tabId: tab.tabId, kind: "plugin" })],
    ["missing", tabFixture({ tabId: TabIdSchema.parse("another") })],
    ["unavailable", { ...tab, state: "unavailable" as const }],
  ] as const)("returns to the grid for a %s tab", async (_, listed) => {
    const { resume, selection, coldStart } = fixture(listed);
    await resume.record(stack(grid, page), selection, login);
    expect((await coldStart()).initialState(selection, login)).toEqual(gridRoot);
    const thread = { key: "task", name: "Thread" };
    const selected = { ...page, params: { deploymentId, ...selectedTabParams(tab.tabId) } };
    await resume.record(stack(task, thread, selected), selection, login);
    expect((await coldStart()).initialState(selection, login)).toEqual(gridRoot);
  });

  it("comes back to a tab the person opened from a link, as to any other", async () => {
    const { resume, selection, host } = fixture();
    const linked = tabFixture({ ...tab, tabId: TabIdSchema.parse("linked") });
    host.tabs.upsertLocalTab(linked);
    rememberOpener(selection.hostClient!, linked.tabId, tab.tabId, { popup: false });
    const shown = { ...page, params: { ...page.params, tabId: linked.tabId } };
    await resume.record(stack(grid, shown), selection, login);
    expect(resume.initialState(selection, login).routes.at(-1)).toMatchObject({
      params: { tabId: linked.tabId },
    });
  });

  it("never replays new-tab, popup or sheet actions, and keeps task navigation separate", async () => {
    const { resume, selection, host } = fixture();
    const popup = tabFixture({ ...tab, tabId: TabIdSchema.parse("popup") });
    host.tabs.upsertLocalTab(popup);
    rememberOpener(selection.hostClient!, popup.tabId, tab.tabId);
    const thread = { key: "task", name: "Thread", params: { deploymentId, threadId: "t" } };
    for (const state of [
      stack(grid, { key: "search", name: "BrowserSearch" }),
      stack(grid, { ...page, params: { ...page.params, tabId: popup.tabId } }),
      stack(task, thread, { key: "tabs", name: "ThreadTabs" }),
      stack(grid, page, thread),
      stack(task, thread, page, { key: "sheet", name: "BrowserTabs" }),
    ]) {
      await resume.record(state, selection, login);
      expect(resume.initialState(selection, login)).toEqual(gridRoot);
    }
    await resume.record(
      stack(task, thread, { key: "tabs", name: "ThreadTabs" }, page),
      selection,
      login,
    );
    expect(resume.initialState(selection, login).routes).toMatchObject([
      ...gridRoot.routes,
      { name: "WorkspaceBrowser", params: { tabId: tab.tabId } },
    ]);
    await resume.record(stack(task, thread, page), selection, login);
    expect(resume.initialState(selection, login)).toEqual(deploymentRoot(deploymentId));
  });

  it("remembers a page chosen in a conversation's tab sheet until Back returns to the task", async () => {
    const { resume, selection, coldStart } = fixture();
    const thread = { key: "task", name: "Thread", params: { deploymentId, threadId: "t" } };
    const direct = {
      ...page,
      params: { ...thread.params, tabId: "direct" },
    };
    const sheet = { key: "sheet", name: "BrowserTabs" };
    const launch = async () => (await coldStart()).initialState(selection, login);
    await resume.record(stack(task, thread, direct, sheet), selection, login);
    expect(await launch()).toEqual(gridRoot);
    // Dismissing the sheet without a new choice leaves the direct task link alone.
    await resume.record(stack(task, thread, direct), selection, login);
    expect(await launch()).toEqual(deploymentRoot(deploymentId));

    await resume.record(stack(task, thread, direct, sheet), selection, login);
    const selected = {
      ...direct,
      params: { ...direct.params, ...selectedTabParams(tab.tabId) },
    };
    await resume.record(stack(task, thread, selected), selection, login);
    expect(await launch()).toEqual({
      index: 1,
      routes: [
        ...gridRoot.routes,
        {
          name: "WorkspaceBrowser",
          params: { deploymentId, tabId: tab.tabId, resume: { userId, profileId } },
        },
      ],
    });
    await resume.record(stack(task, thread), selection, login);
    expect(await launch()).toEqual(deploymentRoot(deploymentId));
  });

  it("keeps the tab sheet's browser context through its search and subsequent pages", async () => {
    const { resume, selection, coldStart } = fixture();
    const thread = { key: "task", name: "Thread" };
    const direct = { ...page, key: "opener", params: { deploymentId, tabId: "direct" } };
    await resume.record(
      stack(
        task,
        thread,
        direct,
        { key: "sheet", name: "BrowserTabs" },
        { key: "search", name: "BrowserSearch" },
      ),
      selection,
      login,
    );
    expect((await coldStart()).initialState(selection, login)).toEqual(gridRoot);
    const selected = {
      ...direct,
      params: { ...direct.params, ...selectedTabParams(TabIdSchema.parse("chosen")) },
    };
    await resume.record(stack(task, thread, selected, page), selection, login);
    expect((await coldStart()).initialState(selection, login).routes).toMatchObject([
      ...gridRoot.routes,
      { name: "WorkspaceBrowser", params: { tabId: tab.tabId } },
    ]);
  });

  it("lets an explicit launch link win over a saved page", async () => {
    const { resume, selection, coldStart } = fixture();
    await resume.record(stack(grid, page), selection, login);
    const fresh = await coldStart();
    const linked = threadRoot({ deploymentId, threadId: "t" });
    const destinations = new PendingDestination({
      receive: () => false,
      resolve: async () => linked,
      present: vi.fn(),
      settled: vi.fn(),
      failed: vi.fn(),
    });
    const link = destinations.submit("opensteer:/task");
    destinations.hydrated();
    expect(
      await destinations.initialState(() =>
        fresh.initialState(selection, login, destinations.received),
      ),
    ).toEqual(linked);
    destinations.ready();
    await link;
  });

  it.each(["callback", "pending"])(
    "does not launch a viewer behind a %s destination",
    async (kind) => {
      const { resume, selection } = fixture();
      await resume.record(stack(grid, page), selection, login);
      const pending = Promise.withResolvers<null>();
      const destinations = new PendingDestination({
        receive: () => (kind === "callback" ? "callback" : false),
        resolve: async (_url, _current, release) => {
          release();
          return pending.promise;
        },
        present: vi.fn(),
        settled: vi.fn(),
        failed: vi.fn(),
      });
      const link = destinations.submit("opensteer:/open");
      destinations.hydrated();
      const initial = await destinations.initialState(() =>
        resume.initialState(selection, login, destinations.received),
      );
      expect(initial).toEqual(deploymentRoot(deploymentId));
      destinations.ready();
      pending.resolve(null);
      await link;
    },
  );

  it("coalesces duplicate observations, survives failed storage and keeps the final choice", async () => {
    const { resume, selection, files, coldStart } = fixture();
    files.put(path, "{invalid");
    expect((await coldStart()).initialState(selection, login)).toEqual(
      deploymentRoot(deploymentId),
    );
    const write = vi.spyOn(files, "writeFileAtomic").mockRejectedValueOnce(new Error("no space"));
    await resume.record(stack(grid), selection, login);
    await resume.record(stack(grid), selection, login);
    await resume.record(stack(grid), selection, login);
    expect(write).toHaveBeenCalledTimes(2);
    await Promise.all([
      resume.record(stack(grid, page), selection, login),
      resume.record(stack(task), selection, login),
      resume.record(stack(grid), selection, login),
    ]);
    expect((await coldStart()).initialState(selection, login)).toEqual(gridRoot);
  });

  it("does not restore a preference cleared while startup is reading it", async () => {
    const { resume, selection, files, coldStart } = fixture();
    await resume.record(stack(grid, page), selection, login);
    const bytes = await files.readFile(path, 4096);
    const read = Promise.withResolvers<Uint8Array | null>();
    const started = vi.spyOn(files, "readFile").mockReturnValueOnce(read.promise);
    const fresh = new BrowserResume(files, path);
    const loading = fresh.load();
    await Promise.resolve();
    expect(started).toHaveBeenCalledTimes(1);
    const cleared = fresh.clear();
    read.resolve(bytes);
    await Promise.all([loading, cleared]);
    expect(fresh.initialState(selection, login)).toEqual(deploymentRoot(deploymentId));
    expect((await coldStart()).initialState(selection, login)).toEqual(
      deploymentRoot(deploymentId),
    );
  });

  it("does not let a failed write cancel a later return to the same grid", async () => {
    const { resume, selection, files, coldStart } = fixture();
    const first = Promise.withResolvers<void>();
    const write = vi.spyOn(files, "writeFileAtomic").mockReturnValueOnce(first.promise);
    const initial = resume.record(stack(grid), selection, login);
    await Promise.resolve();
    expect(write).toHaveBeenCalledTimes(1);
    const away = resume.record(stack(task), selection, login);
    const back = resume.record(stack(grid), selection, login);
    first.reject(new Error("write failed"));
    await Promise.all([initial, away, back]);
    expect((await coldStart()).initialState(selection, login)).toEqual(gridRoot);
  });
});
