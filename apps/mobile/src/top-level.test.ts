import { describe, expect, it, vi } from "vitest";

/*
 * Which of the two roots (Tasks and Tabs) is in charge, and what choosing a
 * place from the sidebar, the dock or a link does to the stack. What can go wrong:
 * - a task, a tab or a step over Home such as phone setup is taken for a root,
 *   so it loses its Back or gets the sidebar's swipe;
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

const { isTopLevel, openTopLevel, sidebarSwipes, topLevelIndex } = await import("./top-level.js");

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
  it("is Tasks (Home), or Tabs over it, and nothing else", () => {
    const tabs = { key: "tabs", name: "Tabs" };
    expect(topLevelIndex(stack(home))).toBe(0);
    expect(topLevelIndex(stack(home, tabs))).toBe(1);
    expect(topLevelIndex(stack(home, tabs, { key: "page", name: "WorkspaceBrowser" }))).toBe(1);
    // A task, Done, Search, the Home's own page and a tab alone are drilled into over Tasks.
    expect(topLevelIndex(stack(home, taskA, subagent))).toBe(0);
    for (const name of ["DoneTasks", "TaskSearch", "Deployment", "WorkspaceBrowser"])
      expect(topLevelIndex(stack(home, { key: name, name }))).toBe(0);
    expect(topLevelIndex(stack(home, { key: "setup", name: "SetUpPhone" }))).toBe(0);
    expect(topLevelIndex(stack(home, { key: "sheet", name: "RunningNow" }))).toBe(0);
    expect(topLevelIndex(stack(taskA))).toBeNull();
  });

  it("gives the edge swipe to the sidebar only while a root is in front", () => {
    const tabs = { key: "tabs", name: "Tabs" };
    expect(sidebarSwipes(home, stack(home))).toBe(true);
    expect(sidebarSwipes(tabs, stack(home, tabs))).toBe(true);
    // A drill-in keeps its own swipe back.
    expect(sidebarSwipes(taskA, stack(home, taskA))).toBe(false);
    expect(sidebarSwipes(subagent, stack(home, taskA, subagent))).toBe(false);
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
    expect(isTopLevel(stack(home, taskA), "a")).toBe(false);
    expect(isTopLevel(stack(home, taskA), "home")).toBe(true);
    expect(isTopLevel(stack(home, tabs, modal), "tabs")).toBe(true);
    expect(isTopLevel(stack(home, modal), "modal")).toBe(false);
    expect(isTopLevel(stack(home, modal, subagent), "sub")).toBe(false);
  });
});

describe("entering a place over the mounted Home", () => {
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
});
