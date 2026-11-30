import {
  agentGrantPluginTargetKey,
  type AgentLiveOperation,
  type AgentLiveWork,
  type AgentOperationTarget,
  type AgentOperationView,
} from "@opensteer/core";
import {
  agentPlaceParts,
  connectedAgentNamePart,
  needsYouAgentRequest,
  operationRequestView,
  sessionQuestions,
  sessionSlotFromHome,
  sessionTaskView,
  sessionAgent,
  type SessionAgent,
} from "./agent-work.js";
import { liveTargets, sessionActing, sessionLiveWork } from "./agent-live.js";
import { workSentence, workWords, type SafeWorkCopyValues } from "./agent-work-copy.js";
import type { ThreadSummary, WaitingRequestView } from "./client.js";
import { joinSentenceParts, named, plainSentence, type SentencePart } from "./sentence-parts.js";
import { formatRelativeTime } from "./thread-list-model.js";
import { requestsWaitingOn } from "./waiting-requests.js";

export type ConnectedAgentNowTask = Pick<ThreadSummary, "id" | "status" | "externalWork">;

/**
 * Where a connected agent's open session stands, as far as the Home can prove it: `working` while
 * work of its runs on the Home (or ended moments ago), `needs-you` while it waits on the person,
 * `quiet` when its session is open but nothing of it runs. The agent's own thinking between calls
 * is never seen, so quiet is never called working.
 */
export type ConnectedAgentNowState = "working" | "needs-you" | "quiet";

export interface ConnectedAgentNow {
  readonly agent: SessionAgent;
  readonly connectionId: string;
  readonly threadId: string;
  readonly sessionId: string;
  readonly state: ConnectedAgentNowState;
  /** Where it works now, or, quiet, where it last worked. */
  readonly places: readonly AgentOperationTarget[];
  /** What it is doing now, or the question it asks; null when neither is known. */
  readonly action: string | null;
  readonly actionParts: readonly SentencePart[];
  readonly watchUnavailable?: boolean;
  readonly waiting: WaitingRequestView | null;
  /** When the Home last saw it work; null when this Home has not seen it work since it started. */
  readonly lastActivityAt: string | null;
}

export function connectedAgentsNow(input: {
  readonly tasks: readonly ConnectedAgentNowTask[];
  readonly waitingRequests: readonly WaitingRequestView[];
  /** What the Home says each task's session is doing now (`HostSnapshot.agentLiveWork`). */
  readonly liveWork?: Readonly<Record<string, AgentLiveWork>> | undefined;
  /** Once read, the profile inventory is authority on which browser targets still exist. */
  readonly profileIds?: ReadonlySet<string> | undefined;
}): {
  /** Every open session, quiet ones included, needs-you first. */
  readonly agents: readonly ConnectedAgentNow[];
  /** About the sessions at work or waiting on the person; null when none is. */
  readonly headline: string | null;
  readonly headlineParts: readonly SentencePart[];
  /**
   * With one agent at work or waiting: the line under its name, which says what it does now.
   * Empty otherwise (the headline names how many).
   */
  readonly detailParts: readonly SentencePart[];
} {
  const seen = new Set<string>();
  const needsYou: ConnectedAgentNow[] = [];
  const working: ConnectedAgentNow[] = [];
  const quiet: ConnectedAgentNow[] = [];
  for (const task of input.tasks) {
    const work = task.externalWork;
    if (!work || work.status !== "active" || work.endReason || seen.has(work.sessionId)) continue;
    const waiting =
      requestsWaitingOn(input.waitingRequests, task.id).find(
        ({ request }) => request.originatingAgentSessionId === work.sessionId,
      ) ?? null;
    if (!waiting && task.status !== "running" && task.status !== "waiting") continue;
    seen.add(work.sessionId);
    const live = sessionLiveWork(input.liveWork, task.id, work.sessionId);
    const exists = (target: AgentOperationTarget) =>
      target.grant.kind !== "browser-profile" ||
      !input.profileIds ||
      input.profileIds.has(target.grant.profileId);
    const state: ConnectedAgentNowState =
      waiting || task.status === "waiting"
        ? "needs-you"
        : sessionActing(live)
          ? "working"
          : "quiet";
    // Running work includes each raw browser connection held open, by the target it controls.
    const newest = live?.operations?.at(-1);
    const asked = waiting?.request.agentOperation?.target;
    const wanted: readonly AgentOperationTarget[] =
      state === "needs-you" ? (asked ? [asked] : []) : liveTargets(live);
    const places = distinctAgentPlaces(wanted.filter(exists));
    const watchUnavailable = state !== "quiet" && wanted.length > 0 && places.length === 0;
    const question = waiting
      ? (needsYouAgentRequest(waiting.request, sessionSlotFromHome(work))?.question ??
        waiting.request.presentation.title)
      : null;
    const actionParts: readonly SentencePart[] = question
      ? [question]
      : state === "working" && !watchUnavailable
        ? liveActionParts(newest && exists(newest.target) ? newest : undefined)
        : [];
    const entry: ConnectedAgentNow = {
      agent: sessionAgent(work.connection),
      connectionId: work.connection.id,
      threadId: task.id,
      sessionId: work.sessionId,
      state,
      places,
      action: actionParts.length ? plainSentence(actionParts, { quoteNames: false }) : null,
      actionParts,
      waiting,
      lastActivityAt: live?.lastActivityAt ?? null,
      ...(watchUnavailable ? { watchUnavailable } : {}),
    };
    (state === "needs-you" ? needsYou : state === "working" ? working : quiet).push(entry);
  }

  const waitingConnections = new Map(needsYou.map((entry) => [entry.connectionId, entry]));
  const workingConnections = new Map<string, ConnectedAgentNow[]>();
  for (const entry of working) {
    if (waitingConnections.has(entry.connectionId)) continue;
    const sessions = workingConnections.get(entry.connectionId);
    if (sessions) sessions.push(entry);
    else workingConnections.set(entry.connectionId, [entry]);
  }
  const headlineParts = headlineFor(
    [...waitingConnections.values()],
    [...workingConnections.values()],
  );
  return {
    agents: [...needsYou, ...working, ...quiet],
    headline: headlineParts.length ? plainSentence(headlineParts) : null,
    headlineParts,
    detailParts: detailFor([...waitingConnections.values()], [...workingConnections.values()]),
  };
}

const nowTools = new Set([
  "tab_list",
  "tab_open",
  "tab_close",
  "browser_use",
  "browser_connect",
  "computer_use",
  "plugin_call",
]);

/**
 * What it is doing now: its newest running work, a held raw connection included ("Controlling
 * …", by the target that connection controls). Nothing when the Home names no running work.
 */
function liveActionParts(
  operation: Pick<AgentLiveOperation, "tool" | "target"> | undefined,
): readonly SentencePart[] {
  if (!operation) return [];
  const tool = nowTools.has(operation.tool) ? operation.tool : "other";
  return workSentence(`op.now.${tool}` as "op.now.other", {
    target: named(operation.target.name),
  });
}

/** The line under one agent's name: what it does now, else where, else that it works. */
function detailFor(
  needsYou: readonly ConnectedAgentNow[],
  working: readonly (readonly ConnectedAgentNow[])[],
): readonly SentencePart[] {
  if (needsYou.length + working.length !== 1) return [];
  if (needsYou.length) return [workWords("now.row.needsYou")];
  const sessions = working[0]!;
  const acting = sessions.find(({ actionParts }) => actionParts.length);
  if (sessions.length === 1 && acting) return acting.actionParts;
  const places = distinctAgentPlaces(sessions.flatMap((entry) => entry.places));
  if (places.length === 1) return workSentence("now.in", { place: named(places[0]!.name) });
  if (places.length > 1) return [workWords("now.inPlaces", { count: places.length })];
  return [workWords("now.row.working")];
}

/** A clock time, not "40s ago": nothing has to tick, and a phone's own clock never skews it. */
const lastActiveClock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** A quiet session's line: where it last worked and when, as far as this Home saw. */
export function connectedAgentQuietParts(
  entry: Pick<ConnectedAgentNow, "places" | "lastActivityAt">,
): readonly SentencePart[] {
  const place = entry.places[0];
  const time = entry.lastActivityAt ? lastActiveClock.format(new Date(entry.lastActivityAt)) : null;
  return joinSentenceParts(
    [
      place ? workSentence("now.lastIn", { place: named(place.name) }) : [],
      time ? [workWords("now.lastActive", { time })] : [],
    ],
    " · ",
  );
}

export function distinctAgentPlaces(
  targets: readonly AgentOperationTarget[],
): AgentOperationTarget[] {
  return [
    ...new Map(
      targets.map((target) => [
        JSON.stringify([placeResourceKey(target.grant), target.device?.id ?? null]),
        target,
      ]),
    ).values(),
  ];
}

function placeResourceKey(grant: AgentOperationTarget["grant"]): string {
  switch (grant.kind) {
    case "browser-profile":
      return `browser-profile:${grant.profileId}`;
    case "chrome-tabs":
      return `chrome-tabs:${grant.sourceId}`;
    case "computer-app":
      return `computer-app:${grant.approvalId}`;
    case "plugin":
      return `plugin:${agentGrantPluginTargetKey(grant.target)}`;
    case "device":
      return "device";
  }
}

function headlineFor(
  needsYou: readonly ConnectedAgentNow[],
  working: readonly (readonly ConnectedAgentNow[])[],
): readonly SentencePart[] {
  if (needsYou.length > 0) {
    const parts =
      needsYou.length === 1
        ? singleAgentHeadline("work.waiting", needsYou[0]!.agent)
        : [workWords("now.needsYouCount", { count: needsYou.length })];
    return working.length
      ? [...parts, workWords("now.alsoWorking", { count: working.length })]
      : parts;
  }

  if (working.length > 1) return [workWords("now.workingCount", { count: working.length })];
  const sessions = working[0];
  const only = sessions?.[0];
  if (!only) return [];
  const places = distinctAgentPlaces(sessions.flatMap((entry) => entry.places));
  if (places.length > 1)
    return singleAgentHeadline("now.workingInPlaces", only.agent, { count: places.length });
  if (places[0]) return singleAgentHeadline("now.workingIn", only.agent, { place: places[0].name });
  return singleAgentHeadline("work.working", only.agent);
}

/** Keep the name at its own boundary for the two-line sidebar, even when it is verified. */
function singleAgentHeadline(
  key: "work.waiting" | "work.working" | "now.workingInPlaces" | "now.workingIn",
  agent: SessionAgent,
  values?: SafeWorkCopyValues,
): readonly SentencePart[] {
  const [, ...detail] = workSentence(key, { agent: { name: agent.name } }, values);
  return [connectedAgentNamePart(agent), ...detail];
}

export function connectedAgentNowRow(
  entry: ConnectedAgentNow,
  sharedDeviceName?: string | null,
  distinction?: string,
) {
  const needsYou = entry.state === "needs-you";
  const quiet = entry.state === "quiet";
  // Quiet, its line says where it last worked and when, never that it works.
  const status = quiet
    ? plainSentence(connectedAgentQuietParts(entry), { quoteNames: false })
    : workWords(needsYou ? "now.row.needsYou" : "now.row.working");
  const placeLines = quiet
    ? []
    : entry.places.map((place) => agentPlaceParts(place, sharedDeviceName));
  return {
    nameParts: [connectedAgentNamePart(entry.agent)],
    placeLines,
    status,
    quiet,
    primaryAction: needsYou
      ? ("work.review" as const)
      : entry.watchUnavailable
        ? null
        : ("work.watch" as const),
    needsYou,
    detailParts: joinSentenceParts([
      [status],
      ...placeLines,
      entry.actionParts,
      distinction ? [distinction] : [],
    ]),
    request: entry.waiting?.request ?? null,
    requestId: entry.waiting?.request.id,
  };
}

export function connectedAgentNowSection(work: {
  readonly view: { readonly agents: readonly ConnectedAgentNow[] };
  readonly tasks: readonly ThreadSummary[];
  readonly activity: ReadonlyMap<string, readonly AgentOperationView[]> | undefined;
}) {
  return work.view.agents.flatMap((entry) => {
    const thread = work.tasks.find(({ id }) => id === entry.threadId);
    if (!thread) return [];
    const row = connectedAgentNowRow(entry);
    const slot = sessionSlotFromHome(
      thread.externalWork,
      work.activity?.get(thread.id)?.filter(({ sessionId }) => sessionId === entry.sessionId),
    );
    if (slot?.sessionId !== entry.sessionId) return [];
    const view = sessionTaskView({ thread, slot, acting: entry.state === "working" });
    if (!view) return [];
    const request = row.request;
    const operation = request ? operationRequestView({ request, session: slot }) : null;
    return [
      {
        entry,
        row,
        titleParts: [named(thread.title)],
        detailParts: joinSentenceParts([
          ...row.placeLines,
          row.needsYou || row.quiet ? [row.status] : [],
        ]),
        view,
        operation: request && operation ? { request, view: operation } : null,
        question: request ? sessionQuestions([request])[0] : undefined,
      },
    ];
  });
}

/** Matching rows from different connections need a visible way to tell them apart. */
export function matchingConnectedAgentRows(
  agents: readonly ConnectedAgentNow[],
  sharedDeviceName?: string | null,
) {
  const groups = new Map<string, ConnectedAgentNow[]>();
  for (const entry of agents) {
    const row = connectedAgentNowRow(entry, sharedDeviceName);
    const key = JSON.stringify([row.nameParts, entry.state, entry.action, row.placeLines]);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  const duplicates = new Map<string, ReadonlySet<string>>();
  for (const group of groups.values()) {
    const connections = new Set(group.map(({ connectionId }) => connectionId));
    if (connections.size > 1)
      for (const { sessionId } of group) duplicates.set(sessionId, connections);
  }
  return duplicates;
}

const connectedClock = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

export function connectedAgentRowDistinctions(
  agents: readonly ConnectedAgentNow[],
  matching: ReadonlyMap<string, ReadonlySet<string>>,
  connections: readonly { readonly id: string; readonly createdAt: string }[] | null,
  now = new Date(),
) {
  const created = new Map(connections?.map(({ id, createdAt }) => [id, createdAt]));
  const labels = new Map<string, string>();
  for (const { sessionId, connectionId } of agents) {
    const group = matching.get(sessionId);
    const joined = created.get(connectionId);
    if (!group || !joined) continue;
    const age = formatRelativeTime(joined, now);
    if (!age) continue;
    const sameAge = [...group].some((id) => {
      const other = created.get(id);
      return id !== connectionId && other && formatRelativeTime(other, now) === age;
    });
    const when = age === "now" ? "just now" : /^\d/u.test(age) ? `${age} ago` : age;
    labels.set(
      sessionId,
      `Connected ${when}${sameAge ? ` · ${connectedClock.format(new Date(joined))}` : ""}`,
    );
  }
  return labels;
}
