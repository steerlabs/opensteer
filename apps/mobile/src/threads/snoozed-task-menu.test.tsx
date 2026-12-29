// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { taskList, taskPlaceable, type TaskRow } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Alert: { alert: vi.fn() },
}));

import { useTaskPlaceMenus } from "./task-place.js";

describe("useTaskPlaceMenus", () => {
  it("offers no placement menu for a snoozed task", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    await client.load();
    const list = taskList(client.getSnapshot());
    const open = list.open.find(
      (row) => !row.done && !row.chat && !row.pinned && row.groupId === null,
    );
    if (!open) throw new Error("The mock lists no unpinned open ungrouped task");
    const snoozed: TaskRow = { ...open, snoozedUntil: "2028-01-06T08:30:00.000Z" };

    expect(taskPlaceable(open)).toBe(true);
    expect(taskPlaceable(snoozed)).toBe(false);

    const captured: { menuFor: ReturnType<typeof useTaskPlaceMenus> | null } = { menuFor: null };
    function Harness() {
      captured.menuFor = useTaskPlaceMenus(
        client,
        true,
        () => undefined,
        () => undefined,
        list,
      );
      return null;
    }

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<Harness />);
      });
      if (!captured.menuFor) throw new Error("Menu hook did not mount");
      expect(captured.menuFor(open)?.map((item) => item.title)).toContain("Pin");
      expect(captured.menuFor(open)?.map((item) => item.title)).toContain("Add to group");
      expect(captured.menuFor(open)?.map((item) => item.title)).toContain("Arrange Tasks…");
      expect(captured.menuFor(snoozed)).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
