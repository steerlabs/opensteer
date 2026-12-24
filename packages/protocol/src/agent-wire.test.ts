import { createId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { AgentConnectionSchema } from "./agent-connections.js";
import { projectBrowserSessionOpener } from "./browser.js";
import { HostToClientMessageSchema } from "./client.js";
import { hostApi } from "./host-api.js";
import { NeedsYouNavigationSchema } from "./needs-you.js";
import { ComputerUseSessionSummarySchema } from "./computer-use.js";
import { PlaceOccupantSchema } from "./places.js";

const connectionId = createId("agentConnection");
const threadId = createId("thread");
const userId = createId("user");

describe("a connected agent on the personal wire", () => {
  it("is stopped and resumed by its connection, and each says whether it changed anything", () => {
    const dispatch = hostApi["commands.dispatch"];
    for (const type of ["agent.stop", "agent.resume"] as const) {
      expect(dispatch.payload.parse({ type, idempotencyKey: "k", connectionId })).toEqual({
        type,
        idempotencyKey: "k",
        connectionId,
      });
      expect(dispatch.payload.safeParse({ type, idempotencyKey: "k", threadId }).success).toBe(
        false,
      );
    }
    expect(dispatch.success.parse({ type: "agent.stop", stopped: false })).toEqual({
      type: "agent.stop",
      stopped: false,
    });
    expect(dispatch.success.parse({ type: "agent.resume", resumed: true })).toEqual({
      type: "agent.resume",
      resumed: true,
    });
    expect(
      dispatch.payload.safeParse({
        type: "agent.session.stop",
        idempotencyKey: "k",
        threadId,
        agentSessionId: "ags_00000000-0000-4000-8000-000000000001",
      }).success,
    ).toBe(false);
    expect("threads.activity" in hostApi).toBe(false);
  });

  it("always says whether the person stopped it", () => {
    const connection = {
      id: connectionId,
      userId,
      label: "Claude Code",
      clientName: "claude-code",
      accessMode: "auto",
      grant: { scope: "everything" },
      grantRevision: 1,
      state: "active",
      stoppedAt: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      lastUsedAt: null,
      expiresAt: null,
    };
    expect(AgentConnectionSchema.parse(connection).stoppedAt).toBeNull();
    const stoppedAt = "2026-12-10T10:00:00.000Z";
    expect(AgentConnectionSchema.parse({ ...connection, stoppedAt }).stoppedAt).toBe(stoppedAt);
    const { stoppedAt: _unsaid, ...unsaid } = connection;
    expect(AgentConnectionSchema.safeParse(unsaid).success).toBe(false);
  });

  it("sends its live state as `host.agent-live`, by connection", () => {
    const frame = {
      type: "host.agent-live",
      connectionId,
      activity: 1,
      epoch: "00000000-0000-4000-8000-000000000001",
      acting: false,
      operations: [],
      connections: 0,
      place: null,
    };
    expect(HostToClientMessageSchema.parse(frame)).toEqual(frame);
    expect(
      HostToClientMessageSchema.safeParse({ ...frame, type: "host.agent-working-in" }).success,
    ).toBe(false);
  });

  it("takes the person to the task, the agent or the Home from Needs you", () => {
    for (const navigation of [
      { kind: "task", threadId, purpose: "task", title: "Tidy up" },
      { kind: "agent", connectionId },
      { kind: "home" },
    ])
      expect(NeedsYouNavigationSchema.parse(navigation)).toEqual(navigation);
    expect(NeedsYouNavigationSchema.safeParse({ kind: "agent", threadId }).success).toBe(false);
  });

  it("occupies a place, and opens a browser, as itself", () => {
    const occupant = {
      owner: { kind: "agent", connectionId },
      holding: true,
      acting: false,
      lastActiveAt: "2026-12-10T10:00:00.000Z",
    };
    expect(PlaceOccupantSchema.parse(occupant)).toEqual(occupant);
    expect(PlaceOccupantSchema.safeParse({ ...occupant, owner: undefined, threadId }).success).toBe(
      false,
    );
    const reader = { userId, visibleThreadIds: new Set<string>() };
    expect(projectBrowserSessionOpener({ kind: "agent", connectionId }, reader)).toEqual({
      kind: "agent",
      connectionId,
    });
    // A task the reader cannot see stays unnamed; the Home's own agents never are.
    expect(
      projectBrowserSessionOpener({ kind: "task", threadId, runId: createId("run") }, reader),
    ).toEqual({ kind: "unknown" });
  });
  it("holds a computer session as itself, with no task, Run or title", () => {
    const session = {
      actionCount: 2,
      apps: [],
      display: true,
      openedAt: "2026-12-10T10:00:00.000Z",
      owner: { kind: "agent", connectionId },
      runId: null,
      sessionId: "cus_00000000-0000-4000-8000-000000000001",
      threadTitle: null,
    };
    expect(ComputerUseSessionSummarySchema.parse(session)).toMatchObject(session);
    const task = { ...session, owner: { kind: "task", threadId }, runId: createId("run") };
    expect(ComputerUseSessionSummarySchema.parse(task)).toMatchObject(task);
    expect(
      ComputerUseSessionSummarySchema.safeParse({ ...session, owner: undefined, threadId }).success,
    ).toBe(false);
  });
});
