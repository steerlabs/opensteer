import {
  idleTaskWork,
  agentGrantPluginTargetKey,
  type AgentLiveOperation,
  type AgentLiveWork,
  type AgentOperationTarget,
  type AgentOperationView,
  type ConnectedAgentActivity,
  type ConnectedAgentActivityAgent,
  type ConnectedAgentActivityDestination,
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
import { agentWho, directoryLogoFor } from "./agent-identity.js";
import { workSentence, workWords, type SafeWorkCopyValues } from "./agent-work-copy.js";
import type { ThreadSummary, WaitingRequestView } from "./client.js";
import { joinSentenceParts, named, plainSentence, type SentencePart } from "./sentence-parts.js";
import { formatRelativeTime } from "./thread-list-model.js";
import { requestsWaitingOn } from "./waiting-requests.js";
import { taskWorkView } from "./task-work-view.js";

/** A wire task row omits `work` while idle. */
export type ConnectedAgentNowTask = Pick<ThreadSummary, "id" | "status" | "externalWork"> & {
  readonly work?: ThreadSummary["work"] | undefined;
};

/**
 * Where a connected agent's open session stands, as far as the Home can prove it: `working` while
 * work of its runs on the Home (or ended moments ago), `needs-you` while it waits on the person,
 * `quiet` when its session is open but nothing of it runs. The agent's own thinking between calls
 * is never seen, so quiet is never called working.
 */
export type ConnectedAgentNowState = "working" | "needs-you" | "active" | "quiet";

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
    const taskWork = taskWorkView({ work: task.work ?? idleTaskWork });
    if (!waiting && !taskWork.outstanding && task.status !== "running" && task.status !== "waiting")
      continue;
    seen.add(work.sessionId);
    const live = sessionLiveWork(input.liveWork, task.id, work.sessionId);
    const exists = (target: AgentOperationTarget) =>
      target.grant.kind !== "browser-profile" ||
      !input.profileIds ||
      input.profileIds.has(target.grant.profileId);
    const state: ConnectedAgentNowState =
      waiting || task.status === "waiting"
        ? "needs-you"
        : sessionActing(live) || taskWork.tone === "working"
          ? "working"
          : taskWork.outstanding
            ? "active"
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
      : taskWork.line !== null
        ? [taskWork.line]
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
    (state === "needs-you" ? needsYou : state === "quiet" ? quiet : working).push(entry);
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

  const hasNeutralWork = working.some((sessions) =>
    sessions.every((entry) => entry.state === "active"),
  );
  if (working.length > 1)
    return hasNeutralWork
      ? [`${working.length} agents active`]
      : [workWords("now.workingCount", { count: working.length })];
  const sessions = working[0];
  const only = sessions?.[0];
  if (!only) return [];
  if (hasNeutralWork) return [connectedAgentNamePart(only.agent), " · Active"];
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
    : entry.state === "active"
      ? (entry.action ?? "Active")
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
      entry.state === "active" ? [] : entry.actionParts,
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

/** "Connected 2h ago", with the clock time when another of `group` connected the same while ago. */
function connectedSince(
  connectionId: string,
  group: ReadonlySet<string>,
  created: ReadonlyMap<string, string>,
  now: Date,
): string | null {
  const joined = created.get(connectionId);
  if (!joined) return null;
  const age = formatRelativeTime(joined, now);
  if (!age) return null;
  const sameAge = [...group].some((id) => {
    const other = created.get(id);
    return id !== connectionId && other && formatRelativeTime(other, now) === age;
  });
  const when = age === "now" ? "just now" : /^\d/u.test(age) ? `${age} ago` : age;
  return `Connected ${when}${sameAge ? ` · ${connectedClock.format(new Date(joined))}` : ""}`;
}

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
    const label = group ? connectedSince(connectionId, group, created, now) : null;
    if (label) labels.set(sessionId, label);
  }
  return labels;
}

/** Sidebar groups of different connections that read as the same agent, by connection id. */
export function matchingConnectedAgentGroups(
  groups: readonly Pick<ConnectedAgentSidebarGroup, "connectionId" | "agent">[],
) {
  const byName = new Map<string, Set<string>>();
  for (const { connectionId, agent } of groups) {
    const key = JSON.stringify([connectedAgentNamePart(agent)]);
    const same = byName.get(key);
    if (same) same.add(connectionId);
    else byName.set(key, new Set([connectionId]));
  }
  const matching = new Map<string, ReadonlySet<string>>();
  for (const same of byName.values())
    if (same.size > 1) for (const id of same) matching.set(id, same);
  return matching;
}

/** For each group whose agent reads the same as another's: when its connection was made. */
export function connectedAgentGroupDistinctions(
  matching: ReadonlyMap<string, ReadonlySet<string>>,
  connections: readonly { readonly id: string; readonly createdAt: string }[] | null,
  now = new Date(),
) {
  const created = new Map(connections?.map(({ id, createdAt }) => [id, createdAt]));
  const labels = new Map<string, string>();
  for (const [connectionId, group] of matching) {
    const label = connectedSince(connectionId, group, created, now);
    if (label) labels.set(connectionId, label);
  }
  return labels;
}

/**
 * The activity rows a phone lists under the sessions it lists itself (quiet ones included): a row
 * about a task one of those sessions already stands for is not listed twice. `opens` names the
 * task a tap opens; an activity about the agent alone opens nothing on the phone.
 */
export function phoneActivityRows(
  sidebar: Pick<ConnectedAgentsSidebarModel, "groups">,
  sessions: readonly Pick<ConnectedAgentNow, "threadId">[],
) {
  const listed = new Set(sessions.map(({ threadId }) => threadId));
  return sidebar.groups.flatMap((group) =>
    group.rows.flatMap((row) =>
      row.kind === "activity" &&
      !(row.destination.kind === "task" && listed.has(row.destination.threadId))
        ? [
            {
              group,
              row,
              opens: row.destination.kind === "task" ? row.destination.threadId : null,
            },
          ]
        : [],
    ),
  );
}

export type ConnectedAgentSidebarRow =
  | {
      readonly kind: "needs-you";
      readonly key: string;
      readonly entry: ConnectedAgentNow;
      readonly threadId: string;
      readonly sessionId: string;
      readonly text: string;
      readonly actionParts: readonly SentencePart[];
      readonly placeLines: readonly (readonly SentencePart[])[];
      readonly waiting: WaitingRequestView | null;
    }
  | {
      readonly kind: "hold";
      readonly key: string;
      readonly entry: ConnectedAgentNow;
      readonly threadId: string;
      readonly sessionId: string;
      readonly visual: boolean;
      readonly text: string;
      readonly actionParts: readonly SentencePart[];
      readonly places: readonly AgentOperationTarget[];
      readonly placeLines: readonly (readonly SentencePart[])[];
      readonly watchUnavailable: boolean;
    }
  | {
      readonly kind: "activity";
      readonly key: string;
      readonly tool: string;
      readonly live: boolean;
      readonly text: string;
      readonly timeLabel: string;
      readonly lastActivityAt: string;
      readonly destination: ConnectedAgentActivityDestination;
    };

export interface ConnectedAgentSidebarGroup {
  readonly connectionId: string;
  readonly agent: SessionAgent;
  readonly needsYouCount: number;
  readonly liveCount: number;
  readonly recentCount: number;
  readonly latestActivityAt: string | null;
  readonly rows: readonly ConnectedAgentSidebarRow[];
}

export interface ConnectedAgentsSidebarModel {
  readonly groups: readonly ConnectedAgentSidebarGroup[];
  readonly needsYouCount: number;
  readonly liveCount: number;
  readonly totalRowCount: number;
  readonly hasStoppable: boolean;
  readonly onlyRecent: boolean;
  readonly stoppableSessions: readonly ConnectedAgentNow[];
  readonly headline: string | null;
  readonly headlineParts: readonly SentencePart[];
}

function activityAgentToSessionAgent(agent: ConnectedAgentActivityAgent): SessionAgent {
  const name = agent.label.trim() || agent.clientName.trim() || "Connected agent";
  const verified = agent.verificationStatus === "verified";
  const who = agentWho({
    clientName: agent.clientName,
    redirect: null,
    ...(verified
      ? {
          identity: {
            evidenceKind: "verified",
            heading: name,
            detail: "",
            verified: true,
            selfAsserted: false,
            warning: "",
            origins: [],
          },
        }
      : {}),
    withdrawnAt: agent.verificationStatus === "withdrawn" ? "withdrawn" : null,
  });
  const providerId = verified
    ? (directoryLogoFor(agent.verifiedProviderId) ?? who.providerId)
    : null;
  return {
    name,
    initial: Array.from(name)[0]?.toUpperCase() ?? "A",
    providerId,
    who: providerId === who.providerId ? who : { ...who, providerId },
  };
}

/**
 * Unified 3-primitive sidebar model for connected agents:
 * 1. `needs-you` (human gate: Review / Stop)
 * 2. `hold` (live execution or held browser/device/plugin session: Watch if visual / Stop)
 * 3. `activity` (all other MCP calls & settled work: click row to open, no fake Stop)
 */
export function connectedAgentsSidebar(input: {
  readonly work: ReturnType<typeof connectedAgentsNow>;
  readonly activity?: Readonly<Record<string, ConnectedAgentActivity>> | undefined;
  readonly dismissedBefore?: Readonly<Record<string, string>> | undefined;
  readonly now?: Date | undefined;
}): ConnectedAgentsSidebarModel {
  const buckets = new Map<
    string,
    {
      agent: SessionAgent;
      needs: Extract<ConnectedAgentSidebarRow, { kind: "needs-you" }>[];
      holds: Extract<ConnectedAgentSidebarRow, { kind: "hold" }>[];
      activities: Extract<ConnectedAgentSidebarRow, { kind: "activity" }>[];
      activeTaskIds: Set<string>;
      latestActivityAt: string | null;
    }
  >();

  const ensure = (connectionId: string, agent: SessionAgent) => {
    let bucket = buckets.get(connectionId);
    if (!bucket) {
      bucket = {
        agent,
        needs: [],
        holds: [],
        activities: [],
        activeTaskIds: new Set(),
        latestActivityAt: null,
      };
      buckets.set(connectionId, bucket);
    }
    return bucket;
  };
  const bumpTime = (bucket: { latestActivityAt: string | null }, at: string | null) => {
    if (at && (!bucket.latestActivityAt || at > bucket.latestActivityAt)) {
      bucket.latestActivityAt = at;
    }
  };

  const stoppableSessions: ConnectedAgentNow[] = [];
  for (const entry of input.work.agents) {
    if (entry.state === "quiet") continue;
    const bucket = ensure(entry.connectionId, entry.agent);
    bucket.activeTaskIds.add(entry.threadId);
    bumpTime(bucket, entry.lastActivityAt);
    stoppableSessions.push(entry);
    const placeLines = entry.places.map((place) => agentPlaceParts(place));
    if (entry.state === "needs-you") {
      bucket.needs.push({
        kind: "needs-you",
        key: `session:${entry.sessionId}`,
        entry,
        threadId: entry.threadId,
        sessionId: entry.sessionId,
        text: entry.action ?? workWords("now.row.needsYou"),
        actionParts: entry.actionParts.length ? entry.actionParts : [workWords("now.row.needsYou")],
        placeLines,
        waiting: entry.waiting,
      });
    } else {
      const place = entry.places[0];
      const text =
        entry.action ??
        (place
          ? plainSentence(workSentence("now.in", { place: named(place.name) }))
          : workWords("now.row.working"));
      const actionParts = entry.actionParts.length
        ? entry.actionParts
        : place
          ? workSentence("now.in", { place: named(place.name) })
          : [workWords("now.row.working")];
      const visual =
        !entry.watchUnavailable &&
        (entry.places.length === 0 || entry.places.some(({ grant }) => grant.kind !== "plugin"));
      bucket.holds.push({
        kind: "hold",
        key: `session:${entry.sessionId}`,
        entry,
        threadId: entry.threadId,
        sessionId: entry.sessionId,
        visual,
        text,
        actionParts,
        places: entry.places,
        placeLines,
        watchUnavailable: entry.watchUnavailable === true,
      });
    }
  }

  for (const notice of Object.values(input.activity ?? {})) {
    if (notice.cleared || !notice.items.length) continue;
    const dismissedAt = input.dismissedBefore?.[notice.connectionId];
    const existingBucket = buckets.get(notice.connectionId);
    const agent = existingBucket?.agent ?? activityAgentToSessionAgent(notice.agent);
    for (const item of notice.items) {
      if (
        item.destination.kind === "task" &&
        existingBucket?.activeTaskIds.has(item.destination.threadId)
      ) {
        continue;
      }
      // Before a brand-new direct-work call returns its taskId, its live hold already represents it.
      if (
        item.inFlight &&
        item.key.startsWith("direct:") &&
        item.destination.kind === "agent" &&
        existingBucket &&
        (existingBucket.holds.length > 0 || existingBucket.needs.length > 0)
      ) {
        continue;
      }
      if (!item.inFlight && dismissedAt && item.lastActivityAt <= dismissedAt) {
        continue;
      }
      const bucket = ensure(notice.connectionId, agent);
      bumpTime(bucket, item.lastActivityAt);
      const formatted = formatRelativeTime(item.lastActivityAt, input.now ?? new Date());
      const timeLabel = item.inFlight
        ? "now"
        : formatted === "now" || !formatted
          ? "just now"
          : formatted;
      bucket.activities.push({
        kind: "activity",
        key: `act:${item.key}`,
        tool: item.tool,
        live: item.inFlight,
        text: item.inFlight && item.liveSummary ? item.liveSummary : item.summary,
        timeLabel,
        lastActivityAt: item.lastActivityAt,
        destination: item.destination,
      });
    }
  }

  const groups: ConnectedAgentSidebarGroup[] = [];
  for (const [connectionId, bucket] of buckets) {
    bucket.activities.sort((a, b) => {
      if (a.live !== b.live) return a.live ? -1 : 1;
      return b.lastActivityAt.localeCompare(a.lastActivityAt);
    });
    const rows: ConnectedAgentSidebarRow[] = [
      ...bucket.needs,
      ...bucket.holds,
      ...bucket.activities,
    ];
    if (!rows.length) continue;
    const liveActivityCount = bucket.activities.filter((item) => item.live).length;
    groups.push({
      connectionId,
      agent: bucket.agent,
      needsYouCount: bucket.needs.length,
      liveCount: bucket.holds.length + liveActivityCount,
      recentCount: bucket.activities.length - liveActivityCount,
      latestActivityAt: bucket.latestActivityAt,
      rows,
    });
  }

  groups.sort((a, b) => {
    if (a.needsYouCount > 0 !== b.needsYouCount > 0) return a.needsYouCount > 0 ? -1 : 1;
    if (a.liveCount > 0 !== b.liveCount > 0) return a.liveCount > 0 ? -1 : 1;
    return (b.latestActivityAt ?? "").localeCompare(a.latestActivityAt ?? "");
  });

  const needsYouCount = groups.reduce((sum, g) => sum + g.needsYouCount, 0);
  const liveCount = groups.reduce((sum, g) => sum + g.liveCount, 0);
  const totalRowCount = groups.reduce((sum, g) => sum + g.rows.length, 0);
  const hasStoppable = stoppableSessions.length > 0;
  const onlyRecent = groups.length > 0 && needsYouCount === 0 && liveCount === 0;

  // Only what runs now, or waits on the person, is called active; a call that returned is past.
  let headlineParts: readonly SentencePart[] = input.work.headlineParts;
  if (!headlineParts.length && groups.length > 0) {
    const active = groups.filter((group) => group.needsYouCount + group.liveCount > 0);
    if (active.length > 1) headlineParts = [`${active.length} agents active`];
    else if (active.length === 1) {
      const only = active[0]!;
      const now = only.needsYouCount + only.liveCount;
      const first = only.rows.find((row) => row.kind !== "activity" || row.live)!;
      headlineParts = [
        connectedAgentNamePart(only.agent),
        " · ",
        now > 1 ? `Active in ${now} places` : first.text,
      ];
    } else if (groups.length === 1) {
      const only = groups[0]!;
      headlineParts = [connectedAgentNamePart(only.agent), " · ", only.rows[0]!.text];
    } else headlineParts = [`${groups.length} recent agents`];
  }

  return {
    groups,
    needsYouCount,
    liveCount,
    totalRowCount,
    hasStoppable,
    onlyRecent,
    stoppableSessions,
    headline: headlineParts.length ? plainSentence(headlineParts) : null,
    headlineParts,
  };
}
