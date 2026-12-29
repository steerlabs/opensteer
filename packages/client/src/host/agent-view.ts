import type { AgentConnectionListing } from "@opensteer/protocol";
import { givenResources } from "@opensteer/core";
import type {
  AgentCommandActivity,
  AgentLive,
  AgentLivePlace,
  AgentOperationView,
} from "@opensteer/core";
import { agentDoing } from "./connected-agents-now.js";
import { agentActing } from "./agent-live.js";
import {
  agentRequestQuestion,
  connectedAgentNamePart,
  namedAgent,
  agentNamePart,
  type NamedAgent,
} from "./agent-work.js";
import { agentWords } from "./connected-agents-copy.js";
import { workSentence, workWords } from "./agent-work-copy.js";
import { workTrace, type WorkTraceStep, type WorkTraceStretch } from "./agent-work-trace.js";
import type { WaitingRequestView } from "./client.js";
import { earlierPage, type EarlierPage } from "./conversation-presentation.js";
import {
  broaderGrant,
  grantSummaryParts,
  type GrantNames,
  connectedAgentConnected,
  type ConnectedAgentPhase,
  type HeldConnection,
} from "./connected-agent-view.js";
import type { AgentHolding } from "./shared-list.js";
import { formatTimeAgo } from "./thread-list-model.js";
import { named, plainSentence, type SentencePart } from "./sentence-parts.js";

/** Count each kind granted, leaving out exceptions to wider grants. */
export function agentAccessLine(
  grant: HeldConnection["grant"],
  names: GrantNames,
): readonly SentencePart[] {
  if (grant.scope === "everything") return ["May use everything you allow"];
  const resources = givenResources(grant);
  const profiles = new Set<string>(
    resources.flatMap((r) => (r.kind === "browser-profile" ? [r.profileId] : [])),
  );
  const devices = new Set([
    ...resources.flatMap((r) =>
      r.kind === "device" || (r.kind === "device-thing" && !r.thing.startsWith("app:"))
        ? [r.deviceId]
        : [],
    ),
    ...(grant.files ?? []),
  ]);
  const held = (names.devices ?? []).filter((d) => devices.has(d.id));
  const browsers = names.profiles.filter((p) => profiles.has(p.id));
  const guests = resources.filter(
    (r) =>
      r.kind === "guest-browser" &&
      !resources.some((d) => d.kind === "device" && d.deviceId === r.deviceId),
  );
  const count = browsers.length + guests.length;
  const parts: SentencePart[][] = [];
  if (count > 1) parts.push([`${count} browsers`]);
  else if (browsers[0]) parts.push(["the browser “", named(browsers[0].name), "”"]);
  else if (guests.length) parts.push(["the guest browser"]);
  const other = resources.filter(
    (r) =>
      r.kind === "device-apps" ||
      (r.kind === "device" && !held.some((d) => d.id === r.deviceId)) ||
      (((r.kind === "device-thing" && r.thing.startsWith("app:")) || r.kind === "plugin") &&
        !broaderGrant(resources, r)),
  );
  for (const kind of ["computer", "phone"] as const) {
    const group = held.filter((d) => d.kind === kind);
    if (group.length)
      parts.push([
        group.length === 1
          ? other.length
            ? `1 ${kind}`
            : named(group[0]!.name)
          : `${group.length} ${kind}s`,
      ]);
  }
  for (const word of grantSummaryParts({ ...grant, resources: other, tasks: false }, names))
    parts.push([word]);
  if (grant.tasks && !parts.length) return ["May start tasks"];
  if (grant.tasks) parts.push(["start tasks"]);
  return parts.length
    ? [
        "May use ",
        ...parts.flatMap((p, i) => (i ? [i === parts.length - 1 ? " and " : ", ", ...p] : p)),
      ]
    : ["May use nothing yet"];
}

export function holdingCount(holdings: readonly AgentHolding[]) {
  return (["tab", "task"] as const)
    .flatMap((kind) => {
      const n = holdings.filter((h) => h.kind === kind).length;
      return n ? [`${n} ${kind}${n === 1 ? "" : "s"}`] : [];
    })
    .join(", ");
}

export function agentDockTime(status: Pick<AgentStatusLine, "tone" | "at">, now: Date) {
  const { at } = status;
  if (!at) return null;
  const time = formatTimeAgo(at, now, status.tone === "quiet" ? "on " : "");
  return time && status.tone === "quiet"
    ? workWords("work.worked", { time: time.replace(/^(\d+)m ago$/u, "$1 min ago") })
    : time;
}

export const holdingControl = (holding: AgentHolding) =>
  holding.kind === "tab" ? "Close" : "Stop";

/**
 * A connected agent's one view: everything it did through this Opensteer, oldest first, one day
 * after another, and at its foot how it stands now with Stop or Resume. The Home cannot tell
 * which of the agent's own conversations a call came from (one agent may run several at once),
 * so nothing here divides its work; it is one history, read from `connections.activity`.
 */

export interface AgentHistoryDay {
  readonly day: string;
  /** When its first entry happened: what `agentHistoryDayLabel` names. */
  readonly when: Date;
  readonly items: readonly WorkTraceStretch[];
}

function workEnded(step: WorkTraceStep) {
  return step.state === "done" || step.state === "failed" || step.state === "unknown";
}

export interface AgentHistory {
  readonly days: readonly AgentHistoryDay[];
  /** Earlier work the Home holds and this view has not read yet; null once all of it is here. */
  readonly more: EarlierPage | null;
  /** Its history has not been read yet. */
  readonly loading: boolean;
  /** Reading its history failed: said once, with Try again. */
  readonly failed: boolean;
  /** Reading an earlier page failed; what was read stays. */
  readonly moreFailed: boolean;
  /** Read, and it has never done anything here. */
  readonly empty: boolean;
  /** Its most recent work, excluding calls refused before they ran. */
  readonly latest: WorkTraceStep | null;
  readonly current?: WorkTraceStretch | undefined;
}

/** The pages of `connections.activity` read so far, newest first, as the Home lists them. */
export interface AgentActivityPage {
  readonly operations: readonly AgentOperationView[];
  readonly commands: readonly AgentCommandActivity[];
  readonly nextBefore: string | null;
}

const formatDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/**
 * A day's heading as of `now`: "Today", "Yesterday", or the date. Apart from the history, so the
 * clock moving renames the days and leaves every entry as it was.
 */
export function agentHistoryDayLabel(day: Pick<AgentHistoryDay, "when">, now: Date): string {
  const named = day.when.toDateString();
  if (named === now.toDateString()) return "Today";
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString();
  return named === yesterday ? "Yesterday" : formatDate.format(day.when);
}

/** The history from every page of `connections.activity` read so far, grouped by day. */
export function agentHistory(input: {
  readonly page: AgentActivityPage | null | undefined;
  readonly loadingMore: boolean;
  readonly failed: boolean;
  /** Maps each operation to how the person is shown it (a Mac app by its approved name). */
  readonly shown?: (operations: readonly AgentOperationView[]) => readonly AgentOperationView[];
  readonly sharedDeviceName?: string | null;
  readonly liveId?: string | undefined;
  /** The tasks it started that work now. */
  readonly tasks?: readonly { readonly id: string }[] | undefined;
}): AgentHistory {
  const { page } = input;
  const read = page?.operations ?? [];
  const operations = input.shown ? input.shown(read) : read;
  const events = [...operations, ...(page?.commands ?? [])].sort(
    (left, right) =>
      Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.id.localeCompare(right.id),
  );
  const working = new Set(
    input.tasks?.flatMap(({ id }) => {
      const last = events.findLast((event) => !("tool" in event) && event.task?.id === id);
      return last ? [last.id] : [];
    }),
  );

  const days: AgentHistoryDay[] = [];
  let latest: WorkTraceStep | null = null;
  let current: WorkTraceStretch | undefined;
  for (let i = 0; i < events.length;) {
    const when = new Date(events[i]!.createdAt);
    const day = when.toDateString();
    const start = i++;
    while (i < events.length && new Date(events[i]!.createdAt).toDateString() === day) i++;
    const trace = workTrace(events.slice(start, i), {
      sharedDeviceName: input.sharedDeviceName ?? null,
      liveId: input.liveId,
      working,
    });
    days.push({ day, when, items: trace.stretches });
    for (const row of trace.stretches) {
      for (const step of row.steps) {
        if (step.id === input.liveId && step.state === "active") current = row;
        if (workEnded(step) && (!latest || Date.parse(step.at) >= Date.parse(latest.at)))
          latest = step;
      }
    }
  }

  const more = page?.nextBefore
    ? earlierPage(
        workWords("work.earlierActivity"),
        input.loadingMore ? "loading" : input.failed ? "failed" : "idle",
      )
    : null;
  const known = days.length > 0;
  return {
    days,
    more,
    loading: page === undefined && !input.failed,
    failed: input.failed && !page,
    moreFailed: input.failed && !!page,
    empty: page !== undefined && page !== null && !known && !more,
    latest,
    current,
  };
}

/* ------------------------------------------------------------------------- *
 * The dock: how the agent stands, with Stop or Resume and Watch.
 * ------------------------------------------------------------------------- */

/**
 * Where the agent stands, as far as the Home can prove it. `working`: the Home says it acts now.
 * `asking`: an ask of its waits on the person. `quiet`: connected, nothing of it runs (its own
 * thinking between calls is never seen, so quiet is never called working). `stopped`: the person
 * stopped it; every call is refused until they resume it. `ended`: disconnected or expired.
 */
export type AgentDockState = "working" | "asking" | "quiet" | "stopped" | "ended";

export type AgentStatusTone = "working" | "asking" | "quiet" | "ended";

export interface AgentStatusLine {
  readonly tone: AgentStatusTone;
  readonly text: string;
  readonly parts: readonly SentencePart[];
  readonly place?: readonly SentencePart[];
  readonly more?: string;
  /** Whether `parts` name its place plainly (a step's headline) rather than in a sentence. */
  readonly plainNames: boolean;
  /** While it works or asks, when that began: for a running clock (`workClock`). */
  readonly since: string | null;
  /** Otherwise, when its latest step ended: for a time beside the line (`formatTimeAgo`). */
  readonly at: string | null;
}

export interface AgentControl {
  readonly kind: "stop" | "resume";
  /** "Stop", "Resume": the button's own word. */
  readonly word: string;
  /** The button's accessible name, naming the agent. */
  readonly label: string;
  readonly labelParts: readonly SentencePart[];
  readonly detail: string;
  readonly detailParts: readonly SentencePart[];
}

export interface AgentDock {
  readonly agent: NamedAgent;
  readonly state: AgentDockState;
  readonly status: AgentStatusLine;
  /**
   * Stop whenever it is connected and not stopped (working, asking or quiet): Stop is a standing
   * refusal of its every call until Resume, not the end of a stretch of work. Resume while
   * stopped, unless the Home would refuse it still; nothing once it is disconnected or expired.
   */
  readonly control: AgentControl | null;
  /**
   * Where Watch opens: the place its open work is in, while it works, asks or rests between
   * calls. Null when its work is closed (stopped, ended, quiet past release) or is in no place.
   */
  readonly watch: AgentLivePlace | null;
  /** Where a composer would be, for assistive technology: nothing to type to it here. */
  readonly noComposer: string;
}

/** Stop leaves its tabs as they are: said only of an agent that can have some. */
function mayHaveTabs(grant: HeldConnection["grant"]): boolean {
  return (
    grant.scope === "everything" ||
    givenResources(grant).some(
      ({ kind }) => kind === "browser-profile" || kind === "guest-browser" || kind === "device",
    )
  );
}

export function agentDock(input: {
  readonly connection: HeldConnection & Pick<AgentConnectionListing, "tasks" | "stoppedWork">;
  readonly phase: ConnectedAgentPhase;
  readonly live: AgentLive | null;
  /** Its pending asks, oldest first. */
  readonly asks: readonly WaitingRequestView[];
  /** Its newest step as its history reads it (`AgentHistory.latest`). */
  readonly latest: WorkTraceStep | null;
  readonly pageTitle?: string | undefined;
  readonly current?: WorkTraceStretch | undefined;
}): AgentDock {
  const { connection, live } = input;
  const agent = namedAgent(connection, connection.verificationWithdrawnAt);
  const agentName = agentNamePart(agent);
  // A control names the agent as the Agents list does: plain once verified, else quoted.
  const controlName = connectedAgentNamePart(agent);
  const tabsStay = mayHaveTabs(connection.grant) ? [" ", workWords("work.tabsStay")] : [];
  const ask = input.asks[0] ?? null;
  const state: AgentDockState = !connectedAgentConnected(input.phase)
    ? "ended"
    : connection.stoppedAt
      ? "stopped"
      : ask
        ? "asking"
        : agentActing(live)
          ? "working"
          : "quiet";
  const line = (
    tone: AgentStatusTone,
    parts: readonly SentencePart[],
    times: { readonly since?: string | undefined; readonly at?: string | undefined } = {},
    plainNames = false,
  ): AgentStatusLine => ({
    tone,
    parts,
    plainNames,
    text: plainSentence(parts, plainNames ? { quoteNames: false } : {}),
    since: times.since ?? null,
    at: times.at ?? null,
  });
  const lastAt = input.latest && workEnded(input.latest) ? input.latest.at : undefined;
  let status: AgentStatusLine;
  switch (state) {
    case "ended":
      status = line(
        "ended",
        workSentence(input.phase === "expired" ? "work.ended.expired" : "work.ended.revoked", {
          agent: agentName,
        }),
        { at: lastAt },
      );
      break;
    case "stopped": {
      if (connection.stopPending) {
        status = line("ended", [
          agentWords("agents.row.stopping"),
          "\n",
          agentWords("agent.status.stoppingDetail"),
        ]);
        break;
      }
      const count = connection.stoppedWork?.tasks ?? 0;
      const stopped = workSentence(
        count > 1 ? "work.youStoppedMany" : count ? "work.youStoppedOne" : "work.youStopped",
        { agent: controlName },
        { count },
      );
      status = line(
        "ended",
        [
          ...stopped,
          " ",
          workWords(
            connection.stoppedWork?.automations
              ? "work.automationsStayStopped"
              : "work.staysStopped",
          ),
          ...tabsStay,
        ],
        {
          at: connection.stoppedAt ?? undefined,
        },
      );
      break;
    }
    case "asking":
      status = line("asking", [agentRequestQuestion(ask!.request)], {
        since: ask!.request.createdAt,
      });
      break;
    case "working": {
      const newest = live?.operations.at(-1);
      const { parts, ...details } = agentDoing(live, input.pageTitle, input.current?.reason);
      status = {
        ...line("working", parts, { since: newest?.since ?? live?.lastActivityAt }, true),
        ...details,
      };
      break;
    }
    case "quiet":
      status = line("quiet", [], { at: lastAt });
      break;
  }
  if (connection.refused && state !== "ended")
    status = line("ended", [connection.refused], { at: lastAt });
  const control = (kind: AgentControl["kind"]): AgentControl => {
    const labelParts = workSentence(kind === "stop" ? "work.stop" : "work.resume", {
      agent: controlName,
    });
    const count = connection.tasks?.length ?? 0;
    const does = workSentence(
      kind === "resume"
        ? "work.resumeDetail"
        : count > 1
          ? "work.stopMany"
          : count
            ? "work.stopOne"
            : "work.stopDetail",
      { agent: controlName },
      { count },
    );
    const detailParts = kind === "stop" ? [...does, ...tabsStay] : does;
    return {
      kind,
      word: workWords(kind === "stop" ? "dock.stop" : "dock.resume"),
      label: plainSentence(labelParts),
      labelParts,
      detail: plainSentence(detailParts),
      detailParts,
    };
  };
  const standing = state === "working" || state === "asking" || state === "quiet";
  return {
    agent,
    state,
    status,
    control: standing
      ? control("stop")
      : state === "stopped" && !connection.refused
        ? control("resume")
        : null,
    watch: standing ? (live?.place ?? null) : null,
    noComposer: plainSentence(workSentence("work.noComposer", { agent: agentName })),
  };
}
