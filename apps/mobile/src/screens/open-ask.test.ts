import { createId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { askRoute, attentionRoute } from "./open-ask.js";

const deploymentId = "dep_phone";
const requestId = createId("request");
const threadId = createId("thread");
const connectionId = createId("agentConnection");

describe("where the phone opens an ask", () => {
  it("opens a task's ask in the task, at the Request", () => {
    expect(attentionRoute(deploymentId, { kind: "task", threadId, requestId })).toEqual({
      name: "Thread",
      params: { deploymentId, threadId, requestId },
    });
  });

  it("opens a connected agent's ask in its agent view, at the Request", () => {
    expect(attentionRoute(deploymentId, { kind: "agent", connectionId, requestId })).toEqual({
      name: "AgentView",
      params: { deploymentId, connectionId, requestId },
    });
  });

  it("opens the Home's own ask in the Request's sheet", () => {
    expect(attentionRoute(deploymentId, { kind: "home", requestId })).toEqual({
      name: "RequestSheet",
      params: { deploymentId, requestId },
    });
  });

  it("sends a waiting Request to whoever asked it, an agent working in a task before the task", () => {
    const asked = { id: requestId, originatingThreadId: null, originatingConnectionId: null };
    expect(askRoute(deploymentId, asked).name).toBe("RequestSheet");
    expect(askRoute(deploymentId, { ...asked, originatingThreadId: threadId })).toEqual({
      name: "Thread",
      params: { deploymentId, threadId, requestId },
    });
    expect(
      askRoute(deploymentId, {
        ...asked,
        originatingThreadId: threadId,
        originatingConnectionId: connectionId,
      }),
    ).toEqual({ name: "AgentView", params: { deploymentId, connectionId, requestId } });
  });
});
