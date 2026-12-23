import { describe, expect, it } from "vitest";
import {
  AgentOperationIdSchema,
  type AgentLive,
  type AgentOperationTarget,
  type ThreadId,
} from "@opensteer/core";
import { mockAgentLiveEpoch, mockAgentWork, mockAgentWorkAgents } from "../mock/mock-agent-work.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import type { WaitingRequestView } from "./client.js";
import {
  connectedAgentsNow,
  distinctAgentPlaces,
  sameConnectedAgentsNow,
} from "./connected-agents-now.js";

const now = new Date("2026-11-20T12:00:00.000Z");
const { connections } = mockConnectedAgents("seeded", now);
// Claude asks about Travel; Grok works.
const seed = mockAgentWork({
  now,
  userId: "usr_0192f4a1-0000-4000-8000-000000000001",
  connections,
  livePanel: "asking",
});
const grok = mockAgentWorkAgents.waiting;
const claude = mockAgentWorkAgents.working;
const chatgpt = mockAgentWorkAgents.quiet;
const ask = seed.requests.find((request) => request.originatingConnectionId === claude)!;
if (ask.status !== "pending") throw new Error("The fixture must be waiting.");
const request: WaitingRequestView = { request: ask, assignments: [], subagent: null };

const studio = { id: "rnr_00000000-0000-4000-8000-0000000000c1", name: "Studio Mac" };
const place = (name: string, profileId = name.toLowerCase()): AgentOperationTarget =>
  ({ grant: { kind: "browser-profile", profileId }, name, device: studio }) as AgentOperationTarget;
const shopping = place("Shopping");
const at = "2026-11-20T11:59:50.000Z";

/** What the Home says the agent is doing now: at work, last in Shopping, unless told. */
function live(connectionId: string, patch: Partial<AgentLive> = {}): AgentLive {
  return {
    connectionId,
    activity: 1,
    epoch: mockAgentLiveEpoch,
    acting: true,
    operations: [],
    connections: 0,
    lastActivityAt: at,
    place: null,
    lastTarget: shopping,
    ...patch,
  } as AgentLive;
}
const running = (target: AgentOperationTarget, tool = "browser_use", n = 1) => ({
  id: AgentOperationIdSchema.parse(`aop_00000000-0000-4000-8000-00000000020${n}`),
  tool,
  target,
  since: at,
});
const byAgent = (...records: AgentLive[]) =>
  Object.fromEntries(records.map((record) => [record.connectionId, record]));
const view = (agentLive: Record<string, AgentLive>, waitingRequests: WaitingRequestView[] = []) =>
  connectedAgentsNow({ agentLive, waitingRequests });

describe("connected agents now", () => {
  it("lists each agent once, in an order that stays whatever it does", () => {
    const result = view(byAgent(live(chatgpt, { acting: false }), live(grok), live(claude)), [
      request,
    ]);
    expect(result.map(({ connectionId, state }) => [connectionId, state])).toEqual([
      ...[
        [claude, "asking"],
        [grok, "working"],
        [chatgpt, "quiet"],
      ].sort(([left], [right]) => left!.localeCompare(right!)),
    ]);
    expect(view({})).toEqual([]);
  });

  it("never calls an agent working once the Home says nothing of it runs", () => {
    // The agent finished: its work stays open for its next call, and nothing runs.
    expect(view(byAgent(live(grok, { acting: false })))).toMatchObject([
      { state: "quiet", places: [{ name: "Shopping" }], action: null, lastActivityAt: at },
    ]);
  });

  it("is quiet with no place when the Home has not seen it work since it started", () => {
    // A restarted Home forgets live work, and nothing from before a restart can still act.
    expect(
      view(
        byAgent(live(grok, { acting: false, lastTarget: undefined, lastActivityAt: undefined })),
      ),
    ).toMatchObject([{ state: "quiet", places: [], lastActivityAt: null }]);
  });

  it("says what it is doing now from its newest running operation, and every place it works", () => {
    const helium = place("Helium");
    const result = view(
      byAgent(
        live(grok, {
          operations: [running(shopping, "tab_open", 1), running(helium, "browser_use", 2)],
        }),
      ),
    );
    expect(result[0]).toMatchObject({
      state: "working",
      places: [{ name: "Shopping" }, { name: "Helium" }],
      action: "Running a script on Helium",
    });
  });

  it("says it controls the browser its held connection reaches, whatever ran last elsewhere", () => {
    const result = view(
      byAgent(
        live(grok, {
          connections: 1,
          operations: [running(shopping, "browser_connect")],
          lastTarget: place("Safari"),
        }),
      ),
    );
    expect(result[0]?.action).toBe("Controlling Shopping");
    expect(result[0]?.places).toEqual([shopping]);
  });

  it("names where it works between quick calls, without guessing an action", () => {
    expect(view(byAgent(live(grok, { connections: 1 })))).toMatchObject([
      { state: "working", action: null, places: [{ name: "Shopping" }] },
    ]);
  });

  it("leads with its oldest ask, even while the Home says it acts", () => {
    const later: WaitingRequestView = {
      ...request,
      request: { ...ask, id: "req_later" as never, createdAt: "2026-11-20T11:59:59.000Z" },
    };
    const result = view(byAgent(live(claude)), [later, request]);
    expect(result).toMatchObject([
      {
        state: "asking",
        places: [{ name: "Travel", device: { name: "Studio Mac" } }],
        action: "Run a script in Travel?",
        waiting: request,
      },
    ]);
  });

  it("lists an agent that asks with no live record, and never a task's ask", () => {
    const taskAsk: WaitingRequestView = {
      ...request,
      request: {
        ...ask,
        id: "req_task" as never,
        originatingConnectionId: null,
        originatingThreadId: "thr_00000000-0000-4000-8000-000000000001" as ThreadId,
      },
    };
    expect(view({}, [request, taskAsk])).toMatchObject([
      { connectionId: claude, state: "asking", lastActivityAt: null },
    ]);
  });

  it("names a place even when the operation has no device", () => {
    const target = { ...shopping, device: null };
    expect(view(byAgent(live(grok, { operations: [running(target)] })))[0]?.places).toEqual([
      target,
    ]);
  });

  it("keeps other live work when one place's browser profile was deleted", () => {
    const travel = place("Travel");
    const result = connectedAgentsNow({
      agentLive: byAgent(
        live(grok, {
          operations: [running(shopping, "browser_use", 1), running(travel, "browser_use", 2)],
        }),
      ),
      waitingRequests: [],
      profileIds: new Set(["travel"]),
    });
    expect(result[0]?.places).toEqual([travel]);
    expect(result[0]?.watchUnavailable).toBeUndefined();
  });

  it("offers nothing to watch when every place it works in was deleted", () => {
    const result = connectedAgentsNow({
      agentLive: byAgent(live(grok, { operations: [running(shopping)] })),
      waitingRequests: [],
      profileIds: new Set(["travel"]),
    });
    expect(result[0]).toMatchObject({ places: [], watchUnavailable: true, action: null });
  });

  it("uses the resource and device IDs regardless of grant property order", () => {
    const first = {
      ...shopping,
      grant: { kind: "browser-profile" as const, profileId: "shopping" },
    };
    const same = {
      ...shopping,
      grant: { profileId: "shopping", kind: "browser-profile" as const },
    };
    const withoutDevice = { ...same, device: null };
    expect(distinctAgentPlaces([first, same, withoutDevice])).toEqual([same, withoutDevice]);
  });

  it("answers the same while nothing an agent shows moves", () => {
    const records = byAgent(live(grok));
    const first = view(records, [request]);
    expect(sameConnectedAgentsNow(first, view({ ...records }, [request]))).toBe(true);
    // A new activity count alone changes nothing drawn.
    expect(
      sameConnectedAgentsNow(first, view(byAgent(live(grok, { activity: 9 })), [request])),
    ).toBe(true);
    expect(
      sameConnectedAgentsNow(first, view(byAgent(live(grok, { acting: false })), [request])),
    ).toBe(false);
    expect(
      sameConnectedAgentsNow(
        first,
        view(byAgent(live(grok, { lastTarget: place("Work") })), [request]),
      ),
    ).toBe(false);
  });
});
