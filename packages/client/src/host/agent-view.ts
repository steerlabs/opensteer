import type {
  AgentCommandActivity,
  AgentLive,
  AgentLivePlace,
  AgentOperationView,
} from "@opensteer/core";
import type { AgentConnection } from "@opensteer/protocol";
import { agentActing } from "./agent-live.js";
import {
  agentRequestQuestion,
  commandActivityRow,
  connectedAgentNamePart,
  namedAgent,
  agentNamePart,
  type OperationRow,
  type NamedAgent,
} from "./agent-work.js";
import { workSentence, workWords } from "./agent-work-copy.js";
import { workTrace, type WorkTraceStep, type WorkTraceStretch } from "./agent-work-trace.js";
import type { WaitingRequestView } from "./client.js";
import { agentWords } from "./connected-agents-copy.js";
import { connectedAgentConnected, type ConnectedAgentPhase } from "./connected-agent-view.js";
import { liveActionParts } from "./connected-agents-now.js";
import { plainSentence, type SentencePart } from "./sentence-parts.js";

/**
 * A connected agent's one view: everything it did through this Opensteer, oldest first, one day
 * after another, and at its foot how it stands now with Stop or Resume. The Home cannot tell
 * which of the agent's own conversations a call came from (one agent may run several at once),
 * so nothing here divides its work; it is one history, read from `connections.activity`.
 */

/** One entry of a day: a stretch of steps in one place, or a command sent through the door. */
export type AgentHistoryItem =
  | { readonly kind: "stretch"; readonly key: string; readonly stretch: WorkTraceStretch }
  | { readonly kind: "command"; readonly key: string; readonly row: OperationRow };

export interface AgentHistoryDay {
  readonly day: string;
  /** When its first entry happened: what `agentHistoryDayLabel` names. */
  readonly when: Date;
  readonly items: readonly AgentHistoryItem[];
}

export interface AgentHistory {
  readonly days: readonly AgentHistoryDay[];
  /** Earlier work the Home holds and this view has not read yet; null once all of it is here. */
  readonly more: { readonly label: string; readonly disabled: boolean } | null;
  /** Its history has not been read yet. */
  readonly loading: boolean;
  /** Reading its history failed: said once, with Try again. */
  readonly failed: boolean;
  /** Reading an earlier page failed; what was read stays. */
  readonly moreFailed: boolean;
  /** Read, and it has never done anything here. */
  readonly empty: boolean;
  /** Its newest step, or null before its first. */
  readonly latest: WorkTraceStep | null;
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

const oldestFirst = <T extends { readonly id: string; readonly createdAt: string }>(
  items: readonly T[],
): T[] =>
  [...items].sort(
    (left, right) =>
      Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.id.localeCompare(right.id),
  );

/** The history from every page of `connections.activity` read so far, grouped by day. */
export function agentHistory(input: {
  readonly page: AgentActivityPage | null | undefined;
  readonly loadingMore: boolean;
  readonly failed: boolean;
  /** Maps each operation to how the person is shown it (a Mac app by its approved name). */
  readonly shown?: (operations: readonly AgentOperationView[]) => readonly AgentOperationView[];
  readonly sharedDeviceName?: string | null;
}): AgentHistory {
  const { page } = input;
  const read = oldestFirst(page?.operations ?? []);
  const operations = input.shown ? input.shown(read) : read;
  const commands = oldestFirst(page?.commands ?? []);

  // Each day's operations become that day's trace; a command sits where it happened among them.
  const byDay = new Map<string, { when: Date; operations: AgentOperationView[] }>();
  const commandsByDay = new Map<string, AgentCommandActivity[]>();
  for (const operation of operations) {
    const when = new Date(operation.createdAt);
    const key = when.toDateString();
    const group = byDay.get(key);
    if (group) group.operations.push(operation);
    else byDay.set(key, { when, operations: [operation] });
  }
  for (const command of commands) {
    const when = new Date(command.createdAt);
    const key = when.toDateString();
    if (!byDay.has(key)) byDay.set(key, { when, operations: [] });
    const list = commandsByDay.get(key);
    if (list) list.push(command);
    else commandsByDay.set(key, [command]);
  }
  const traceOptions = { sharedDeviceName: input.sharedDeviceName ?? null };
  // The step running or asking now, else the latest one: the last day with a step holds it.
  let latest: WorkTraceStep | null = null;
  const days = [...byDay]
    .sort(([, left], [, right]) => left.when.getTime() - right.when.getTime())
    .map(([day, group]): AgentHistoryDay => {
      const trace = workTrace(group.operations, traceOptions);
      latest = trace.current ?? latest;
      const timed: { at: number; item: AgentHistoryItem }[] = [
        ...trace.stretches.map((stretch) => ({
          at: Date.parse(stretch.steps[0]?.startedAt ?? ""),
          item: { kind: "stretch", key: stretch.key, stretch } as const,
        })),
        ...(commandsByDay.get(day) ?? []).map((command) => ({
          at: Date.parse(command.createdAt),
          item: { kind: "command", key: command.id, row: commandActivityRow(command) } as const,
        })),
      ];
      timed.sort((left, right) => left.at - right.at);
      return { day, when: group.when, items: timed.map(({ item }) => item) };
    });

  const more = page?.nextBefore
    ? {
        label: input.loadingMore ? agentWords("common.loading") : "Show earlier",
        disabled: input.loadingMore,
      }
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
  };
}

/** When the agent last did anything this view knows of: for a quiet time beside its status. */
export function agentHistoryLastAt(history: AgentHistory): string | null {
  const item = history.days.at(-1)?.items.at(-1);
  if (!item) return null;
  return item.kind === "command" ? item.row.at : (item.stretch.steps.at(-1)?.at ?? null);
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

/** The dock line's tone: a quiet agent whose latest step failed says so. */
export type AgentStatusTone = "working" | "asking" | "failed" | "quiet" | "ended";

export interface AgentStatusLine {
  readonly tone: AgentStatusTone;
  readonly text: string;
  readonly parts: readonly SentencePart[];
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
   * stopped; nothing once it is disconnected or expired.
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

export function agentDock(input: {
  readonly connection: AgentConnection;
  readonly phase: ConnectedAgentPhase;
  readonly live: AgentLive | null;
  /** Its pending asks, oldest first. */
  readonly asks: readonly WaitingRequestView[];
  /** Its newest step as its history reads it (`AgentHistory.latest`). */
  readonly latest: WorkTraceStep | null;
}): AgentDock {
  const { connection, live } = input;
  const agent = namedAgent(connection, connection.verificationWithdrawnAt);
  const agentName = agentNamePart(agent);
  // A control names the agent as the Agents list does: plain once verified, else quoted.
  const controlName = connectedAgentNamePart(agent);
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
  const latest = input.latest;
  const settled = latest && latest.state !== "active" && latest.state !== "asking" ? latest : null;
  let status: AgentStatusLine;
  switch (state) {
    case "ended":
      status = line(
        "ended",
        workSentence(input.phase === "expired" ? "work.ended.expired" : "work.ended.revoked", {
          agent: agentName,
        }),
        { at: settled?.at },
      );
      break;
    case "stopped":
      status = line("ended", [workWords("work.stopped")], {
        at: connection.stoppedAt ?? undefined,
      });
      break;
    case "asking":
      status = line("asking", [agentRequestQuestion(ask!.request)], {
        since: ask!.request.createdAt,
      });
      break;
    case "working": {
      const newest = live?.operations.at(-1);
      status = newest
        ? line("working", liveActionParts(newest), { since: newest.since }, true)
        : line("working", workSentence("work.working", { agent: agentName }), {
            since: live?.lastActivityAt,
          });
      break;
    }
    case "quiet":
      status = settled
        ? line(
            settled.state === "failed" ? "failed" : "quiet",
            settled.headlineParts,
            { at: settled.at },
            true,
          )
        : line("quiet", workSentence("work.idle", { agent: agentName }));
      break;
  }
  const control = (kind: AgentControl["kind"]): AgentControl => {
    const labelParts = workSentence(kind === "stop" ? "work.stop" : "work.resume", {
      agent: controlName,
    });
    const detailParts = workSentence(kind === "stop" ? "work.stopDetail" : "work.resumeDetail", {
      agent: controlName,
    });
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
    control: standing ? control("stop") : state === "stopped" ? control("resume") : null,
    watch: standing ? (live?.place ?? null) : null,
    noComposer: plainSentence(workSentence("work.noComposer", { agent: agentName })),
  };
}
