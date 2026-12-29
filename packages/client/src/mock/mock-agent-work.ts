import {
  AgentLiveSchema,
  agentReasonLine,
  TabIdSchema,
  type AgentCommandActivity,
  AgentOperationIdSchema,
  DeviceIdSchema,
  RequestIdSchema,
  RequestSchema,
  type AgentConnectionId,
  type AgentLive,
  type AgentOperationTarget,
  type AgentOperationView,
  type Request,
} from "@opensteer/core";
import type { AgentConnection } from "@opensteer/protocol";
import { mockConnectionId } from "./mock-connected-agents.js";

/**
 * Connected agents at work through this Home (`?mock-agent-work`), each its own entity: Claude
 * at work in a tab, Grok waiting on the person's answer, Errand stopped by the person, ChatGPT
 * quiet with only its history. `?mock-agent-work=long` gives the ask long names and no reason.
 */
export const mockAgentWorkAgents = {
  /** Claude: acting now in "mock-tab-1-0". */
  working: mockConnectionId(2),
  /** Grok: its operation waits on the person (`mockAgentOperationRequestId`). */
  waiting: mockConnectionId(1),
  /** Errand: the person stopped it. */
  stopped: mockConnectionId(6),
  /** ChatGPT: its history only (in the live scenes, the agent shopping in a tab). */
  quiet: mockConnectionId(8),
  /** Shop helper: disconnected, its history kept. */
  ended: mockConnectionId(4),
} as const;
export const mockAgentOperationRequestId = RequestIdSchema.parse(
  "req_00000000-0000-4000-8000-0000000000b1",
);
/** What the working agent asked with `ask_person`, with `question: true`. */
export const mockAgentQuestionRequestId = RequestIdSchema.parse(
  "req_00000000-0000-4000-8000-0000000000b2",
);
/** The preview Home process: one epoch while the preview runs. */
export const mockAgentLiveEpoch = "6f1c2a4e-3b5d-4c7e-9f80-1a2b3c4d5e6f";
const studioMac = {
  id: DeviceIdSchema.parse("rnr_00000000-0000-4000-8000-0000000000c1"),
  name: "Studio Mac",
};

/** The sample browsers, by the ids the sample Home lists them under (`mock-places`). */
const profileIds: Readonly<Record<string, string>> = {
  Personal: "bpr_00000000-0000-4000-8000-000000000001",
  Work: "bpr_00000000-0000-4000-8000-000000000002",
  Shopping: "bpr_00000000-0000-4000-8000-000000000003",
  Travel: "bpr_00000000-0000-4000-8000-000000000005",
};
function profile(name: string): AgentOperationTarget {
  return {
    grant: { kind: "browser-profile", profileId: profileIds[name] ?? profileIds.Shopping! },
    name,
    device: studioMac,
  };
}

function connectionOf(
  connections: readonly AgentConnection[],
  id: AgentConnectionId,
): AgentConnection {
  const found = connections.find((connection) => connection.id === id);
  if (!found) throw new Error(`No mock connection ${id}.`);
  return found;
}

export const mockAgentWorkLiveScenes = [
  "one",
  "same-place",
  // As "one", on a Home reached as a Cloud Computer: the agent's tab is in that computer's own
  // pooled browser, the shape tester run 12 found Watch missing.
  "cloud-tab",
  // As "one", the agent holding two tabs: an earlier one, and the one its call works in now
  // (tester run 15, trials 2, 4, 6 and 7).
  "two-tabs",
  // As "one", the agent's tab reaching this client a moment after load: its call started on a
  // tab an earlier call opened, and the row naming it is on its way (run 15, trial 5).
  "late-tab",
  "cold-tab",
  "three",
  "asking",
  "long-panel",
  "long-one",
  "long-place",
  "history",
  "one-history",
] as const;
export type MockAgentWorkLiveScene = (typeof mockAgentWorkLiveScenes)[number];

/** A tab an agent holds, and since when its work took it up. */
export interface MockAgentTab {
  readonly connectionId: AgentConnectionId;
  readonly since: string;
}

export interface MockAgentWork {
  readonly commands: readonly AgentCommandActivity[];
  /** Every agent's operations, each by the connection that ran it. */
  readonly operations: readonly {
    readonly connectionId: AgentConnectionId;
    readonly operation: AgentOperationView;
  }[];
  /** The agents' pending asks: each names its connection and no task. */
  readonly requests: readonly Request[];
  /** What the Home says each agent with open work is doing now. */
  readonly live: Readonly<Record<string, AgentLive>>;
  /** When the person stopped each stopped agent. */
  readonly stopped: Readonly<Record<string, string>>;
  /** The tabs the agents hold, by tab. */
  readonly tabs: Readonly<Record<string, MockAgentTab>>;
  /** A tab an agent takes a moment after load (`late-tab`). */
  readonly lateTab: { readonly tabId: string; readonly connectionId: AgentConnectionId } | null;
  /** Names an agent goes by in this scene (`long-panel`, `long-one`). */
  readonly labels: Readonly<Record<string, string>>;
}

export function mockAgentWork(input: {
  readonly now: Date;
  readonly userId: string;
  readonly connections: readonly AgentConnection[];
  /** Long profile, device, tab and task names, and a Request without the agent's reason. */
  readonly long?: boolean;
  readonly livePanel?: MockAgentWorkLiveScene;
  /**
   * The working agent also asks the person to sign in, as the Home words `ask_person`:
   * the agent's own choices on the Request, and no direct operation in its parts.
   */
  readonly question?: boolean;
  /** The labels the agent offered on that question; Done and Unable to do it when absent. */
  readonly questionChoices?: readonly string[];
}): MockAgentWork {
  const at = (minutesAgo: number) =>
    new Date(input.now.getTime() - minutesAgo * 60_000).toISOString();
  let ops = 0;
  const op = (
    patch: Partial<AgentOperationView> & Pick<AgentOperationView, "tool" | "target">,
    minutesAgo: number,
  ): AgentOperationView => {
    ops += 1;
    return {
      id: AgentOperationIdSchema.parse(
        `aop_00000000-0000-4000-8000-0000000001${String(ops).padStart(2, "0")}`,
      ),
      mode: "approval-required",
      effect: "write",
      state: "completed",
      decision: { by: "person", requestId: mockAgentOperationRequestId },
      outcome: "completed",
      requestId: null,
      createdAt: at(minutesAgo),
      handedOffAt: at(minutesAgo),
      completedAt: at(minutesAgo - 0.2),
      ...patch,
    };
  };
  const agents = mockAgentWorkAgents;
  const claude = connectionOf(input.connections, agents.working);
  const lisbon = profile("Travel");
  const livePanel = input.livePanel;
  const samePlace = livePanel === "same-place";
  const liveWaiting = livePanel === "asking";
  const longPanel = livePanel === "long-panel";
  const longSolo = livePanel === "long-one";
  const longSoloPlace = livePanel === "long-place";
  const history = livePanel === "history" || livePanel === "one-history";
  const liveShopping = livePanel !== undefined && livePanel !== "history";
  const solo =
    livePanel === "one" ||
    livePanel === "cloud-tab" ||
    livePanel === "two-tabs" ||
    livePanel === "late-tab" ||
    livePanel === "cold-tab" ||
    longSolo ||
    longSoloPlace ||
    history;
  const longPlace = "Household shopping and weekly groceries shared with family";
  const shopping = input.long
    ? "Household shopping and weekly groceries (shared with family)"
    : "Shopping";
  // In the live scenes Grok works and Claude asks (`asking`); otherwise the reverse.
  const workingAgent = liveWaiting ? agents.waiting : agents.working;
  const askingAgent = liveWaiting ? agents.working : agents.waiting;
  const askedPlace = liveWaiting ? lisbon : profile(shopping);

  const byAgent = new Map<AgentConnectionId, AgentOperationView[]>();
  const add = (connectionId: AgentConnectionId, ...operations: AgentOperationView[]) =>
    byAgent.set(connectionId, [...(byAgent.get(connectionId) ?? []), ...operations]);
  const pendingAsk = (target: AgentOperationTarget, minutesAgo: number) =>
    op(
      {
        id: AgentOperationIdSchema.parse("aop_00000000-0000-4000-8000-000000000107"),
        tool: "browser_use",
        target,
        decision: null,
        outcome: null,
        state: "pending",
        requestId: mockAgentOperationRequestId,
        handedOffAt: null,
        completedAt: null,
      },
      minutesAgo,
    );

  const page = (id: string, title: string) => ({
    tabId: TabIdSchema.parse(id),
    title,
    site: "example.test",
  });
  const notes = page("tab_notes", "Pickup notes");
  // What each agent did, as `connections.activity` reads it.
  if (!livePanel) {
    add(
      agents.working,
      op(
        { tool: "tab_list", target: lisbon, effect: "read", decision: { by: "structural-read" } },
        12,
      ),
      op(
        {
          tool: "tab_open",
          target: lisbon,
          page: notes,
          mode: "full-access",
          decision: { by: "full-access" },
        },
        11,
      ),
      op(
        {
          tool: "browser_use",
          target: lisbon,
          page: notes,
          agentReason: "Check the pickup time",
          canReadCalls: true,
          failure: { from: "work", words: "No time was listed." },
          mode: "auto",
          decision: { by: "person", requestId: mockAgentOperationRequestId },
          outcome: "failed",
          state: "failed",
        },
        6,
      ),
      op(
        {
          tool: "browser_use",
          target: lisbon,
          page: page("tab_orders", "Orders"),
          canReadCalls: true,
          ending: "contact-lost",
          mode: "full-access",
          decision: { by: "full-access" },
          outcome: "unknown",
          state: "unknown",
          completedAt: null,
        },
        3,
      ),
      op(
        {
          tool: "browser_use",
          target: lisbon,
          agentReason: "Check the opening times",
          mode: "full-access",
          decision: { by: "full-access" },
          outcome: null,
          state: "handed-off",
          completedAt: null,
        },
        0.5,
      ),
    );
    add(
      agents.waiting,
      op(
        {
          tool: "tab_list",
          target: profile(shopping),
          effect: "read",
          decision: { by: "structural-read" },
        },
        4,
      ),
      pendingAsk(profile(shopping), 1),
    );
  }
  if (!history)
    add(
      agents.stopped,
      op(
        {
          tool: "browser_use",
          target: profile("Personal"),
          page: page("tab_calendar", "Calendar"),
          state: "unknown",
          outcome: "unknown",
          ending: "stopped",
          canReadCalls: true,
        },
        90,
      ),
      op(
        {
          tool: "browser_use",
          target: profile("Personal"),
          decision: { by: "refused", reason: "person", message: "You didn’t allow it." },
          outcome: "refused",
          state: "refused",
          handedOffAt: null,
        },
        88,
      ),
    );
  add(
    agents.ended,
    op(
      {
        tool: "browser_use",
        target: profile("Shopping"),
        mode: "full-access",
        decision: { by: "full-access" },
        outcome: "unknown",
        state: "unknown",
        completedAt: null,
      },
      45,
    ),
  );
  const shopperPlace = profile(longSoloPlace ? longPlace : "Shopping");
  if (liveShopping) {
    add(
      agents.quiet,
      op(
        {
          tool: "tab_open",
          target: shopperPlace,
          mode: "full-access",
          decision: { by: "full-access" },
        },
        2,
      ),
      op(
        {
          tool: "browser_use",
          target: shopperPlace,
          state: "handed-off",
          outcome: null,
          completedAt: null,
        },
        0.5,
      ),
    );
    if (!solo) {
      add(
        workingAgent,
        op(
          {
            tool: liveWaiting ? "tab_open" : "tab_list",
            target: samePlace ? profile(shopping) : liveWaiting ? profile("Work") : lisbon,
          },
          1,
        ),
      );
      const otherPlace = liveWaiting ? lisbon : profile(longPanel ? longPlace : "Work");
      add(
        askingAgent,
        ...(liveWaiting
          ? [
              op(
                {
                  tool: "tab_list",
                  target: otherPlace,
                  effect: "read",
                  decision: { by: "structural-read" },
                },
                2,
              ),
              pendingAsk(otherPlace, 1),
            ]
          : [op({ tool: "tab_open", target: otherPlace }, 2)]),
      );
    }
  }
  if (history) {
    const today = new Date(input.now);
    today.setHours(0, 0, 0, 0);
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 11);
    const todayAge = (input.now.getTime() - today.getTime()) / 120_000;
    const yesterdayAge = (input.now.getTime() - yesterday.getTime()) / 60_000;
    const travel = profile("Travel");
    const work = profile("Work");
    add(
      agents.quiet,
      op({ tool: "tab_list", target: travel }, yesterdayAge + 30),
      op({ tool: "tab_open", target: work }, yesterdayAge + 25),
      op({ tool: "tab_close", target: work }, yesterdayAge + 20),
      op({ tool: "tab_list", target: travel }, yesterdayAge),
      op({ tool: "tab_open", target: profile("Shopping") }, todayAge),
    );
  }

  // What each agent with open work is doing now, and where: an agent waiting on the person
  // runs nothing; one at work runs its handed-off operations.
  const live: Record<string, AgentLive> = {};
  const tabs: Record<string, MockAgentTab> = {};
  const hold = (tabId: string, connectionId: AgentConnectionId, since = at(0)) => {
    tabs[tabId] = { connectionId, since };
  };
  const setLive = (connectionId: AgentConnectionId, tabId: string | null, acting: boolean) => {
    const operations = byAgent.get(connectionId) ?? [];
    const latest = operations.at(-1);
    live[connectionId] = AgentLiveSchema.parse({
      connectionId,
      activity: operations.length,
      epoch: mockAgentLiveEpoch,
      acting,
      operations: acting
        ? operations
            .filter(({ outcome, state }) => outcome === null && state === "handed-off")
            .map(({ id, tool, target, handedOffAt, createdAt, agentReason }, i, all) => ({
              ...(agentReason && i === all.length - 1
                ? { agentReason: agentReasonLine(agentReason) }
                : {}),
              id,
              tool,
              target,
              since: handedOffAt ?? createdAt,
            }))
        : [],
      connections: 0,
      lastActivityAt: latest
        ? (latest.completedAt ?? latest.handedOffAt ?? latest.createdAt)
        : at(0),
      place: tabId ? { kind: "tab", tabId } : null,
      ...(latest ? { lastTarget: latest.target } : {}),
    });
  };
  let lateTab: MockAgentWork["lateTab"] = null;
  if (!livePanel) {
    setLive(agents.working, "mock-tab-1-0", true);
    hold("mock-tab-1-0", agents.working);
    setLive(agents.waiting, "mock-tab-0-0", false);
    hold("mock-tab-0-0", agents.waiting, at(4));
  } else if (liveShopping) {
    const shopperTab = solo ? "mock-tab-1-0" : "mock-tab-1-1";
    setLive(agents.quiet, shopperTab, true);
    if (livePanel === "late-tab") lateTab = { tabId: shopperTab, connectionId: agents.quiet };
    else if (livePanel !== "cold-tab") hold(shopperTab, agents.quiet);
    if (livePanel === "two-tabs") hold("mock-tab-2-0", agents.quiet, at(1));
    if (!solo) {
      setLive(workingAgent, "mock-tab-1-0", true);
      hold("mock-tab-1-0", workingAgent);
      setLive(askingAgent, "mock-tab-0-0", !liveWaiting);
      hold("mock-tab-0-0", askingAgent, at(2));
    }
  }

  const stopped: Record<string, string> = history ? {} : { [agents.stopped]: at(85) };

  const calls =
    "const page = await tab('Shopping');\nawait page.click('Add to cart');\nawait page.click('Place order');";
  const asking = connectionOf(input.connections, askingAgent);
  const requestTarget = askedPlace;
  const request = RequestSchema.parse({
    agentOperation: {
      operationId: "aop_00000000-0000-4000-8000-000000000107",
      connectionId: asking.id,
      summary: `${requestTarget.name} · Studio Mac\n${asking.label} wants to run a script in ${requestTarget.name}.`,
      calls,
      agentReason: input.long ? null : "Buy the $12 phone case you asked for.",
      target: requestTarget,
      decisionFieldId: "operation-decision",
    },
    callId: `operation:aop_00000000-0000-4000-8000-000000000107:mock`,
    cancellationReason: null,
    createdAt: at(1),
    id: mockAgentOperationRequestId,
    kind: "person.question",
    mode: "durable",
    originatingOccurrenceId: null,
    originatingConnectionId: asking.id,
    originatingRunId: null,
    originatingThreadId: null,
    payload: { kind: "person.question" },
    presentation: {
      kind: "form",
      title: `Run a script in ${requestTarget.name}?`,
      detail: `${requestTarget.name} · Studio Mac\n${asking.label} wants to run a script in ${requestTarget.name}.\n\nWhat it will run:\n${calls}${input.long ? "" : "\n\nThe agent's own reason (its words, not checked): Buy the $12 phone case you asked for."}`,
      fields: [
        {
          id: "operation-decision",
          prompt: "Allow this once?",
          choices: [
            { label: "Allow once", value: "allow" },
            { label: "Don't allow", value: "deny" },
          ],
          custom: false,
          multiSelect: false,
          secret: false,
        },
      ],
    },
    requestedBy: input.userId,
    requiredActor: "requester",
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
  });
  const question = RequestSchema.parse({
    callId: "operation:aop_00000000-0000-4000-8000-000000000199",
    cancellationReason: null,
    createdAt: at(0.2),
    id: mockAgentQuestionRequestId,
    kind: "person.question",
    mode: "durable",
    originatingOccurrenceId: null,
    originatingConnectionId: claude.id,
    originatingRunId: null,
    originatingThreadId: null,
    payload: { kind: "person.question" },
    presentation: {
      kind: "form",
      title: `Connected agent ${claude.label} asks`,
      detail:
        "Enter passwords and codes only in the page.\n\nThe agent wrote:\n\n> Sign in to TAP Air Portugal\n> The site signed you out.",
      fields: [
        {
          id: "question_1",
          prompt: "Sign in to TAP Air Portugal in the Travel tab, then tap Done.",
          // As the Home writes ask_person: each label is its own value.
          choices: (input.questionChoices ?? ["Done", "Unable to do it"]).map((label) => ({
            label,
            value: label,
          })),
          custom: false,
          multiSelect: false,
          secret: false,
        },
      ],
    },
    requestedBy: input.userId,
    requiredActor: "requester",
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
  });
  return {
    commands: !livePanel
      ? [
          {
            id: "cmd_notes",
            type: "thread.start",
            sentence: "Started a task",
            task: { id: "thr_notes", title: "Write the pickup notes" },
            status: "done",
            outcome: null,
            requestId: null,
            createdAt: at(5),
          },
        ]
      : [],
    operations: [...byAgent].flatMap(([connectionId, operations]) =>
      operations.map((operation) => ({ connectionId, operation })),
    ),
    requests: [
      ...(!livePanel || liveWaiting ? [request] : []),
      ...(input.question ? [question] : []),
    ],
    live,
    stopped,
    tabs,
    lateTab,
    labels: longPanel
      ? { [agents.waiting]: "Grok research assistant for the entire household" }
      : longSolo
        ? { [agents.quiet]: "ChatGPT shopping assistant for the entire household" }
        : {},
  };
}
