import { beforeEach, expect, it, vi } from "vitest";
import { TabIdSchema } from "@opensteer/core";
import { navigationRef } from "../navigation-ref.js";
import { show } from "./navigation.js";
const ref = vi.hoisted(() => ({
  isReady: vi.fn(() => true),
  getCurrentRoute: vi.fn(),
  getRootState: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("@react-navigation/native", () => ({
  createNavigationContainerRef: () => ref,
  StackActions: {
    push: (name: string, params: object) => ({ type: "PUSH", payload: { name, params } }),
    popTo: (name: string, params: object) => ({ type: "POP_TO", payload: { name, params } }),
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(navigationRef.dispatch).mockReset();
  ref.getRootState.mockImplementation(() => ({
    index: 1,
    routes: [{ key: "home", name: "Home", params: { deploymentId: "d" } }, ref.getCurrentRoute()],
  }));
});
const tabId = (name: string) => TabIdSchema.parse(`tab_${name}`);
const tab = (name: string) => ({ kind: "tab" as const, tabId: tabId(name) });

it("reports failure when navigation is not ready", () => {
  vi.mocked(navigationRef.isReady).mockReturnValueOnce(false);
  expect(show("d", { kind: "thread", threadId: "t" })).toBe(false);
  expect(show(null, { kind: "thread", threadId: "t" })).toBe(false);
});
it("does not push an already visible task or exact tab", () => {
  vi.mocked(navigationRef.getCurrentRoute).mockReturnValue({
    key: "task",
    name: "Thread",
    params: { deploymentId: "d", threadId: "t" },
  });
  expect(show("d", { kind: "thread", threadId: "t" })).toBe(false);
  expect(navigationRef.dispatch).not.toHaveBeenCalled();
  vi.mocked(navigationRef.getCurrentRoute).mockReturnValue({
    key: "tab",
    name: "WorkspaceBrowser" as const,
    params: { deploymentId: "d", tabId: tabId("one") },
  });
  expect(show("d", tab("one"))).toBe(false);
  expect(navigationRef.dispatch).not.toHaveBeenCalled();
});

// Over another tab, the stack puts it in that one's place (`oneBrowser`).
it("pushes a tab over a Thread, another tab or a different deployment", () => {
  for (const route of [
    { key: "thread", name: "Thread" as const, params: { deploymentId: "d", threadId: "t" } },
    ...["d", "other"].map((deploymentId) => ({
      key: "browser",
      name: "WorkspaceBrowser" as const,
      params: { deploymentId, tabId: tabId("A") },
    })),
  ]) {
    vi.mocked(navigationRef.getCurrentRoute).mockReturnValue(route);
    expect(show("d", tab("B"))).toBe(true);
    expect(navigationRef.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "PUSH" }),
    );
  }
});

it("leaves the person's search over a tab as they are typing it", () => {
  vi.mocked(navigationRef.getCurrentRoute).mockReturnValue({
    key: "search",
    name: "BrowserSearch",
    params: { deploymentId: "d" },
  });
  expect(show("d", tab("B"))).toBe(false);
  expect(show("d", { kind: "thread", threadId: "t" })).toBe(false);
  expect(navigationRef.dispatch).not.toHaveBeenCalled();
});
