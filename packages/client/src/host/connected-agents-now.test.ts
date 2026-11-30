import { describe, expect, it } from "vitest";
import {
  AgentOperationIdSchema,
  ThreadIdSchema,
  type AgentLiveWork,
  type AgentOperationTarget,
  type ConnectedAgentActivity,
} from "@opensteer/core";
import { mockAgentWork, mockAgentWorkThreads } from "../mock/mock-agent-work.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import type { ThreadSummary, WaitingRequestView } from "./client.js";
import {
  connectedAgentNowRow,
  connectedAgentsNow,
  connectedAgentsSidebar,
  distinctAgentPlaces,
} from "./connected-agents-now.js";
import { plainSentence } from "./sentence-parts.js";

const now = new Date("2026-11-20T12:00:00.000Z");
const { connections } = mockConnectedAgents("seeded", now);
const seed = mockAgentWork({
  now,
  userId: "usr_0192f4a1-0000-4000-8000-000000000001",
  template: {
    id: "thr_00000000-0000-4000-8000-000000000001",
    title: "Task",
    status: "idle",
  } as ThreadSummary,
  connections,
  livePanel: "needs-you",
});
const task = (key: keyof typeof mockAgentWorkThreads) =>
  seed.threads.find(({ id }) => id === mockAgentWorkThreads[key])!;
const chatgpt = task("shopping");
const claude = task("waiting");
const grok = task("working");
const secondWaiting = { ...grok, status: "waiting" as const };
const claudeWorking = { ...claude, status: "running" as const };
const waiting = seed.requests[claude.id]![0]!;
if (waiting.status !== "pending") throw new Error("The fixture must be waiting.");
const request: WaitingRequestView = { request: waiting, assignments: [], subagent: null };

const studio = { id: "rnr_00000000-0000-4000-8000-0000000000c1", name: "Studio Mac" };
const place = (name: string, profileId = name.toLowerCase()): AgentOperationTarget =>
  ({ grant: { kind: "browser-profile", profileId }, name, device: studio }) as AgentOperationTarget;
const shopping = place("Shopping");
const at = "2026-11-20T11:59:50.000Z";

/** What the Home says the task's session is doing now: at work, in Shopping, unless told. */
function live(
  thread: ThreadSummary,
  patch: Partial<Omit<AgentLiveWork, "threadId">> = {},
): AgentLiveWork {
  return {
    threadId: thread.id,
    sessionId: thread.externalWork!.sessionId,
    tabId: null,
    acting: true,
    operations: [],
    connections: 0,
    lastActivityAt: at,
    lastTarget: shopping,
    ...patch,
  } as AgentLiveWork;
}
const running = (target: AgentOperationTarget, tool = "browser_use", n = 1) => ({
  id: AgentOperationIdSchema.parse(`aop_00000000-0000-4000-8000-00000000020${n}`),
  tool,
  target,
  since: at,
});
const byTask = (...records: AgentLiveWork[]) =>
  Object.fromEntries(records.map((record) => [record.threadId, record]));
const working = (...tasks: ThreadSummary[]) => byTask(...tasks.map((thread) => live(thread)));
const view = (
  tasks: readonly ThreadSummary[],
  waitingRequests: readonly WaitingRequestView[] = [],
  liveWork = working(...tasks),
) => connectedAgentsNow({ tasks, waitingRequests, liveWork });

describe("connected agents working now", () => {
  it.each([
    [[chatgpt], "ChatGPT is working in Shopping"],
    [[chatgpt, claudeWorking, grok], "3 agents working"],
    [[chatgpt, grok, claude], "Claude needs you · 2 working"],
    [[claude, secondWaiting, chatgpt], "2 agents need you · 1 working"],
    [[claude], "Claude needs you"],
    [[claude, secondWaiting], "2 agents need you"],
    [[], null],
  ] as const)("presents the headline for %#", (tasks, headline) => {
    expect(view(tasks).headline).toBe(headline);
  });

  it("never calls an open session working once the Home says nothing of it runs", () => {
    // The agent finished: its session stays open for its next call, and nothing runs.
    const result = view([chatgpt], [], byTask(live(chatgpt, { acting: false })));
    expect(result.headline).toBeNull();
    expect(result.detailParts).toEqual([]);
    expect(result.agents).toMatchObject([
      {
        state: "quiet",
        places: [{ name: "Shopping" }],
        action: null,
        lastActivityAt: at,
      },
    ]);
    const row = connectedAgentNowRow(result.agents[0]!);
    expect(row.quiet).toBe(true);
    expect(row.placeLines).toEqual([]);
    expect(row.status).toMatch(/^Last in Shopping · Last active \d/u);
  });

  it("reads an older Home's place-only record as at work, as that Home always showed it", () => {
    const older = {
      threadId: chatgpt.id,
      sessionId: chatgpt.externalWork!.sessionId,
      tabId: "tab_a",
    } as AgentLiveWork;
    const result = view([chatgpt], [], byTask(older));
    expect(result.headline).toBe("ChatGPT is working");
    expect(result.agents[0]).toMatchObject({ state: "working", places: [], action: null });
  });

  it("is quiet when this Home has not seen the session work since it started", () => {
    // A restarted Home forgets live work, and nothing from before a restart can still act.
    const result = view([chatgpt], [], {});
    expect(result.headline).toBeNull();
    expect(result.agents).toMatchObject([{ state: "quiet", places: [], lastActivityAt: null }]);
    expect(plainSentence(connectedAgentNowRow(result.agents[0]!).detailParts)).toBe("");
  });

  it("says what it is doing now from its newest running operation", () => {
    const helium = place("Helium");
    const result = view(
      [chatgpt],
      [],
      byTask(
        live(chatgpt, {
          operations: [running(shopping, "tab_open", 1), running(helium, "browser_use", 2)],
        }),
      ),
    );
    expect(result.headline).toBe("ChatGPT is working in 2 places");
    expect(result.agents[0]).toMatchObject({
      state: "working",
      places: [{ name: "Shopping" }, { name: "Helium" }],
      action: "Running a script on Helium",
    });
    expect(plainSentence(result.detailParts, { quoteNames: false })).toBe(
      "Running a script on Helium",
    );
  });

  it("says it controls the browser its held connection reaches, whatever ran last elsewhere", () => {
    const safari = place("Safari");
    const result = view(
      [chatgpt],
      [],
      byTask(
        live(chatgpt, {
          connections: 1,
          operations: [running(shopping, "browser_connect")],
          lastTarget: safari,
        }),
      ),
    );
    expect(result.agents[0]?.action).toBe("Controlling Shopping");
    expect(result.agents[0]?.places).toEqual([shopping]);
    expect(plainSentence(result.detailParts, { quoteNames: false })).toBe("Controlling Shopping");
  });

  it("claims no action for a held connection whose browser the Home could not name", () => {
    const result = view([chatgpt], [], byTask(live(chatgpt, { connections: 1 })));
    expect(result.agents[0]).toMatchObject({ state: "working", action: null });
    expect(plainSentence(result.detailParts, { quoteNames: false })).toBe("In Shopping");
  });

  it("names an older Home's device place by the target it carries", () => {
    const notes = place("Notes");
    const older = {
      threadId: chatgpt.id,
      sessionId: chatgpt.externalWork!.sessionId,
      tabId: null,
      computerId: "rnr_00000000-0000-4000-8000-0000000000c1",
      target: notes,
    } as AgentLiveWork;
    const result = view([chatgpt], [], byTask(older));
    expect(result.agents[0]).toMatchObject({ state: "working", places: [notes] });
  });

  it("names where it works between quick calls, without guessing an action", () => {
    const result = view([chatgpt]);
    expect(result.agents[0]).toMatchObject({ state: "working", action: null });
    expect(plainSentence(result.detailParts, { quoteNames: false })).toBe("In Shopping");
  });

  it("leads with the waiting Request, even if the task still says running", () => {
    const result = view([chatgpt, claudeWorking], [request]);
    expect(result.headline).toBe("Claude needs you · 1 working");
    expect(result.agents[0]).toMatchObject({
      state: "needs-you",
      places: [{ name: "Travel", device: { name: "Studio Mac" } }],
      action: "Run a script in Travel?",
      waiting: request,
    });
  });

  it("names a place even when the operation has no device", () => {
    const target = { ...shopping, device: null };
    const result = view([chatgpt], [], byTask(live(chatgpt, { operations: [running(target)] })));
    expect(result.headline).toBe("ChatGPT is working in Shopping");
    expect(result.agents[0]?.places).toEqual([target]);
  });

  it("keeps other live work when one place's browser profile was deleted", () => {
    const travel = place("Travel");
    const result = connectedAgentsNow({
      tasks: [chatgpt],
      waitingRequests: [],
      liveWork: byTask(
        live(chatgpt, {
          operations: [running(shopping, "browser_use", 1), running(travel, "browser_use", 2)],
        }),
      ),
      profileIds: new Set(["travel"]),
    });
    expect(result.headline).toBe("ChatGPT is working in Travel");
    expect(result.agents[0]?.places).toEqual([travel]);
    expect(connectedAgentNowRow(result.agents[0]!).primaryAction).toBe("work.watch");
  });

  it("offers no Watch when every place it works in was deleted", () => {
    const result = connectedAgentsNow({
      tasks: [chatgpt],
      waitingRequests: [],
      liveWork: byTask(live(chatgpt, { operations: [running(shopping)] })),
      profileIds: new Set(["travel"]),
    });
    expect(result.agents[0]).toMatchObject({ places: [], watchUnavailable: true, action: null });
    expect(connectedAgentNowRow(result.agents[0]!).primaryAction).toBeNull();
  });

  it("reads only its own session's record, and never an ended one", () => {
    const stale = live(chatgpt, { sessionId: "ags_00000000-0000-4000-8000-0000000000ff" as never });
    expect(view([chatgpt], [], byTask(stale)).agents[0]?.state).toBe("quiet");
    const ended = live(chatgpt, { ended: true });
    expect(view([chatgpt], [], byTask(ended)).agents[0]?.state).toBe("quiet");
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

  it("ignores idle, ended, stopped and disconnected sessions", () => {
    const busy = { status: "running" as const };
    const ended = {
      ...chatgpt,
      externalWork: {
        ...chatgpt.externalWork!,
        status: "ended" as const,
        endReason: "idle" as const,
      },
    };
    expect(
      view([
        { ...chatgpt, status: "idle" },
        ended,
        { ...task("stopped"), ...busy },
        { ...task("ended"), ...busy },
      ]),
    ).toEqual({ headline: null, headlineParts: [], detailParts: [], agents: [] });
  });

  it("keeps self-declared names distinct and needs no place to show the line", () => {
    const result = view([grok], [], byTask(live(grok, { lastTarget: undefined })));
    expect(result.headline).toBe("“Grok” is working");
    expect(plainSentence(result.detailParts, { quoteNames: false })).toBe("Working");
  });
});

describe("headline counts distinct connections", () => {
  const anotherSession = {
    ...grok,
    externalWork: { ...grok.externalWork!, connection: chatgpt.externalWork!.connection },
  };

  it("names both places across one agent's two working sessions", () => {
    const result = view(
      [chatgpt, anotherSession],
      [],
      byTask(live(chatgpt), live(anotherSession, { lastTarget: place("Work") })),
    );
    expect(result.headline).toBe("ChatGPT is working in 2 places");
    expect(result.agents).toHaveLength(2);
  });

  it("counts an agent with a waiting session only in needs you", () => {
    const result = view([chatgpt, { ...anotherSession, status: "waiting" }]);
    expect(result.headline).toBe("ChatGPT needs you");
    expect(result.agents).toHaveLength(2);
  });

  it("counts two agents across three working sessions", () => {
    expect(view([chatgpt, anotherSession, claudeWorking]).headline).toBe("2 agents working");
  });

  it("leaves a quiet agent out of the count, and lists it last", () => {
    const result = view(
      [chatgpt, claudeWorking],
      [],
      byTask(live(chatgpt), live(claudeWorking, { acting: false })),
    );
    expect(result.headline).toBe("ChatGPT is working in Shopping");
    expect(result.agents.map(({ state }) => state)).toEqual(["working", "quiet"]);
  });
});

describe("connectedAgentsSidebar (unified 3-primitive model)", () => {
  it("groups needs-you, live holds, and witnessed MCP activity per connection and suppresses duplicates", () => {
    const t3Id = "mcn_00000000-0000-4000-8000-000000000099";
    const chatgptThreadId = ThreadIdSchema.parse(chatgpt.id);
    const grokThreadId = ThreadIdSchema.parse(grok.id);
    const work = view([chatgpt, claude], [request], byTask(live(chatgpt)));
    const sidebar = connectedAgentsSidebar({
      work,
      activity: {
        // Duplicate activity on chatgpt's active direct-work thread is suppressed while hold is live.
        [chatgpt.externalWork!.connection.id]: {
          connectionId: chatgpt.externalWork!.connection.id,
          agent: { id: chatgpt.externalWork!.connection.id, label: "ChatGPT", clientName: "ChatGPT" },
          items: [
            {
              key: `direct:${chatgptThreadId}`,
              tool: "browser_use",
              summary: "Used browser",
              inFlight: true,
              lastActivityAt: at,
              destination: { kind: "task", threadId: chatgptThreadId },
            },
          ],
        },
        // External orchestrator steering a task without any direct-work session.
        [t3Id]: {
          connectionId: t3Id,
          agent: { id: t3Id, label: "T3 Code", clientName: "T3 Code" },
          items: [
            {
              key: `task:${grokThreadId}`,
              tool: "opensteer_task_send",
              summary: "Steered “Send 50 NYC LinkedIn invites”",
              liveSummary: "Steering “Send 50 NYC LinkedIn invites”",
              inFlight: true,
              lastActivityAt: at,
              destination: { kind: "task", threadId: grokThreadId },
            },
          ],
        },
      },
    });

    // Claude (needs-you) first, then live agents (ChatGPT + T3 Code).
    expect(sidebar.groups.map((g) => g.agent.name)).toEqual(["Claude", "ChatGPT", "T3 Code"]);
    expect(sidebar.needsYouCount).toBe(1);
    expect(sidebar.liveCount).toBe(2);
    expect(sidebar.hasStoppable).toBe(true);
    expect(sidebar.onlyRecent).toBe(false);
    // ChatGPT has only its live hold row (duplicate direct activity suppressed).
    expect(sidebar.groups[1]?.rows.map((r) => r.kind)).toEqual(["hold"]);
    // T3 Code has its live steering activity row.
    expect(sidebar.groups[2]?.rows[0]).toMatchObject({
      kind: "activity",
      live: true,
      text: "Steering “Send 50 NYC LinkedIn invites”",
      destination: { kind: "task", threadId: grokThreadId },
    });
  });

  it("hides dismissed calm recent items until newer activity arrives", () => {
    const t3Id = "mcn_00000000-0000-4000-8000-000000000099";
    const grokThreadId = ThreadIdSchema.parse(grok.id);
    const emptyWork = view([]);
    const calmNotice: ConnectedAgentActivity = {
      connectionId: t3Id,
      agent: { id: t3Id, label: "T3 Code", clientName: "T3 Code" },
      items: [
        {
          key: `task:${grokThreadId}`,
          tool: "opensteer_task_read",
          summary: "Read “Sync YC CRM lead notes”",
          inFlight: false,
          lastActivityAt: "2026-11-20T11:55:00.000Z",
          destination: { kind: "task", threadId: grokThreadId },
        },
      ],
    };
    const beforeDismiss = connectedAgentsSidebar({
      work: emptyWork,
      activity: { [t3Id]: calmNotice },
    });
    expect(beforeDismiss.onlyRecent).toBe(true);
    expect(beforeDismiss.hasStoppable).toBe(false);
    expect(beforeDismiss.groups).toHaveLength(1);

    const dismissed = connectedAgentsSidebar({
      work: emptyWork,
      activity: { [t3Id]: calmNotice },
      dismissedBefore: { [t3Id]: "2026-11-20T11:55:00.000Z" },
    });
    expect(dismissed.groups).toEqual([]);

    const newer = connectedAgentsSidebar({
      work: emptyWork,
      activity: {
        [t3Id]: {
          ...calmNotice,
          items: [{ ...calmNotice.items[0]!, lastActivityAt: "2026-11-20T11:56:00.000Z" }],
        },
      },
      dismissedBefore: { [t3Id]: "2026-11-20T11:55:00.000Z" },
    });
    expect(newer.groups).toHaveLength(1);
  });

  it("maps verified directory ids to provider logos, suppresses first-call direct duplicates, and formats relative timestamps", () => {
    const t3Id = "mcn_00000000-0000-4000-8000-000000000077";
    const grokThreadId = ThreadIdSchema.parse(grok.id);
    const work = view([chatgpt], [], byTask(live(chatgpt)));
    const sidebar = connectedAgentsSidebar({
      work,
      now: new Date("2026-11-20T11:57:00.000Z"),
      activity: {
        // First-ever browser_use before taskId is known (destination.kind === "agent"): suppressed while hold is live.
        [chatgpt.externalWork!.connection.id]: {
          connectionId: chatgpt.externalWork!.connection.id,
          agent: {
            id: chatgpt.externalWork!.connection.id,
            label: "ChatGPT",
            clientName: "ChatGPT",
            verificationStatus: "verified",
            verifiedProviderId: "chatgpt",
          },
          items: [
            {
              key: "direct:browser",
              tool: "browser_use",
              summary: "Used browser",
              liveSummary: "Using browser",
              inFlight: true,
              lastActivityAt: "2026-11-20T11:57:00.000Z",
              destination: { kind: "agent", connectionId: chatgpt.externalWork!.connection.id },
            },
          ],
        },
        // Verified agent with only witnessed MCP activity resolves directory id ("chatgpt") to logo key ("openai").
        [t3Id]: {
          connectionId: t3Id,
          agent: {
            id: t3Id,
            label: "ChatGPT",
            clientName: "ChatGPT",
            verificationStatus: "verified",
            verifiedProviderId: "chatgpt",
          },
          items: [
            {
              key: `task:${grokThreadId}`,
              tool: "opensteer_task_read",
              summary: "Read “Sync YC CRM lead notes”",
              inFlight: false,
              lastActivityAt: "2026-11-20T11:55:00.000Z",
              destination: { kind: "task", threadId: grokThreadId },
            },
          ],
        },
      },
    });
    expect(sidebar.groups[0]?.rows.map((r) => r.kind)).toEqual(["hold"]);
    expect(sidebar.groups[1]?.agent.providerId).toBe("openai");
    expect(sidebar.groups[1]?.rows[0]).toMatchObject({
      kind: "activity",
      live: false,
      timeLabel: "2m",
    });
  });
});
