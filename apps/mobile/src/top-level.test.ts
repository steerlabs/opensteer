import { describe, expect, it, vi } from "vitest";

/*
 * Which root (anything the sidebar opens) is in front, and what choosing a root
 * from the sidebar, the dock, a link or Home's Send does to the stack. What can go wrong:
 * - a task, Done or Search over Home is taken for a drill-in, so its swipe goes
 *   back to an empty new task instead of opening the sidebar it was chosen from;
 * - a worker's task, a tab or a step over Home such as phone setup is taken for
 *   a root, so it loses its Back or gets the sidebar's swipe;
 * - a drill-in, or a streamed page that owns its edges, gets the sidebar's swipe;
 * - choosing a row piles screens up, rebuilds Home and loses its draft, or
 *   leaves drill-ins behind the new screen;
 * - choosing the task already open remounts it, or a question in it, even
 *   one shown before, is not brought forward.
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

const { enterTopLevel, isTopLevel, openTopLevel, topLevelIndex } = await import("./top-level.js");

type Route = { readonly key: string; readonly name: string; readonly params?: object };

function stack(...routes: readonly Route[]) {
  return { index: routes.length - 1, routes };
}

const home = { key: "home", name: "Home", params: { deploymentId: "d" } };
const taskA = { key: "a", name: "Thread", params: { deploymentId: "d", threadId: "a" } };
const taskB = { name: "Thread", params: { deploymentId: "d", threadId: "b" } };
const subagent = { key: "sub", name: "Subagent" };
const asked = { name: "Thread", params: { ...taskA.params, requestId: "r" } };

describe("the root in charge", () => {
  it("is Home, or the root over it: anything the sidebar opens", () => {
    const tabs = { key: "tabs", name: "Tabs" };
    expect(topLevelIndex(stack(home))).toBe(0);
    expect(topLevelIndex(stack(home, tabs))).toBe(1);
    expect(topLevelIndex(stack(home, tabs, { key: "page", name: "WorkspaceBrowser" }))).toBe(1);
    expect(topLevelIndex(stack(home, taskA))).toBe(1);
    expect(topLevelIndex(stack(home, taskA, subagent))).toBe(1);
    for (const name of ["AgentView", "Deployment", "DoneTasks", "TaskSearch", "Schedules"])
      expect(topLevelIndex(stack(home, { key: name, name }))).toBe(1);
    // A tab alone over Home is drilled into, as are Settings and a task opened from Done.
    for (const name of ["WorkspaceBrowser", "Settings"])
      expect(topLevelIndex(stack(home, { key: name, name }))).toBe(0);
    const done = { key: "done", name: "DoneTasks" };
    expect(topLevelIndex(stack(home, done, taskA))).toBe(1);
    expect(topLevelIndex(stack(home, { key: "setup", name: "SetUpPhone" }))).toBe(0);
    expect(topLevelIndex(stack(home, { key: "sheet", name: "RunningNow" }))).toBe(0);
    expect(topLevelIndex(stack(taskA))).toBeNull();
  });

  it("gives the swipe to the sidebar only while the screen in front is the root", () => {
    const sidebarSwipes = (front: Route, state: ReturnType<typeof stack>) =>
      isTopLevel(state, front.key);
    const tabs = { key: "tabs", name: "Tabs" };
    expect(sidebarSwipes(home, stack(home))).toBe(true);
    expect(sidebarSwipes(tabs, stack(home, tabs))).toBe(true);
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
    expect(sidebarSwipes(page, stack(home, tabs, page))).toBe(false);
  });

  it("leads only a root with the Menu: never a drill-in, a flow or the list of Homes", () => {
    const deployments = { key: "deployments", name: "Deployments" };
    const modal = { key: "modal", name: "AgentAuthorization" };
    const tabs = { key: "tabs", name: "Tabs" };
    expect(isTopLevel(stack(deployments), "deployments")).toBe(false);
    expect(isTopLevel(stack(deployments, modal), "modal")).toBe(false);
    expect(isTopLevel(stack(home), "home")).toBe(true);
    expect(isTopLevel(stack(home, tabs), "tabs")).toBe(true);
    expect(isTopLevel(stack(home, tabs), "home")).toBe(false);
    expect(isTopLevel(stack(home, taskA), "a")).toBe(true);
    expect(isTopLevel(stack(home, taskA), "home")).toBe(false);
    expect(isTopLevel(stack(home, taskA, { key: "sheet", name: "RunningNow" }), "a")).toBe(true);
    expect(isTopLevel(stack(home, tabs, modal), "tabs")).toBe(true);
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
    const tabs = { key: "tabs", name: "Tabs", params: { deploymentId: "d" } };
    expect(openTopLevel(stack(home, tabs), taskB)).toEqual({
      payload: { index: 1, routes: [home, taskB] },
      type: "RESET",
    });
  });

  it("switches between the two roots without rebuilding Home", () => {
    const tabs = { name: "Tabs", params: { deploymentId: "d" } };
    expect(openTopLevel(stack(home), tabs)).toEqual({
      payload: { index: 1, routes: [home, tabs] },
      type: "RESET",
    });
    const shown = { key: "tabs", ...tabs };
    expect(openTopLevel(stack(home, shown), { name: "Home", params: {} })).toEqual({
      type: "POP_TO_TOP",
    });
    expect(openTopLevel(stack(home, shown), tabs)).toBeNull();
    const page = {
      key: "page",
      name: "WorkspaceBrowser",
      params: { deploymentId: "d", tabId: "t" },
    };
    expect(openTopLevel(stack(home, shown, page), tabs)).toEqual({
      payload: { count: 1 },
      type: "POP",
    });
  });

  it("lands a tab opened from outside the grid over Tabs, so Back finds the other tabs", () => {
    const page = { name: "WorkspaceBrowser", params: { deploymentId: "d", tabId: "t" } };
    expect(openTopLevel(stack(home, taskA), page)).toEqual({
      payload: {
        index: 2,
        routes: [home, { name: "Tabs", params: { deploymentId: "d" } }, page],
      },
      type: "RESET",
    });
    const shown = [
      home,
      { key: "tabs", name: "Tabs", params: { deploymentId: "d" } },
      { key: "page", ...page },
    ];
    expect(openTopLevel(stack(...shown), page)).toBeNull();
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
