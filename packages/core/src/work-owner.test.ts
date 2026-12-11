import { describe, expect, it } from "vitest";
import {
  WorkOwnerSchema,
  WorkOwnerViewSchema,
  createId,
  requestOrigin,
  sameOwner,
  workOwnerKey,
  type WorkOwner,
} from "./index.js";

const threadId = createId("thread");
const connectionId = createId("agentConnection");
const task: WorkOwner = { kind: "task", threadId };
const agent: WorkOwner = { kind: "agent", connectionId };

describe("work owners", () => {
  it("keys a task and an agent apart, and the same owner the same way", () => {
    expect(workOwnerKey(task)).toBe(`task:${threadId}`);
    expect(workOwnerKey(agent)).toBe(`agent:${connectionId}`);
    expect(sameOwner(task, { kind: "task", threadId })).toBe(true);
    expect(sameOwner(agent, { kind: "agent", connectionId })).toBe(true);
    expect(sameOwner(task, agent)).toBe(false);
    expect(sameOwner(agent, { kind: "agent", connectionId: createId("agentConnection") })).toBe(
      false,
    );
    expect(sameOwner(task, { kind: "task", threadId: createId("thread") })).toBe(false);
  });

  it("names exactly one of a task or a connected agent", () => {
    expect(WorkOwnerSchema.parse(task)).toEqual(task);
    expect(WorkOwnerSchema.parse(agent)).toEqual(agent);
    expect(WorkOwnerSchema.safeParse({ kind: "agent", threadId }).success).toBe(false);
    expect(WorkOwnerSchema.safeParse({ kind: "task", connectionId }).success).toBe(false);
    expect(WorkOwnerSchema.safeParse({ ...task, connectionId }).success).toBe(false);
    expect(WorkOwnerSchema.safeParse({ kind: "agent", connectionId: "mcn_1" }).success).toBe(false);
    // A reader keeps the owner when a newer Home says more about it.
    expect(WorkOwnerViewSchema.parse({ ...agent, label: "Claude Code" })).toEqual(agent);
  });
});

describe("a Request's origin", () => {
  it("is the connection for a connected agent's ask, the task for one in a task, else the Home", () => {
    expect(
      requestOrigin({ originatingConnectionId: connectionId, originatingThreadId: null }),
    ).toEqual({ kind: "agent", connectionId });
    expect(requestOrigin({ originatingConnectionId: null, originatingThreadId: threadId })).toEqual(
      { kind: "task", threadId },
    );
    expect(requestOrigin({ originatingConnectionId: null, originatingThreadId: null })).toEqual({
      kind: "home",
    });
  });

  it("reads a Request without the connection field (a Runner's, or one in an older event) by its task", () => {
    expect(requestOrigin({ originatingThreadId: threadId })).toEqual({ kind: "task", threadId });
    expect(requestOrigin({ originatingThreadId: null })).toEqual({ kind: "home" });
  });
});
