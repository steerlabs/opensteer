// @vitest-environment happy-dom

import type { HostClient } from "@opensteer/client/host";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createThreadDraftStore, newTaskDraftKey } from "../client/thread-drafts.js";
import { homeDraftId } from "../home/home-draft.js";

const state = vi.hoisted(() => ({
  dispatch: vi.fn(),
  drafts: null as import("../client/thread-drafts.js").ThreadDraftStore | null,
  routes: [] as { name: string; params?: object }[],
}));

vi.mock("@react-navigation/native", () => ({
  CommonActions: { reset: (payload: object) => ({ payload, type: "RESET" }) },
  StackActions: {
    popTo: (name: string, params: object) => ({ name, params, type: "POP_TO" }),
    popToTop: () => ({ type: "POP_TO_TOP" }),
    push: (name: string, params: object) => ({ name, params, type: "PUSH" }),
  },
  useNavigation: () => ({
    dispatch: state.dispatch,
    getState: () => ({ index: state.routes.length - 1, routes: state.routes }),
  }),
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => ({ drafts: state.drafts }),
}));

const { useOpenTask } = await import("./open-task.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  state.dispatch.mockReset();
});

const host = {
  getSnapshot: () => ({ user: { id: "user-a" } }),
} as unknown as HostClient;

async function mount(): Promise<ReturnType<typeof useOpenTask>> {
  let tasks: ReturnType<typeof useOpenTask> | null = null;
  function Probe(): ReactNode {
    tasks = useOpenTask("deployment-a", host);
    return null;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe />));
  return tasks!;
}

/*
 * A task opened from a device's page or the Devices page. What can go wrong: the task already
 * beneath is pushed again, so Back walks through it twice; or a new task's words replace
 * nothing and are lost.
 */
describe("a task opened from a device's page", () => {
  it("is pushed over the page it was opened from", async () => {
    state.routes = [{ name: "Home" }, { name: "Deployment" }, { name: "SettingsDeviceDetail" }];
    const tasks = await mount();

    act(() => tasks.openThread("thread-b"));

    expect(state.dispatch.mock.calls).toEqual([
      [
        {
          name: "Thread",
          params: { deploymentId: "deployment-a", threadId: "thread-b" },
          type: "PUSH",
        },
      ],
    ]);
  });

  it("returns to that task where the page was opened from it", async () => {
    const destination = { deploymentId: "deployment-a", threadId: "thread-b" };
    state.routes = [
      { name: "Home" },
      { name: "Thread", params: destination },
      { name: "SettingsDeviceDetail" },
    ];
    const tasks = await mount();

    act(() => tasks.openThread("thread-b"));

    expect(state.dispatch.mock.calls).toEqual([
      [{ name: "Thread", params: destination, type: "POP_TO" }],
    ]);
  });
});

describe("a new task started from the Devices page", () => {
  it("lands its words in Home's one draft and returns to Home", async () => {
    const drafts = createThreadDraftStore({
      filePath: "/private/drafts.json",
      now: () => new Date("2026-11-11T10:00:00Z"),
      privateFiles: new MemoryPrivateFilesystem(),
    });
    await drafts.load();
    state.drafts = drafts;
    const home = newTaskDraftKey(homeDraftId);
    await drafts.writeDraft("deployment-a", "user-a", home, "Something half written");
    state.routes = [{ name: "Home" }, { name: "Deployment" }, { name: "SettingsDevices" }];
    const tasks = await mount();

    await act(() => tasks.openNewTask("Fix my Kitchen speaker"));

    expect(drafts.readDraft("deployment-a", "user-a", home)?.text).toBe("Fix my Kitchen speaker");
    expect(state.dispatch.mock.calls).toEqual([[{ type: "POP_TO_TOP" }]]);

    // A manager being set up there gives way to the new task, whose words these are.
    state.dispatch.mockReset();
    const params = { deploymentId: "deployment-a" };
    state.routes = [
      { name: "Home", params: { ...params, manager: true } },
      { name: "SettingsDevices" },
    ];
    await act(() => tasks.openNewTask("Fix my speaker"));
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      payload: { index: 0, routes: [expect.objectContaining({ name: "Home", params })] },
      type: "RESET",
    });
  });
});
