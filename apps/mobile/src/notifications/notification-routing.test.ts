import {
  AgentConnectionIdSchema,
  buildMobileAgentDeepLink,
  buildMobileThreadDeepLink,
  buildMobileAskDeepLink,
  DeploymentIdSchema,
  ThreadIdSchema,
} from "@opensteer/core";
import { RequestIdSchema } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import {
  dismissViewNotifications,
  notificationThread,
  shouldPresentNotification,
  type VisibleView,
} from "./notification-routing.js";

const deploymentId = DeploymentIdSchema.parse("dep_0192f4a1-1111-4000-8000-000000000001");
const otherDeploymentId = DeploymentIdSchema.parse("dep_0192f4a1-1111-4000-8000-000000000002");
const threadId = ThreadIdSchema.parse("thr_0192f4a1-2222-4000-8000-000000000001");
const otherThreadId = ThreadIdSchema.parse("thr_0192f4a1-2222-4000-8000-000000000002");
const requestId = RequestIdSchema.parse("req_0192f4a1-3333-4000-8000-000000000001");

const deepLink = buildMobileThreadDeepLink({ deploymentId, requestId, threadId });
const task = (thread = threadId, deployment: string = deploymentId): VisibleView => ({
  kind: "task",
  deploymentId: deployment,
  threadId: thread,
});
const agentId = "mcn_0192f4a1-4444-4000-8000-000000000001";
const otherRequestId = RequestIdSchema.parse("req_0192f4a1-3333-4000-8000-000000000002");
const strangerRequestId = RequestIdSchema.parse("req_0192f4a1-3333-4000-8000-000000000003");
/** The agent's view: it asked `requestId`, another agent asked `otherRequestId`. */
const agent: VisibleView = {
  kind: "agent",
  deploymentId,
  connectionId: agentId,
  askedBy: (id) =>
    id === requestId
      ? agentId
      : id === otherRequestId
        ? "mcn_0192f4a1-4444-4000-8000-000000000002"
        : null,
};
const agentAsk = (id = requestId, deployment = deploymentId) =>
  push({ deepLink: buildMobileAskDeepLink(deployment, id) });

const push = (data: unknown) => ({ data });

describe("notificationThread", () => {
  it("reads no task from a link to an ask that has none", async () => {
    const payload = push({
      deepLink: buildMobileAskDeepLink(deploymentId),
      threadId,
      deploymentId: otherDeploymentId,
    });
    expect(notificationThread(payload)).toBeNull();
    expect(shouldPresentNotification(payload, task(), true)).toBe(true);
    const dismiss = vi.fn();
    await dismissViewNotifications({
      dismiss,
      presented: async () => [{ identifier: "consent", payload }],
      visible: task(),
    });
    expect(dismiss).not.toHaveBeenCalled();
  });
  it("reads the whole destination from the link alone", () => {
    expect(
      notificationThread(
        push({ deepLink, deploymentId, kind: "request-opened", requestId, threadId }),
      ),
    ).toEqual({ deploymentId, requestId, threadId });
  });

  it("ignores the payload's own identifiers when they contradict the link", () => {
    expect(
      notificationThread(
        push({
          deepLink,
          deploymentId: otherDeploymentId,
          kind: "request-opened",
          threadId: otherThreadId,
        }),
      ),
    ).toMatchObject({ deploymentId, threadId });
  });

  it("refuses a payload with no link, a link of another shape, or no data at all", () => {
    expect(notificationThread(push({ deploymentId, threadId }))).toBeNull();
    expect(notificationThread(push({ deepLink: "https://opensteer.test/threads/x" }))).toBeNull();
    expect(
      notificationThread(push({ deepLink: "com.opensteer.mobile:/deployments/nope" })),
    ).toBeNull();
    expect(notificationThread(push(undefined))).toBeNull();
    expect(notificationThread({})).toBeNull();
  });

  it("refuses a link whose ids are not ids", () => {
    expect(
      notificationThread(
        push({ deepLink: `com.opensteer.mobile:/deployments/dep_nope/threads/${threadId}` }),
      ),
    ).toBeNull();
  });
});

describe("shouldPresentNotification", () => {
  it("stays quiet about the thread already on screen at its latest activity", () => {
    expect(shouldPresentNotification(push({ deepLink }), task(), true)).toBe(false);
  });

  it("shows an access alert unless the open Home is already telling the person", () => {
    const payload = push({
      deepLink: buildMobileAgentDeepLink(deploymentId, AgentConnectionIdSchema.parse(agentId)),
    });
    expect(shouldPresentNotification(payload, null, true)).toBe(true);
    expect(shouldPresentNotification(payload, null, true, otherDeploymentId)).toBe(true);
    expect(shouldPresentNotification(payload, null, true, deploymentId)).toBe(false);
  });

  it("presents everything else", () => {
    expect(shouldPresentNotification(push({ deepLink }), null, true)).toBe(true);
    expect(shouldPresentNotification(push({ deepLink }), task(otherThreadId), true)).toBe(true);
    expect(
      shouldPresentNotification(push({ deepLink }), task(threadId, otherDeploymentId), true),
    ).toBe(true);
  });

  it("presents an update the open thread is scrolled away from", () => {
    expect(shouldPresentNotification(push({ deepLink }), task(), false)).toBe(true);
  });

  it("stays quiet about an agent's own ask over its view at its latest work", () => {
    expect(shouldPresentNotification(agentAsk(), agent, true)).toBe(false);
    // Scrolled back into older work, the reader is not watching it arrive.
    expect(shouldPresentNotification(agentAsk(), agent, false)).toBe(true);
  });

  it("presents any other ask over an agent's view", () => {
    // Another agent's; one the phone does not hold yet; one on another Home.
    expect(shouldPresentNotification(agentAsk(otherRequestId), agent, true)).toBe(true);
    expect(shouldPresentNotification(agentAsk(strangerRequestId), agent, true)).toBe(true);
    expect(shouldPresentNotification(agentAsk(requestId, otherDeploymentId), agent, true)).toBe(
      true,
    );
    // A link with no ask named, and a task's alert, are news of no agent.
    expect(
      shouldPresentNotification(
        push({ deepLink: buildMobileAskDeepLink(deploymentId) }),
        agent,
        true,
      ),
    ).toBe(true);
    expect(shouldPresentNotification(push({ deepLink }), agent, true)).toBe(true);
  });

  it("clears an agent's own asks as its view opens, and leaves every other alert", async () => {
    const dismiss = vi.fn(async () => undefined);
    await dismissViewNotifications({
      dismiss,
      presented: async () => [
        { identifier: "own", payload: agentAsk() },
        { identifier: "other-agent", payload: agentAsk(otherRequestId) },
        { identifier: "task", payload: push({ deepLink }) },
      ],
      visible: agent,
    });
    expect(dismiss.mock.calls).toEqual([["own"]]);
  });

  it("presents a notification it could not read rather than hiding it", () => {
    expect(shouldPresentNotification(push({ kind: "run-failed" }), task(), true)).toBe(true);
  });
});

describe("dismissViewNotifications", () => {
  it("clears only what was delivered for the thread being opened", async () => {
    const dismiss = vi.fn(async (_identifier: string) => undefined);
    const otherLink = buildMobileThreadDeepLink({
      deploymentId,
      requestId: null,
      threadId: otherThreadId,
    });

    await dismissViewNotifications({
      dismiss,
      presented: async () => [
        { identifier: "one", payload: push({ deepLink }) },
        { identifier: "two", payload: push({ deepLink: otherLink }) },
        { identifier: "three", payload: push({ kind: "run-failed" }) },
        { identifier: "four", payload: push({ deepLink }) },
      ],
      visible: task(),
    });

    expect(dismiss.mock.calls.map(([identifier]) => identifier)).toEqual(["one", "four"]);
  });

  it("clears nothing for an agent's view while no alert names whose ask it is", async () => {
    const dismiss = vi.fn(async (_identifier: string) => undefined);
    await dismissViewNotifications({
      dismiss,
      presented: async () => [
        { identifier: "task", payload: push({ deepLink }) },
        {
          identifier: "ask",
          payload: push({ deepLink: buildMobileAskDeepLink(deploymentId) }),
        },
      ],
      visible: agent,
    });
    expect(dismiss).not.toHaveBeenCalled();
  });
});
