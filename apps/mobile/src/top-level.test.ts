import { describe, expect, it, vi } from "vitest";

/*
 * Which root (anything the sidebar opens) is in front, and what choosing a root
 * from the sidebar, the dock, a link or Home's Send does to the stack. What can go wrong:
 * - a task, Done or Search over Home is taken for a drill-in, so its swipe goes
 *   back to an empty new task instead of opening the sidebar it was chosen from;
 * - a worker's task, a tab or a step over Home such as phone setup is taken for
 *   a root, so it loses its Back or gets the sidebar's swipe;
 * - a drill-in, or a streamed page that owns its edges, gets the sidebar's swipe;
 * - a task opened from a card on Tabs is taken for a root, losing its Back to the grid;
 * - switching between Home's new task and Tabs rebuilds either, or a root chosen from Tabs
 *   lands over Tabs rather than the new task every root stands over;
 * - choosing a row piles screens up, rebuilds Home and loses its draft, or
 *   leaves drill-ins behind the new screen;
 * - choosing the task already open remounts it, or a question in it, even
 *   one shown before, is not brought forward;
 * - a tab's way out returns to its grid or an app list rather than the conversation, takes more
 *   than one step, or skips over the settings page or sign-in that opened the tab.
 */

vi.mock("@react-navigation/native", () => ({
  CommonActions: {
    reset: (payload: object) => ({ payload, type: "RESET" }),
  },
  StackActions: {
    pop: (count: number) => ({ payload: { count }, type: "POP" }),
    popToTop: () => ({ type: "POP_TO_TOP" }),
  },
}));

const {
  browserExit,
  enterTopLevel,
  homePlace,
  isTopLevel,
  leaveBrowser,
  openTopLevel,
  placeTarget,
  topLevelIndex,
} = await import("./top-level.js");

type Route = {
  readonly key: string;
  readonly name: string;
  readonly params?: object;
  readonly state?: {
    readonly index?: number;
    readonly routes: readonly { readonly key?: string; readonly name: string }[];
    readonly stale?: boolean;
  };
};

function stack(...routes: readonly Route[]) {
  return { index: routes.length - 1, routes };
}

const home = { key: "home", name: "Home", params: { deploymentId: "d" } };
const taskA = { key: "a", name: "Thread", params: { deploymentId: "d", threadId: "a" } };
const taskB = { name: "Thread", params: { deploymentId: "d", threadId: "b" } };
const subagent = { key: "sub", name: "Subagent" };
const asked = { name: "Thread", params: { ...taskA.params, requestId: "r" } };
/** Home's places as its own navigator keeps them, with the place at `index` in front. */
const places = (index: 0 | 1) => ({
  index,
  routes: [
    { key: "new-task", name: "NewTask" },
    { key: "tabs", name: "Tabs" },
  ],
});
const onTabs = { ...home, state: places(1) };
/** `from` with the place at `index` in front, as a reset hands it to Home's navigator. */
const showing = (from: Route, index: 0 | 1) => ({
  ...from,
  state: {
    index,
    routes: from.state?.routes ?? [{ name: "NewTask" }, { name: "Tabs" }],
    stale: true,
  },
});

describe("the root in charge", () => {
  it("is Home, or the root over it: a place the sidebar opens", () => {
    expect(topLevelIndex(stack(home))).toBe(0);
    expect(topLevelIndex(stack(onTabs))).toBe(0);
    // Tabs is Home's own place, and a root: a tab, or an agent's task opened from its card, is
    // drilled into from it.
    expect(topLevelIndex(stack(onTabs, { key: "page", name: "WorkspaceBrowser" }))).toBe(0);
    expect(topLevelIndex(stack(onTabs, taskA))).toBe(0);
    expect(topLevelIndex(stack({ ...home, state: places(0) }, taskA))).toBe(1);
    expect(topLevelIndex(stack(home, taskA))).toBe(1);
    expect(topLevelIndex(stack(home, taskA, subagent))).toBe(1);
    for (const name of ["AgentView", "Deployment", "DoneTasks", "Schedules"])
      expect(topLevelIndex(stack(home, { key: name, name }))).toBe(1);
    // A tab alone over Home is drilled into, as are Settings, Search and a task opened from Done.
    for (const name of ["WorkspaceBrowser", "Settings", "TaskSearch"])
      expect(topLevelIndex(stack(home, { key: name, name }))).toBe(0);
    // A task found by Search is drilled into from it, and Back returns to the results.
    const search = { key: "search", name: "TaskSearch" };
    expect(topLevelIndex(stack(home, search, taskA))).toBe(0);
    expect(topLevelIndex(stack(home, taskA, search))).toBe(1);
    const done = { key: "done", name: "DoneTasks" };
    expect(topLevelIndex(stack(home, done, taskA))).toBe(1);
    expect(topLevelIndex(stack(home, { key: "setup", name: "SetUpPhone" }))).toBe(0);
    expect(topLevelIndex(stack(home, { key: "sheet", name: "RunningNow" }))).toBe(0);
    expect(topLevelIndex(stack(taskA))).toBeNull();
  });

  it("gives the swipe to the sidebar only while the screen in front is the root", () => {
    const sidebarSwipes = (front: Route, state: ReturnType<typeof stack>) =>
      isTopLevel(state, front.key);
    expect(sidebarSwipes(home, stack(home))).toBe(true);
    expect(sidebarSwipes(onTabs, stack(onTabs))).toBe(true);
    // A task is a root beside Home, not deeper: its swipe opens the sidebar, not Back to Home.
    expect(sidebarSwipes(taskA, stack(home, taskA))).toBe(true);
    // A drill-in keeps its own swipe back: a subagent, a worker's task over its task, a task
    // opened from Done.
    expect(sidebarSwipes(subagent, stack(home, taskA, subagent))).toBe(false);
    const worker = { key: "worker", name: "Thread", params: { deploymentId: "d", threadId: "w" } };
    expect(sidebarSwipes(worker, stack(home, taskA, worker))).toBe(false);
    const done = { key: "done", name: "DoneTasks" };
    expect(sidebarSwipes(worker, stack(home, done, worker))).toBe(false);
    // Done chosen from the sidebar is a root too: its swipe opens the sidebar again.
    expect(sidebarSwipes(done, stack(home, done))).toBe(true);
    const page = { key: "page", name: "WorkspaceBrowser", params: { tabId: "t" } };
    expect(sidebarSwipes(page, stack(onTabs, page))).toBe(false);
    const fromCard = { ...taskA, key: "from-card" };
    expect(sidebarSwipes(fromCard, stack(onTabs, fromCard))).toBe(false);
  });

  it("leads only a root with the Menu: never a drill-in, a flow or the list of Homes", () => {
    const deployments = { key: "deployments", name: "Deployments" };
    const modal = { key: "modal", name: "AgentAuthorization" };
    expect(isTopLevel(stack(deployments), "deployments")).toBe(false);
    expect(isTopLevel(stack(deployments, modal), "modal")).toBe(false);
    expect(isTopLevel(stack(home), "home")).toBe(true);
    expect(isTopLevel(stack(onTabs), "home")).toBe(true);
    expect(isTopLevel(stack(onTabs, taskA), "a")).toBe(false);
    expect(isTopLevel(stack(home, taskA), "a")).toBe(true);
    expect(isTopLevel(stack(home, taskA), "home")).toBe(false);
    expect(isTopLevel(stack(home, taskA, { key: "sheet", name: "RunningNow" }), "a")).toBe(true);
    expect(isTopLevel(stack(onTabs, modal), "home")).toBe(true);
    expect(isTopLevel(stack(home, modal), "modal")).toBe(false);
    expect(isTopLevel(stack(home, modal, subagent), "sub")).toBe(false);
  });
});

describe("entering a root over the mounted Home", () => {
  it("lands a task over Tasks, replacing whatever was over it, from Tabs too", () => {
    expect(openTopLevel(stack(home, taskA, subagent), taskB)).toEqual({
      payload: { index: 1, routes: [home, taskB] },
      type: "RESET",
    });
    const action = openTopLevel(stack(home), taskB) as { payload: { routes: object[] } };
    expect(action.payload.routes[0]).toBe(home);
    // From Tabs, the task replaces Tabs as a root does, over Home's new task.
    expect(openTopLevel(stack(onTabs), taskB)).toEqual({
      payload: { index: 1, routes: [showing(onTabs, 0), taskB] },
      type: "RESET",
    });
    expect(openTopLevel(stack(onTabs, { key: "page", name: "WorkspaceBrowser" }), taskB)).toEqual({
      payload: { index: 1, routes: [showing(onTabs, 0), taskB] },
      type: "RESET",
    });
  });

  it("switches between Home's places in the same Home, keeping both", () => {
    const tabs = { name: "Tabs", params: { deploymentId: "d" } };
    const newTask = { name: "Home", params: { deploymentId: "d" } };
    // Before Home's navigator has state, it is handed its places by name.
    expect(openTopLevel(stack(home), tabs)).toEqual({
      payload: { index: 0, routes: [showing(home, 1)] },
      type: "RESET",
    });
    // Once it has, its routes go back with their keys, so neither place is built again.
    expect(openTopLevel(stack(onTabs), newTask)).toEqual({
      payload: { index: 0, routes: [showing(onTabs, 0)] },
      type: "RESET",
    });
    expect(openTopLevel(stack(onTabs), tabs)).toBeNull();
    expect(openTopLevel(stack({ ...home, state: places(0) }), newTask)).toBeNull();
    // A tab over Tabs gives way to the grid it was opened from.
    const page = {
      key: "page",
      name: "WorkspaceBrowser",
      params: { deploymentId: "d", tabId: "t" },
    };
    expect(openTopLevel(stack(onTabs, page), tabs)).toEqual({ type: "POP_TO_TOP" });
    // Tabs from a task replaces it, and the new task gives way beneath.
    expect(openTopLevel(stack(home, taskA, subagent), tabs)).toEqual({
      payload: { index: 0, routes: [showing(home, 1)] },
      type: "RESET",
    });
    // The new task from a tab over Tabs closes the tab and brings the composer forward.
    expect(openTopLevel(stack(onTabs, page), newTask)).toEqual({
      payload: { index: 0, routes: [showing(onTabs, 0)] },
      type: "RESET",
    });
  });

  it("lands a tab opened from outside the grid over Tabs, so Back finds the other tabs", () => {
    const page = { name: "WorkspaceBrowser", params: { deploymentId: "d", tabId: "t" } };
    expect(openTopLevel(stack(home, taskA), page)).toEqual({
      payload: { index: 1, routes: [showing(home, 1), page] },
      type: "RESET",
    });
    expect(openTopLevel(stack(onTabs, { key: "page", ...page }), page)).toBeNull();
    // Over Tabs already, it replaces whatever was drilled into from the grid.
    const other = {
      key: "other",
      name: "WorkspaceBrowser",
      params: { deploymentId: "d", tabId: "u" },
    };
    expect(openTopLevel(stack(onTabs, other), page)).toEqual({
      payload: { index: 1, routes: [onTabs, page] },
      type: "RESET",
    });
  });

  it("reads the place Home shows from its navigator's state, the new task until it has one", () => {
    expect(homePlace(home)).toBe("NewTask");
    expect(homePlace(onTabs)).toBe("Tabs");
    expect(homePlace({ ...home, state: places(0) })).toBe("NewTask");
    // A reset still settling hands Home a partial state.
    expect(homePlace(showing(home, 1))).toBe("Tabs");
    expect(homePlace({ ...home, state: { routes: [{ name: "Tabs" }] } })).toBe("Tabs");
    expect(placeTarget("Tabs", "d")).toEqual({ name: "Tabs", params: { deploymentId: "d" } });
    expect(placeTarget("NewTask", "d")).toEqual({ name: "Home", params: { deploymentId: "d" } });
  });

  it("returns to the task already open without remounting it", () => {
    expect(openTopLevel(stack(home, taskA), taskA)).toBeNull();
    expect(openTopLevel(stack(home, taskA, subagent), taskA)).toEqual({
      payload: { count: 1 },
      type: "POP",
    });
  });

  it("lands on a question in the task already open with a fresh screen, as its landing is spent once shown", () => {
    // Even the same question again: its first screen spent it, so it would not move.
    for (const open of [stack(home, taskA), stack(home, taskA, subagent)]) {
      expect(openTopLevel(open, asked)).toEqual({
        payload: { index: 1, routes: [home, asked] },
        type: "RESET",
      });
    }
  });

  it("goes to Home by closing everything over it", () => {
    expect(openTopLevel(stack(home, taskA, subagent), { name: "Home", params: {} })).toEqual({
      type: "POP_TO_TOP",
    });
    expect(openTopLevel(stack(home), { name: "Home", params: {} })).toBeNull();
  });

  it("does nothing outside a Deployment's stack", () => {
    expect(openTopLevel(stack(taskA), taskB)).toBeNull();
  });

  it("enters from a sheet the sidebar opened by replacing the root under it, sheet and all", () => {
    const agents = { key: "agents", name: "Agents" };
    const agent = { name: "AgentView", params: { connectionId: "c", deploymentId: "d" } };
    expect(openTopLevel(stack(home, taskA, agents), agent)).toEqual({
      payload: { index: 1, routes: [home, agent] },
      type: "RESET",
    });
    // Chosen again with its own sheet over it, only the sheet goes.
    const shown = { key: "agent", ...agent };
    expect(openTopLevel(stack(home, shown, agents), agent)).toEqual({
      payload: { count: 1 },
      type: "POP",
    });
  });

  it("dispatches the entry from a screen's own navigation, and says when there was none", () => {
    const dispatch = vi.fn();
    expect(enterTopLevel({ dispatch, getState: () => stack(home) }, taskB)).toBe(true);
    expect(dispatch).toHaveBeenCalledWith({
      payload: { index: 1, routes: [home, taskB] },
      type: "RESET",
    });
    dispatch.mockClear();
    expect(enterTopLevel({ dispatch, getState: () => stack(home, taskA) }, taskA)).toBe(false);
    expect(enterTopLevel({ dispatch, getState: () => undefined }, taskA)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("a tab's way out", () => {
  const tab = { key: "tab", name: "WorkspaceBrowser", params: { deploymentId: "d", tabId: "t" } };
  const grid = { key: "grid", name: "ThreadTabs", params: { originThreadId: "a" } };
  const apps = { key: "apps", name: "Apps" };
  const pop = (count: number) => ({ payload: { count }, type: "POP" });

  it.each([
    ["a task", stack(home, taskA, tab), 1],
    ["a task's own grid", stack(home, taskA, grid, tab), 2],
    ["a subagent", stack(home, taskA, subagent, tab), 1],
    ["a connected agent", stack(home, { key: "agent", name: "AgentView" }, tab), 1],
    ["a task opened from Tabs", stack(onTabs, taskA, tab), 1],
    ["All apps, from a page a task opened", stack(home, taskA, { ...tab, key: "x" }, apps, tab), 3],
  ])("returns to the conversation it was opened from: %s", (_, state, count) => {
    expect(browserExit(state, "tab")).toBe("conversation");
    expect(leaveBrowser(state, "tab", "d")).toEqual(pop(count));
  });

  it("goes to a new task from Home, its Tabs, and All apps over either", () => {
    for (const state of [stack(home, tab), stack(onTabs, tab), stack(onTabs, apps, tab)])
      expect(browserExit(state, "tab")).toBe("new-task");
    expect(leaveBrowser(stack(home, tab), "tab", "d")).toEqual({ type: "POP_TO_TOP" });
    expect(leaveBrowser(stack(onTabs, tab), "tab", "d")).toEqual({
      type: "RESET",
      payload: { index: 0, routes: [showing(onTabs, 0)] },
    });
  });

  it.each(["SettingsAI", "SettingsDeviceDetail", "SetupAi", "Schedule"])(
    "is Done back to %s, which goes on from there",
    (name) => {
      const state = stack(home, { key: "caller", name }, tab);
      expect(browserExit(state, "tab")).toBe("done");
      expect(leaveBrowser(state, "tab", "d")).toEqual(pop(1));
    },
  );

  it("is read for the tab's own screen while a sheet stands over it", () => {
    const sheet = { key: "sheet", name: "BrowserTabs" };
    expect(browserExit(stack(home, taskA, tab, sheet), "tab")).toBe("conversation");
  });
});
