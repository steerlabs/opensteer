import { describe, expect, it } from "vitest";
import {
  TabSchema,
  TabViewSchema,
  createId,
  tabWorkOwner,
  tabWorkRef,
  workOwnerKey,
  type WorkOwner,
} from "./index.js";

const at = "2026-12-10T10:00:00.000Z";
const threadId = createId("thread");
const connectionId = createId("agentConnection");
const page = {
  tabId: createId("tab"),
  kind: "page",
  title: "Calendar",
  computer: { computerId: createId("device"), name: "Mac mini" },
  groupId: null,
  state: "open",
  openedBy: { connectionId },
  usedBy: [{ connectionId, since: at }, { taskId: threadId }],
  createdAt: at,
  updatedAt: at,
  url: "https://example.com/",
  profile: null,
} as const;

describe("a tab's opener and holders", () => {
  it("names a task or a connected agent, each as its own owner", () => {
    expect(TabSchema.parse(page).openedBy).toEqual({ connectionId });
    expect(TabSchema.parse({ ...page, openedBy: { taskId: threadId } }).openedBy).toEqual({
      taskId: threadId,
    });
    expect(TabViewSchema.parse(page).usedBy).toEqual(page.usedBy);
    expect(
      TabSchema.safeParse({ ...page, openedBy: { taskId: threadId, connectionId } }).success,
    ).toBe(false);
    for (const owner of [
      { kind: "task", threadId },
      { kind: "agent", connectionId },
    ] satisfies WorkOwner[])
      expect(tabWorkOwner(tabWorkRef(owner))).toEqual(owner);
  });

  it("lists its holders once each, in owner-key order", () => {
    const keys = page.usedBy.map((holder) => workOwnerKey(tabWorkOwner(holder)));
    expect(keys).toEqual([...keys].sort());
    expect(TabSchema.safeParse({ ...page, usedBy: [...page.usedBy].reverse() }).success).toBe(
      false,
    );
    expect(
      TabSchema.safeParse({ ...page, usedBy: [page.usedBy[0], { connectionId }] }).success,
    ).toBe(false);
  });
});
