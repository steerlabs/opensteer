import { describe, expect, it } from "vitest";
import { AgentLiveSchema, AgentOperationViewSchema, createId } from "./index.js";

const connectionId = createId("agentConnection");
const target = { grant: { kind: "device" }, name: "Mac mini", device: null } as const;
const live = {
  connectionId,
  activity: 3,
  epoch: "00000000-0000-4000-8000-000000000001",
  acting: true,
  operations: [
    { id: createId("agentOperation"), tool: "browser_use", target, since: "2026-12-10T10:00:00Z" },
  ],
  connections: 1,
  lastActivityAt: "2026-12-10T10:00:00Z",
  place: { kind: "tab", tabId: createId("tab") },
  lastTarget: target,
} as const;

describe("a connected agent's live state", () => {
  it("is keyed by its connection, and names no task or session", () => {
    const parsed = AgentLiveSchema.parse(live);
    expect(parsed.connectionId).toBe(connectionId);
    expect(Object.keys(AgentLiveSchema.shape).sort()).toEqual([
      "acting",
      "activity",
      "connectionId",
      "connections",
      "epoch",
      "lastActivityAt",
      "lastTarget",
      "operations",
      "place",
    ]);
    expect(AgentLiveSchema.safeParse({ ...live, connectionId: "thr_1" }).success).toBe(false);
  });

  it("follows the agent to a tab or a computer, and to nowhere once its work closed", () => {
    const computer = { kind: "computer", computerId: createId("device"), target } as const;
    expect(AgentLiveSchema.parse({ ...live, place: computer }).place).toEqual(computer);
    const closed = { ...live, acting: false, operations: [], connections: 0, place: null };
    expect(AgentLiveSchema.parse(closed).place).toBeNull();
    // A computer place says what it is working on there.
    expect(
      AgentLiveSchema.safeParse({ ...live, place: { kind: "computer", computerId: "dev_1" } })
        .success,
    ).toBe(false);
  });

  it("always says whether it acts, what runs and how far its history has moved", () => {
    for (const key of ["acting", "operations", "connections", "activity", "epoch", "place"])
      expect(
        AgentLiveSchema.safeParse(
          Object.fromEntries(Object.entries(live).filter(([k]) => k !== key)),
        ).success,
        key,
      ).toBe(false);
    expect(AgentLiveSchema.safeParse({ ...live, activity: -1 }).success).toBe(false);
    expect(AgentLiveSchema.safeParse({ ...live, epoch: "restart" }).success).toBe(false);
  });
});

describe("a connected agent's operation", () => {
  it("is listed under its connection alone: it carries no task or session", () => {
    expect(Object.keys(AgentOperationViewSchema.shape)).not.toContain("taskId");
    expect(Object.keys(AgentOperationViewSchema.shape)).not.toContain("sessionId");
  });
});
