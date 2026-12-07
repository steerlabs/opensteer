import {
  idleTaskWork,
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
import { workSentence, workWords } from "./agent-work-copy.js";
import type { ThreadSummary, WaitingRequestView } from "./client.js";
import { joinSentenceParts, named, plainSentence, type SentencePart } from "./sentence-parts.js";
import { requestsWaitingOn } from "./waiting-requests.js";
import { taskWorkView } from "./task-work-view.js";

/** A wire task row omits `work` while idle. */
type ConnectedAgentNowTask = Pick<ThreadSummary, "id" | "status" | "externalWork"> & {
  readonly work?: ThreadSummary["work"] | undefined;
};

/**
 * Where a connected agent's open session stands, as far as the Home can prove it: `working` while
 * work of its runs on the Home (or ended moments ago), `needs-you` while it waits on the person,
 * `quiet` when its session is open but nothing of it runs. The agent's own thinking between calls
 * is never seen, so quiet is never called working.
 */
type ConnectedAgentNowState = "working" | "needs-you" | "active" | "quiet";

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

  return { agents: [...needsYou, ...working, ...quiet] };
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

/** A clock time, not "40s ago": nothing has to tick, and a phone's own clock never skews it. */
const lastActiveClock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** A quiet session's line: where it last worked and when, as far as this Home saw. */
function connectedAgentQuietParts(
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
