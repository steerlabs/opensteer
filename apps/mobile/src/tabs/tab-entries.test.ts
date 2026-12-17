import { TabGroupIdSchema, TabIdSchema, type TabLayout } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { listedTabCount, moveBefore, moveGroupBefore } from "./tab-entries.js";

const tabId = (name: string) => TabIdSchema.parse(`tab_${name}`);
const groupId = (n: number) =>
  TabGroupIdSchema.parse(`tgp_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);

const [page, window, phone, app, other] = ["page", "window", "phone", "app", "other"].map(tabId);
const work = (collapsed: boolean) => ({
  collapsed,
  color: "blue" as const,
  groupId: groupId(1),
  name: "Work",
  tabIds: [window!, phone!],
});
const layout = (collapsed = false): TabLayout => ({
  items: [
    { kind: "tab", tabId: page! },
    { group: work(collapsed), kind: "group" },
    { kind: "tab", tabId: app! },
    { kind: "tab", tabId: other! },
  ],
  revision: 1,
});

describe("moves where dragging is impractical", () => {
  it("joins the anchor's group, or leaves every group for an ungrouped anchor", () => {
    expect(moveBefore(layout(), page!, phone!)).toEqual({
      beforeTabId: phone,
      group: { groupId: groupId(1) },
      tabIds: [page],
    });
    expect(moveBefore(layout(), window!, app!)).toEqual({
      beforeTabId: app,
      group: null,
      tabIds: [window],
    });
  });

  it("stands as the anchor does: pinned before a pin, and no longer pinned before anything else", () => {
    const { items, revision } = layout();
    const pinned: TabLayout = {
      items: [{ kind: "tab", pinned: true, tabId: other! }, ...items.slice(0, -1)],
      revision,
    };
    expect(moveBefore(pinned, window!, other!)).toEqual({
      beforeTabId: other,
      group: null,
      pinned: true,
      tabIds: [window],
    });
    expect(moveBefore(pinned, other!, phone!)).toEqual({
      beforeTabId: phone,
      group: { groupId: groupId(1) },
      pinned: false,
      tabIds: [other],
    });
    // A Home from before pins is sent only words it knows.
    expect(moveBefore(pinned, page!, app!)).not.toHaveProperty("pinned");
  });

  it("moves a whole group as one block, refusing an anchor of its own", () => {
    expect(moveGroupBefore(work(false), page!)).toEqual({
      beforeTabId: page,
      group: { groupId: groupId(1) },
      tabIds: [window, phone],
    });
    expect(moveGroupBefore(work(false), phone!)).toBeNull();
  });
});

describe("how many tabs a list shows", () => {
  const ordered = [page!, window!, phone!, app!];

  it("counts every tab in the Host's layout", () => {
    expect(listedTabCount(ordered, null)).toBe(4);
  });

  it("counts only the tabs a filter keeps that the layout holds", () => {
    // `other` has a row but no place in the layout yet: the list does not show it.
    expect(listedTabCount(ordered, new Set([window!, phone!, other!]))).toBe(2);
    expect(listedTabCount(ordered, new Set())).toBe(0);
  });
});
