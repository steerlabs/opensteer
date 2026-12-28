import { joinTaskReturns, retainedTurnAnswers, visibleTurnWords } from "./task-responses.js";
import { foldedSubagentSummary, turnSubagentCount } from "./subagent-model.js";
import { pageSiteLabel } from "./surfaces.js";
import {
  runTerminationUnprovenCode,
  type AnsweredQuestion,
  type AssignmentSummary,
  type WaitingRequest,
  type MessageAuthor,
  type IntegrationCallSubject,
} from "@opensteer/core";
import {
  commandFrom,
  savedLoginPasswordsNeed,
  type CardAccessResult,
  type PasswordsNeed,
  type ToolStep,
} from "@opensteer/protocol";
import type { TranscriptDeferredWork } from "@opensteer/protocol/transcript";
import { fileDiffs, type FileDiff } from "./file-diff.js";
import { isRecord } from "@opensteer/shared/isRecord";
import type {
  AssignmentEntry,
  DelegationEntry,
  MessageEntry,
  PlaceEntry,
  PluginEntry,
  ReasoningEntry,
  RequestReceiptEntry,
  RunEntry,
  NodeEntry,
  ToolEntry,
  TranscriptEntry,
} from "./client.js";
import { browserSiteLabel } from "./browser-sign-in.js";
import { chromeCookiesStep, savedLoginStep, type SignInStep } from "./passwords.js";
import { requestWaitingOnAssignment } from "./waiting-requests.js";
import { isTerminalRunEntryStatus } from "./transcript.js";

/**
 * How a Thread's transcript reads, decided once for every client.
 *
 * An agent's turn is a chronological stream: what the agent wrote, and one row
 * for each thing it did. The work between two things it wrote is a stretch;
 * a stretch of two or more rows reads as one line that sums it up and opens to
 * list them. Web, desktop and mobile draw this structure with their own
 * controls; none of them decides what belongs together or what a step is
 * called.
 */

/**
 * The glyph a trace row asks for, named rather than drawn: this module decides
 * what a step *is*, and each application draws that from its own icon set. The
 * names are the web's, because that set is the one the product already speaks.
 */
export type ActivityIcon =
  | "alert-circle"
  | "asterisk"
  | "browser"
  | "check-circle"
  | "file"
  | "folder"
  | "globe"
  | "laptop"
  | "list"
  | "pencil"
  | "puzzle"
  | "search"
  | "share"
  | "sparkles"
  | "stop"
  | "terminal";

/**
 * A step's state as the reader should weigh it.
 *
 * `error` is a step that reported failure — a command that exited non-zero, a
 * page that would not load. The agent reads that result and carries on, so it
 * is information, not alarm: it is drawn quietly amber with the word "failed",
 * never red. Only a Run that failed is drawn as a failure, and that is the
 * Run's outcome, not a step's tone.
 *
 * `stopped` is a call that never returned, and also a Computer use step that
 * stopped before finishing: its result carries a fresh observation, so the
 * agent has what it needs to carry on and nothing failed.
 */
export type ActivityTone = "decided" | "done" | "error" | "running" | "stopped";

export type ActivitySurface = "browser";

/** Everything that happens inside a turn's work, the agent's own notes included. */
export type WorkEntry =
  MessageEntry | NodeEntry | PlaceEntry | ReasoningEntry | RequestReceiptEntry | ToolEntry;

export type ActivityFeedEntry = Exclude<
  TranscriptEntry,
  {
    kind:
      | "plugin"
      | "assignment"
      | "assignment-return"
      | "delivery"
      | "message"
      | "place"
      | "request-wait"
      | "selection"
      | "withdrawn";
  }
>;

export interface TurnDeferredWork extends TranscriptDeferredWork {
  readonly itemId: string;
}

/**
 * One contiguous stretch of a Run. A Run is one turn unless something arrived
 * in the middle of it — a steer, another Thread's result — in which case each
 * stretch is its own turn, and the Run's outcome sits with the last one.
 */
export interface Turn {
  /** The sole message with response actions, independent of folding and windowing. */
  readonly answerId?: string;
  /** Earlier work stays open while the run continues or is the most recent stopped run. */
  readonly keepOpen?: true;
  /** Completed runs joined by a verified task return, in chronological order. */
  readonly responseRuns?: readonly RunEntry[];
  readonly returnForAssignmentId?: string;
  readonly deferredWork?: readonly TurnDeferredWork[];
  readonly nodes?: readonly NodeEntry[];
  /** False when nobody wrote in its Run, or answered it: no reply of it is awaited. */
  readonly personWaiting?: boolean;
  readonly startedBy?: MessageAuthor;
  readonly source?: {
    readonly author: MessageAuthor;
    readonly createdAt: string;
    readonly task?: AssignmentEntry["assignment"];
  };

  /**
   * The Run goes on in a later stretch, after a message that joined it: this
   * stretch says only what it did, and the reply in progress is the later one's.
   */
  readonly continued?: boolean;
  /**
   * When this stretch's work began: its Run's start for the stretch that opens
   * the Run, when the message it follows joined the Run for one that carries it
   * on, else its first entry. Fixed once the stretch exists, so the clock
   * never jumps back when the first step lands.
   */
  readonly since?: string;
  readonly inputQueuePaused?: boolean;
  /** Why the Thread's queued work has not started, as `threadStartWait` words it. */
  readonly startHold?: string | null;
  /** The Run, on its latest stretch only: it is what says the turn is live and how it ended. */
  readonly run: RunEntry | null;
  readonly runId: string | null;
  /**
   * What the Run answered: the message the Host recorded as its reply when it
   * completed. It stays in `work` where it happened; this names it.
   */
  readonly reply: MessageEntry | null;
  /**
   * Earlier answers in this completed turn that stay visible alongside `reply`
   * when folded (explicit `final_answer` messages or a substantive answer
   * preceding a thin sign-off), in chronological order and excluding `reply`.
   * In a chat, everything said while the person waits, from the moment it is said.
   */
  readonly answers?: readonly MessageEntry[];
  /**
   * Steps, and everything the agent wrote, in the order it happened. A
   * subagent stands where it started, in place of the call that started it.
   */
  readonly work: readonly WorkEntry[];
  /**
   * Work this turn handed to other Threads. Each stays with the turn that
   * started it, below what the agent said about it, however far the turn went on.
   */
  readonly assignments: readonly AssignmentEntry[];
}

export type TranscriptGroup =
  | { readonly key: string; readonly kind: "plugin"; readonly entry: PluginEntry }
  | { readonly key: string; readonly kind: "assignment"; readonly entry: AssignmentEntry }
  | { readonly key: string; readonly kind: "delegation"; readonly entry: DelegationEntry }
  | {
      readonly key: string;
      readonly kind: "message";
      readonly entry: MessageEntry;
      /** It joined a Run already under way, as a steer does, rather than starting one. */
      readonly joinedRun?: true;
      /** The last unkeyed assistant reply since the previous prompt. */
      readonly answer?: true;
    }
  | {
      readonly key: string;
      readonly kind: "question";
      readonly entry: AnsweredQuestionEntry;
    }
  | { readonly key: string; readonly kind: "turn"; readonly turn: Turn };

export type AnsweredQuestionEntry = RequestReceiptEntry & { readonly question: AnsweredQuestion };

function isAnsweredQuestion(entry: TranscriptEntry): entry is AnsweredQuestionEntry {
  return entry.kind === "request" && entry.question !== undefined;
}

const emptyGroupingAssignments: Readonly<Record<string, AssignmentSummary>> = {};

interface CachedGrouping {
  readonly task: boolean;
  readonly chat: boolean;
  readonly inputQueuePaused: boolean;
  readonly startHold: string | null;
  readonly assignments: Readonly<Record<string, AssignmentSummary>>;
  readonly groups: TranscriptGroup[];
}

const groupedTranscriptCache = new WeakMap<readonly TranscriptEntry[], CachedGrouping[]>();

/**
 * The transcript in reading order. Runs keep their stretches in arrival order.
 * Task views can also group adjacent completed runs linked by an assignment.
 */
export function groupTranscriptEntries(
  entries: readonly TranscriptEntry[],
  {
    task = false,
    chat = false,
    inputQueuePaused = false,
    startHold = null,
    assignments: held,
  }: {
    readonly task?: boolean;
    /** What the agent says while the person waits is said to them, as texts are. */
    readonly chat?: boolean;
    readonly inputQueuePaused?: boolean;
    readonly startHold?: string | null;
    readonly assignments?: Readonly<Record<string, AssignmentSummary>>;
  } = {},
): TranscriptGroup[] {
  // All who read a transcript nothing was handed out from share one grouping of it.
  const assignments = held && Object.keys(held).length > 0 ? held : emptyGroupingAssignments;
  const cachedList = groupedTranscriptCache.get(entries);
  if (cachedList) {
    for (const cached of cachedList) {
      if (
        cached.task === task &&
        cached.chat === chat &&
        cached.inputQueuePaused === inputQueuePaused &&
        cached.startHold === startHold &&
        cached.assignments === assignments
      ) {
        return cached.groups;
      }
    }
  }
  const result = computeGroupTranscriptEntries(entries, {
    task,
    chat,
    inputQueuePaused,
    startHold,
    assignments,
  });
  const record: CachedGrouping = {
    task,
    chat,
    inputQueuePaused,
    startHold,
    assignments,
    groups: result,
  };
  if (cachedList) {
    if (cachedList.length >= 4) cachedList.shift();
    cachedList.push(record);
  } else {
    groupedTranscriptCache.set(entries, [record]);
  }
  return result;
}

function computeGroupTranscriptEntries(
  entries: readonly TranscriptEntry[],
  {
    task: taskView,
    chat,
    inputQueuePaused,
    startHold,
    assignments,
  }: {
    readonly task: boolean;
    readonly chat: boolean;
    readonly inputQueuePaused: boolean;
    readonly startHold: string | null;
    readonly assignments: Readonly<Record<string, AssignmentSummary>>;
  },
): TranscriptGroup[] {
  type Slot =
    | { readonly group: TranscriptGroup; readonly kind: "group" }
    | {
        /** The message that joined the Run this stretch carries on, if one opened it. */
        readonly after?: string;
        /** When that message joined a Run already under way; absent for the Run's first stretch. */
        readonly joinedAt?: string;
        readonly entries: TranscriptEntry[];
        readonly kind: "stretch";
        readonly runId: string | null;
      };

  const slots: Slot[] = [];
  let open: Extract<Slot, { kind: "stretch" }> | null = null;
  const runsDrawn = new Set<string>();
  for (const entry of entries) {
    // The composer shows the current AI choice; its retained history is state, not conversation.
    if (entry.kind === "selection") continue;
    if (entry.kind === "plugin") {
      open = null;
      slots.push({ kind: "group", group: { kind: "plugin", entry, key: entry.id } });
      continue;
    }
    // An answered question is the person's part of the conversation: it stands
    // where it was answered, which can be long after its Run stopped waiting.
    if (isAnsweredQuestion(entry)) {
      open = null;
      slots.push({ group: { entry, key: entry.id, kind: "question" }, kind: "group" });
      continue;
    }
    if (entry.kind === "delegation") {
      // Another Thread's result arriving is news, not this Run's work: it can
      // land long after the Run that asked for it has replied.
      open = null;
      slots.push({ group: { entry, key: entry.id, kind: "delegation" }, kind: "group" });
      continue;
    }
    // Work handed on belongs to the turn that handed it on. Only one no Run
    // started — an automation's — stands on its own.
    if (entry.kind === "assignment" && entry.runId === null) {
      open = null;
      slots.push({ group: { entry, key: entry.id, kind: "assignment" }, kind: "group" });
      continue;
    }
    // A task's outcome starts what follows. Its card already shows how the task
    // ended, and the reply after it says what came back, so it draws nothing.
    if (entry.kind === "assignment-return") {
      // In Tasks a hidden return cannot break the same run into separate answers.
      if (!taskView) open = null;
      continue;
    }
    if (entry.kind === "message" && entry.direct === true) {
      slots.push({
        group: { entry, key: entry.clientSendKey ?? entry.id, kind: "message" },
        kind: "group",
      });
      if (entry.runId !== null) {
        open = {
          after: entry.id,
          entries: [],
          ...(runsDrawn.has(entry.runId) ? { joinedAt: entry.createdAt } : {}),
          kind: "stretch",
          runId: entry.runId,
        };
        slots.push(open);
      } else {
        open = null;
      }
      continue;
    }
    // What the agent was told, by anyone, stands apart from what it said. Opensteer's own notes
    // (`continuation`) are among it: one that carries a Run on belongs to that Run too.
    const told = entry.kind === "message" && entry.messageKind !== "assistant";
    if (entry.kind === "message" && (told || entry.runId === null)) {
      open = null;
      // A Run's first entry follows the message that seeds it, so a Run already
      // drawn above is one this message joined while it ran.
      const joinedRun = told && entry.runId !== null && runsDrawn.has(entry.runId);
      slots.push({
        group: {
          entry,
          key: entry.clientSendKey ?? entry.id,
          kind: "message",
          ...(joinedRun ? { joinedRun } : {}),
        },
        kind: "group",
      });
      // A message a Run took — its seed, or one that joined it while it ran —
      // is answered by what that Run does next, so the Run carries on after
      // it even before it has done anything more.
      if (told && entry.runId !== null) {
        open = {
          after: entry.id,
          entries: [],
          ...(joinedRun ? { joinedAt: entry.createdAt } : {}),
          kind: "stretch",
          runId: entry.runId,
        };
        slots.push(open);
      }
      continue;
    }
    // A withdrawn message left nothing to read, and an outcome whose message
    // is not loaded has nothing to sit on; their markers, and an open wait's,
    // only serve a page merge.
    if (entry.kind === "withdrawn" || entry.kind === "delivery" || entry.kind === "request-wait")
      continue;
    if (entry.kind === "run" && entry.runId === null) continue;
    if (open === null || open.runId !== entry.runId) {
      open = { entries: [], kind: "stretch", runId: entry.runId };
      slots.push(open);
    }
    open.entries.push(entry);
    if (entry.runId !== null) runsDrawn.add(entry.runId);
  }

  const runs = new Map<string, RunEntry>();
  const lastStretch = new Map<string, Extract<Slot, { kind: "stretch" }>>();
  for (const slot of slots) {
    if (slot.kind !== "stretch" || slot.runId === null) continue;
    lastStretch.set(slot.runId, slot);
    for (const entry of slot.entries) if (entry.kind === "run") runs.set(slot.runId, entry);
  }

  const seeds = new Map<string, MessageEntry>();
  const humanInputs = new Set<string>();
  /** The Runs one of the task's own automations began. */
  const ownRuns = new Set<string>();
  const returnsByRun = new Map<
    string | null,
    Extract<TranscriptEntry, { kind: "assignment-return" }>
  >();
  const assignmentsById = new Map(Object.entries(assignments));
  for (const entry of entries) {
    if (
      entry.kind === "message" &&
      entry.messageKind === "input" &&
      !entry.direct &&
      entry.runId !== null
    ) {
      if (entry.author.kind === "human") humanInputs.add(entry.runId);
      else if (!seeds.has(entry.runId)) {
        seeds.set(entry.runId, entry);
        if (
          !humanInputs.has(entry.runId) &&
          (entry.author.kind === "trigger" || entry.author.kind === "watch")
        )
          ownRuns.add(entry.runId);
      }
    } else if (entry.kind === "assignment-return" && !returnsByRun.has(entry.runId)) {
      returnsByRun.set(entry.runId, entry);
    } else if (entry.kind === "assignment") {
      assignmentsById.set(entry.assignment.id, entry.assignment);
    }
  }

  const groups: TranscriptGroup[] = [];
  /** The Runs the person has written or answered in, as far as the transcript is read. */
  const joined = new Set<string>();
  const latestRun = entries.findLast((entry) => entry.kind === "run");
  let unkeyed = -1;
  const finishUnkeyed = () => {
    const group = groups[unkeyed];
    if (group?.kind === "message" && !group.entry.streaming)
      groups[unkeyed] = { ...group, answer: true };
    unkeyed = -1;
  };
  for (const slot of slots) {
    if (slot.kind === "group") {
      const group = slot.group;
      if (group.kind === "message") {
        if (group.entry.messageKind !== "assistant") finishUnkeyed();
        else if (!group.entry.direct) unkeyed = groups.length;
      }
      if (
        (group.kind === "question" ||
          (group.kind === "message" && group.entry.author.kind === "human")) &&
        group.entry.runId !== null
      )
        joined.add(group.entry.runId);
      groups.push(group);
      continue;
    }
    const { runId } = slot;
    const continued = runId !== null && lastStretch.get(runId) !== slot;
    // A steer or a turn's reply can split a Run, and each reply is in whichever
    // stretch it was written.
    const runEntry = runId === null ? undefined : runs.get(runId);
    const run = continued ? null : (runEntry ?? null);
    const replyId = runEntry?.replyMessageId;
    const returning = returnsByRun.get(runId);
    const returnId =
      runEntry?.returnForAssignmentId ??
      returning?.assignmentId ??
      (runEntry?.startedBy?.kind === "platform" && runEntry.startedBy.cause === "assignment-result"
        ? runEntry.startedBy.referenceId
        : undefined);
    const task = returnId ? assignmentsById.get(returnId) : undefined;
    const seed = runId === null ? undefined : seeds.get(runId);
    const startedBy = runEntry?.startedBy;
    const opensRun =
      (slot.after !== undefined && slot.joinedAt === undefined) ||
      slot.entries.some((entry) => entry.kind === "run");
    const since =
      slot.joinedAt ??
      (opensRun ? (runEntry?.startedAt ?? runEntry?.createdAt) : slot.entries[0]?.createdAt);
    const personWaiting =
      (runEntry?.personWaiting ?? startedBy === undefined) ||
      (runId !== null && humanInputs.has(runId));
    // In a Run of its own, the person waits from where they joined it.
    const texts =
      chat && personWaiting && (runId === null || !ownRuns.has(runId) || joined.has(runId));
    const segment = turnFrom(slot.entries, runId, run, replyId, texts);
    // The host's reply ID wins even when that message is on another page.
    // Without one, only the final stretch can supply a fallback, never a
    // progress note explicitly identified by its provider.
    const active = runEntry && !isTerminalRunEntryStatus(runEntry.status);
    const answer =
      active || replyId || continued
        ? segment.reply
        : segment.work.findLast(
            (item) => item.kind === "message" && item.messageKind === "assistant",
          );
    const turn: Turn = {
      ...(returnId ? { returnForAssignmentId: returnId } : {}),
      ...(!active &&
      answer?.kind === "message" &&
      !answer.streaming &&
      (answer === segment.reply || !answer.phase || answer.phase === "final_answer")
        ? { answerId: answer.id }
        : {}),
      ...((continued && active) || (runEntry === latestRun && runEntry?.status === "interrupted")
        ? { keepOpen: true as const }
        : {}),
      ...(startedBy ? { startedBy } : {}),
      personWaiting,
      ...(startedBy && startedBy.kind !== "human"
        ? {
            source: {
              author: startedBy,
              createdAt: returning?.createdAt ?? seed?.createdAt ?? runEntry!.createdAt,
              ...(task ? { task } : {}),
            },
          }
        : {}),
      ...segment,
      ...(continued ? { continued } : {}),
      ...(since ? { since } : {}),
      inputQueuePaused,
      startHold,
    };
    if (!turnHasContent(turn)) continue;
    // A stretch is named by where it began — the Run's own start, or the first
    // entry after whatever interrupted it — so neither streaming nor loading
    // an earlier page renames a turn a reader has open. One with nothing in it
    // yet is named by the message it follows.
    const head = slot.entries.find((entry) => entry.kind === "run") ?? slot.entries[0];
    const key = head ? head.id : slot.after ? `after:${slot.after}` : (runId ?? "none");
    groups.push({ key: `turn:${key}`, kind: "turn", turn });
  }
  finishUnkeyed();
  return taskView ? joinTaskReturns(groups) : groups;
}

// Transcript updates reuse unchanged entries. Keep their deferred summaries stable too,
// including hidden spawn calls whose anchors are absent from the visible work array.
const deferredByEntry = new WeakMap<ToolEntry | ReasoningEntry, TurnDeferredWork>();

function turnFrom(
  entries: readonly TranscriptEntry[],
  runId: string | null,
  run: RunEntry | null,
  replyId: string | null | undefined,
  /** All it says is said to the person, rather than its reply alone. */
  texts: boolean,
): Turn {
  const assignments = entries.filter(
    (entry): entry is AssignmentEntry => entry.kind === "assignment",
  );
  const all = entries.filter(
    (entry): entry is WorkEntry =>
      entry.kind !== "plugin" &&
      entry.kind !== "run" &&
      entry.kind !== "delegation" &&
      entry.kind !== "assignment",
  );
  const spawnCalls = new Set(
    all.flatMap((entry) =>
      entry.kind === "node" && entry.originCallId !== null ? [entry.originCallId] : [],
    ),
  );
  const work: WorkEntry[] = [];
  const deferredWork: TurnDeferredWork[] = [];
  for (const entry of all) {
    if ((entry.kind === "tool" || entry.kind === "reasoning") && entry.deferredWork) {
      let summary = deferredByEntry.get(entry);
      if (!summary) {
        summary = { itemId: entry.itemId ?? entry.id, ...entry.deferredWork };
        deferredByEntry.set(entry, summary);
      }
      deferredWork.push(summary);
    }
    if (entry.kind === "tool" && (entry.nodeId || spawnCalls.has(entry.callId))) continue;
    if (entry.kind === "node" && entry.parentNodeId !== null) continue;
    work.push(entry);
  }
  const reply =
    work.findLast(
      (entry): entry is MessageEntry => entry.kind === "message" && entry.id === replyId,
    ) ?? null;
  const settled = run !== null ? isTerminalRunEntryStatus(run.status) : !work.some(isProducing);
  const anchor =
    reply ?? work.findLast((entry): entry is MessageEntry => entry.kind === "message") ?? null;
  const answers = texts
    ? work.filter(
        (entry): entry is MessageEntry =>
          entry.kind === "message" && entry !== reply && entry.streaming !== true,
      )
    : settled && anchor !== null
      ? retainedTurnAnswers(work, anchor.id)
      : [];
  return {
    assignments,
    ...(answers.length > 0 ? { answers } : {}),
    ...(deferredWork.length ? { deferredWork } : {}),
    reply,
    run,
    runId,
    work,
    nodes: all.filter((entry): entry is NodeEntry => entry.kind === "node"),
  };
}

function turnHasContent(turn: Turn): boolean {
  if (turn.work.length > 0 || turn.assignments.length > 0) return true;
  return (
    turn.run !== null && (!isTerminalRunEntryStatus(turn.run.status) || hasRunOutcome(turn.run))
  );
}

/**
 * Whether a finished Run has anything to say below its reply: a failure, a
 * stop, or that it completed without writing a reply. A Run that simply
 * answered says nothing more, and neither does one that ended to wait on the
 * person's answer: its question says what happens next.
 */
export function hasRunOutcome(run: RunEntry): boolean {
  return (
    run.status === "failed" ||
    (run.status === "interrupted" && !endedAtHeldRequest(run)) ||
    (run.status === "completed" && run.replyMessageId === null)
  );
}

/**
 * Whether a Run ended because it asked the person something and Opensteer
 * stopped holding it open for the answer. Nobody stopped it, and the answer
 * starts the next Run.
 */
export function endedAtHeldRequest(run: Pick<RunEntry, "interruptedCause" | "status">): boolean {
  return run.status === "interrupted" && run.interruptedCause === "request-hold";
}

/* ---- The turn's head ---- */

export type TurnState = "live" | "settled" | "stopping" | "waiting";

/**
 * Where the turn is. The Run says so when this is its latest stretch; an
 * earlier stretch, or one whose Run is on a page not loaded, is live only
 * while one of its own steps still is.
 */
export function turnState(turn: Turn): TurnState {
  const { run } = turn;
  if (run !== null) {
    if (isTerminalRunEntryStatus(run.status) || (run.status === "queued" && turn.inputQueuePaused))
      return "settled";
    if (run.stopping === true) return "stopping";
    return run.status === "waiting" ? "waiting" : "live";
  }
  return turn.work.some(isProducing) ? "live" : "settled";
}

/**
 * What to offer of Opensteer Passwords, or null. The latest word on a sign-in
 * since the person last spoke decides, and only once the agent has stopped:
 * their next message, or a sign-in that got further, ends the offer, so a
 * Thread shows it once, at its end. A repeated call adds nothing.
 */
export interface PasswordsSetupOffer {
  readonly credential: "login" | "card";
  readonly need: PasswordsNeed;
  readonly site: string;
}
export function passwordsSetupOffer(
  groups: readonly TranscriptGroup[],
): PasswordsSetupOffer | null {
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index]!;
    if (group.kind === "message" && group.entry.author.kind === "human") return null;
    if (group.kind !== "turn") continue;
    const state = turnState(group.turn);
    if (state === "live" || state === "stopping") return null;
    for (let step = group.turn.work.length - 1; step >= 0; step -= 1) {
      const offer = stepPasswordsOffer(group.turn.work[step]!);
      if (offer !== undefined) return offer;
    }
  }
  return null;
}

/** The same word from a call: its Run stays open between turns, so no turn ever settles. */
export function callPasswordsOffer(
  entries: readonly TranscriptEntry[],
): PasswordsSetupOffer | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind === "message" && entry.author.kind === "human") return null;
    const offer = stepPasswordsOffer(entry);
    if (offer !== undefined) return offer;
  }
  return null;
}

/** What one step says about Passwords: an offer, a definite no, or nothing yet (`undefined`). */
function stepPasswordsOffer(entry: TranscriptEntry): PasswordsSetupOffer | null | undefined {
  if (entry.kind !== "tool") return undefined;
  const access = entry.step.result?.access;
  if (access?.credential === "card") {
    const result = access.result;
    if (result.status === "resolved") return undefined;
    const need = result.status === "unavailable" ? cardOfferNeed(result.reason) : null;
    return need ? { credential: "card", need, site: result.site } : null;
  }
  if (access?.credential !== "login" || entry.state !== "done") return undefined;
  const result = access.result;
  if (result.status === "pending" && result.replayed) return undefined;
  const need = savedLoginPasswordsNeed(result);
  return need ? { credential: "login", need, site: result.site } : null;
}

function cardOfferNeed(reason: string): PasswordsNeed | null {
  switch (reason) {
    case "no-saved-card":
      return "no-login";
    case "passwords-off":
      return "off";
    case "passwords-not-set-up":
      return "not-set-up";
    default:
      return null;
  }
}

/** Only another thread needs an attribution in the transcript. */
export function assistantByline(author: MessageAuthor | undefined, threadId: string | null) {
  return author?.kind === "agent" && author.threadId !== threadId ? author : null;
}

export function turnByline(turn: Turn, threadId: string | null) {
  const spoken = turn.reply ?? turn.work.find((entry) => entry.kind === "message");
  return assistantByline(spoken?.author, threadId);
}

/** Completed narration is work too. A single reply needs no disclosure. */
export function turnFolds(turn: Turn): boolean {
  if (turn.deferredWork?.length) return true;
  let messages = 0;
  for (const entry of turn.work) {
    if (entry.kind === "message") messages++;
    else if (entry.kind !== "reasoning" || hasVisibleReasoning(entry)) return true;
  }
  return turn.answerId !== undefined && messages > 1 && messages > visibleTurnWords(turn).length;
}

/**
 * Whether a task's turn shows its whole story. Under way, it is told as it
 * happens: what the agent says between the steps it takes, in order. Settled,
 * it folds to its last word. The reader's own choice, once made, holds.
 */
export function turnOpen(turn: Turn, chosen: boolean | null): boolean {
  return chosen ?? (turn.keepOpen === true || turnState(turn) !== "settled");
}

/**
 * A folded turn shows its answer, durable results and any live helpers.
 * Progress notes stay available behind the work disclosure.
 */
export function turnWords(turn: Turn): readonly WorkEntry[] {
  return visibleTurnWords(turn);
}

/** Why a live turn's Run is still queued, when the client knows; otherwise null. */
function turnStartHold(turn: Turn): string | null {
  return turn.run?.status === "queued" && turnState(turn) === "live"
    ? (turn.startHold ?? null)
    : null;
}

/* ---- A conversation ---- */

/**
 * What a conversation shows of one turn. Opensteer's reply is its message, and
 * while its turn is under way Opensteer is composing one. Everything else the
 * turn did and wrote is its steps, which a reader opens on request. The tasks
 * it started and how its Run ended are drawn beside these, as they are
 * everywhere else.
 */
export interface ConversationTurn {
  /**
   * Nobody waited on this turn: it is Opensteer acting on its own, such as
   * relaying a task's result. Only what it says to the reader, or what needs
   * them, is drawn of it; how its Run ended is said only when it failed.
   */
  readonly unprompted: boolean;
  readonly composing: boolean;
  /** What the reply under way is doing, in words, while it is being composed. */
  readonly composingLabel: string | null;
  /** Whether there is anything behind the reply to open. */
  readonly detailed: boolean;
  /** What stands before `reply`: earlier retained answers, or in a chat all it said on the way. */
  readonly answers: readonly MessageEntry[];
  readonly reply: MessageEntry | null;
  /** Why the turn's Run has not started, said where typing would stand. */
  readonly startHold: string | null;
  readonly steps: readonly WorkEntry[];
}

export function conversationTurn(turn: Turn): ConversationTurn {
  const unprompted = turn.personWaiting === false;
  const startHold = unprompted ? null : turnStartHold(turn);
  // Nobody is told a reply is coming that they did not ask for. A Run working
  // in the background is not writing anything, nobody is writing for one that
  // has not started, and one a message joined is writing its reply after that
  // message, not here.
  const composing =
    !unprompted &&
    startHold === null &&
    turn.reply === null &&
    turn.continued !== true &&
    turnState(turn) === "live" &&
    turn.run?.background !== true;
  const work = stepsOf(turn);
  const last = work.at(-1);
  // Drafts are not steps, wherever the live stream is drawn. A trailing
  // recorded message remains provisional until more work follows it. A message
  // recorded into an earlier draft slot stays a step until the Run names its reply.
  const steps = composing
    ? work.filter(
        (entry) => entry.kind !== "message" || (entry.streaming !== true && entry !== last),
      )
    : work;
  return {
    unprompted,
    composing,
    composingLabel: composing ? liveLabel(turn, "live") : null,
    detailed: steps.length > 0,
    answers: turn.answers ?? [],
    reply: turn.reply,
    startHold,
    steps,
  };
}

/** A group as a conversation draws it. */
export interface ConversationRow {
  readonly group: TranscriptGroup;
  /**
   * What the row is drawn under, kept from the moment it is drawn. It is for
   * drawing only: a turn is named by its group's key everywhere else.
   */
  readonly key: string;
}

interface ConversationRowOptions {
  readonly waitingRequests?: readonly WaitingRequest[];
  readonly atComputer: (turn: Turn) => boolean;
  readonly live: boolean;
  /** The conversation is a chat: what a Run nobody wrote in came to is not said to the person. */
  readonly chat?: boolean;
}

/** Whether a task reads as messages, each reply's steps behind it, rather than as its whole trace. */
export function readsAsConversation(thread: {
  readonly purpose: string;
  readonly chat?: boolean | undefined;
}): boolean {
  return thread.purpose === "voice" || thread.chat === true;
}

/**
 * The item a transcript row stands for, which is what a reading position names and a new cut
 * centres on: what the row shows the reader, so the cut holds it.
 */
export function transcriptRowItemId(group: TranscriptGroup): string | undefined {
  // A turn folds its steps under what the agent said: that is the row's place, however many steps
  // fold above it.
  const entry =
    group.kind === "turn"
      ? (group.turn.reply ??
        group.turn.work.findLast((step) => step.kind === "message") ??
        group.turn.work[0] ??
        group.turn.run)
      : group.entry;
  return entry ? entryItemId(entry) : undefined;
}

/** Whether the row draws the item `itemId`, wherever in it the item stands. */
export function transcriptRowHolds(group: TranscriptGroup, itemId: string): boolean {
  if (group.kind !== "turn") return entryItemId(group.entry) === itemId;
  const { turn } = group;
  return [...(turn.responseRuns ?? [turn.run]), turn.reply, ...turn.work, ...turn.assignments].some(
    (entry) => entry !== null && entryItemId(entry) === itemId,
  );
}

function entryItemId(entry: TranscriptEntry): string | undefined {
  return ("itemId" in entry ? (entry.itemId ?? entry.id) : entry.id) || undefined;
}

/**
 * What a conversation draws, in order: every group except a turn with nothing
 * of its own to show. The stretch of a reply before a message that joined it,
 * or a reply waiting on an approval, holds only steps, which that reply's
 * Activity shows; drawn, it would leave an empty row between the person's
 * messages. `live` is whether the transcript can say a reply is being written.
 * `atComputer` is whether the screen draws a live turn for its work on a
 * computer, which only the screen can say: it holds the Macs its reader is
 * shown and the Stops they pressed there.
 *
 * The reply under way after a message that joined it is drawn under that
 * message's place from the moment it is empty, so its first step does not
 * draw it afresh and its typing does not start over; every other row is drawn
 * under its group's key.
 */
export function conversationRows(
  groups: readonly TranscriptGroup[],
  options: ConversationRowOptions,
): readonly ConversationRow[] {
  const rows: ConversationRow[] = [];
  const own = new Set(options.chat ? ownRunsUnsaid(groups) : []);
  for (const original of groups) {
    // A chat's own Run says what it has to with a message of its own; the rest is its Activity.
    if (
      own.has(original.kind === "turn" ? original.turn.runId : original.entry.runId) &&
      !(original.kind === "message" && original.entry.direct) &&
      original.kind !== "question"
    )
      continue;
    // Of work nobody waited on, only the tasks that need the reader are theirs to see.
    const group =
      original.kind === "turn" && original.turn.personWaiting === false
        ? {
            ...original,
            turn: {
              ...original.turn,
              assignments: original.turn.assignments.filter((entry) =>
                conversationAssignmentNeedsReader(entry, options.waitingRequests),
              ),
            },
          }
        : original;
    if (
      group.kind === "assignment" &&
      group.entry.assignment.origin !== "run" &&
      !conversationAssignmentNeedsReader(group.entry, options.waitingRequests)
    )
      continue;
    // What agents, Triggers and Opensteer send a conversation, reports
    // included, is for its agent, whose reply says what came of it; a turn it
    // started names it as its source. Nor does the Host count it unread.
    if (
      group.kind === "message" &&
      group.entry.messageKind === "input" &&
      group.entry.author.kind !== "human" &&
      !group.entry.direct
    )
      continue;
    if (group.kind === "turn" && !conversationTurnShows(group.turn, options)) continue;
    if (options.chat && group.kind === "message" && speaksForChat(group.entry)) {
      rows.push({ group: { ...group, entry: asChat(group.entry) }, key: group.key });
      continue;
    }
    const previous = rows.at(-1)?.group;
    const joined =
      group.kind === "turn" &&
      previous?.kind === "message" &&
      (previous.entry.messageKind === "input" || previous.entry.direct === true) &&
      previous.entry.runId !== null &&
      previous.entry.runId === group.turn.runId;
    rows.push({ group, key: joined ? `turn:after:${previous.entry.id}` : group.key });
  }
  return rows;
}

/**
 * The Runs of a chat that nobody waited on and that have nothing to say: all but one that failed.
 * Failing the same way over and over is said once, by the latest while it stands.
 */
function ownRunsUnsaid(groups: readonly TranscriptGroup[]): readonly (string | null)[] {
  const turns = groups.flatMap((group) => (group.kind === "turn" ? [group.turn] : []));
  const last = turns.at(-1);
  const failedFirst = (turn: Turn) => turn.run?.status === "failed" && !turn.run.error?.repeated;
  const said = last?.run?.error?.repeated ? turns.findLast(failedFirst) : undefined;
  return turns
    .filter(
      (turn) =>
        turn.personWaiting === false &&
        (turn === said || !(failedFirst(turn) || (turn === last && turn.run?.status === "failed"))),
    )
    .map(({ runId }) => runId);
}

/** A chat's own automation, such as a reminder it set, speaks to the person as the chat does. */
const speaksForChat = ({ author, direct, messageKind }: MessageEntry): boolean =>
  direct === true &&
  messageKind === "input" &&
  (author.kind === "trigger" || author.kind === "watch");
const saidByChat = new WeakMap<MessageEntry, MessageEntry>();
function asChat(entry: MessageEntry): MessageEntry {
  const said = saidByChat.get(entry) ?? { ...entry, messageKind: "assistant" };
  saidByChat.set(entry, said);
  return said;
}

/**
 * What it said, typing or why it has not started, the tasks it handed out, how
 * its Run ended, or its work on a computer. A turn nobody waited on shows only
 * a reply, a task that needs the reader, a failure or its work on a computer.
 */
function conversationTurnShows(turn: Turn, { atComputer, live }: ConversationRowOptions): boolean {
  if (turn.run?.compaction || turn.run?.executionChange) return true;
  if (turn.run?.retry?.status === "retrying") return true;
  const { answers, composing, reply, startHold, unprompted } = conversationTurn(turn);
  const ended =
    turn.run !== null && (unprompted ? turn.run.status === "failed" : hasRunOutcome(turn.run));
  return (
    reply !== null ||
    answers.length > 0 ||
    turn.assignments.length > 0 ||
    ended ||
    (live && (composing || startHold !== null || atComputer(turn)))
  );
}

export function conversationAssignmentNeedsReader(
  entry: AssignmentEntry,
  waiting: readonly WaitingRequest[] = [],
): boolean {
  return (
    requestWaitingOnAssignment(waiting, entry.assignment.id) !== null ||
    entry.assignment.status === "failed"
  );
}

/** A silent reply uses the Run's whole elapsed time, including waiting. */
export function silentRunLabel(run: RunEntry): string {
  if (!run.startedAt) return "Worked";
  return `Worked for ${formatDuration(Math.max(0, Date.parse(run.endedAt ?? run.createdAt) - Date.parse(run.startedAt)))}`;
}

/* ---- Activity ---- */

/** Which reply's Activity to show: the one under way, else the latest; or one turn's own. */
export type ConversationActivitySelection =
  | { readonly kind: "latest" }
  | { readonly key: string; readonly kind: "turn" }
  | { readonly kind: "run"; readonly runId: string };

/**
 * What one reply did, as Activity shows it. A message that joins a Run splits
 * it into stretches around that message, and only the last of them carries
 * the reply; so a reply's Activity is every stretch of its Run since the reply
 * before it, gathered into one turn. Nothing the Run did is left in a stretch
 * that no reply leads to.
 */
export interface ConversationActivity {
  /** The key of the turn it ends with: the reply's, or the one still at work. */
  readonly key: string;
  /** Every turn it gathers, so that any of their keys finds it. */
  readonly keys: readonly string[];
  /** The reply is still under way: being written, waiting on the reader, or stopping. */
  readonly live: boolean;
  readonly reply: MessageEntry | null;
  /** What it did and said on the way, in order: `conversationTurn`'s steps of `turn`. */
  readonly steps: readonly WorkEntry[];
  /** Its stretches as one turn, which draws those steps with the reply's own state. */
  readonly turn: Turn;
}

/** Every reply's Activity in a conversation, in the order the replies stand. */
export function conversationActivities(
  groups: readonly TranscriptGroup[],
): readonly ConversationActivity[] {
  interface Gathering {
    readonly keys: string[];
    last: number;
    readonly turns: Turn[];
  }
  const gathered: Gathering[] = [];
  // Each Run's stretches since its last reply, which the next reply ends.
  const open = new Map<string, Gathering>();
  groups.forEach((group, index) => {
    if (group.kind !== "turn") return;
    const { runId } = group.turn;
    let exchange = runId === null ? undefined : open.get(runId);
    if (!exchange) {
      exchange = { keys: [], last: index, turns: [] };
      gathered.push(exchange);
    }
    exchange.keys.push(group.key);
    exchange.turns.push(group.turn);
    exchange.last = index;
    if (runId === null) return;
    if (group.turn.reply === null) open.set(runId, exchange);
    else open.delete(runId);
  });
  return gathered
    .sort((left, right) => left.last - right.last)
    .map(({ keys, turns }) => {
      const turn = joinedTurn(turns);
      return {
        key: keys.at(-1) ?? "",
        keys,
        live: turn.reply === null && turnState(turn) !== "settled",
        reply: turn.reply,
        steps: conversationTurn(turn).steps,
        turn,
      };
    });
}

/**
 * The Activity to show. The latest is the reply under way, or once there is
 * none the latest reply that did or said anything. A turn's own is the reply
 * whose stretches include it; null for a turn the transcript no longer holds.
 */
export function conversationActivityTurn(
  groups: readonly TranscriptGroup[],
  selection: ConversationActivitySelection,
): ConversationActivity | null {
  const activities = conversationActivities(groups);
  if (selection.kind === "turn") {
    return activities.find(({ keys }) => keys.includes(selection.key)) ?? null;
  }
  if (selection.kind === "run")
    return activities.findLast(({ turn }) => turn.runId === selection.runId) ?? null;
  return (
    activities.findLast(({ live }) => live) ??
    activities.findLast(({ reply, steps }) => reply !== null || steps.length > 0) ??
    null
  );
}

/**
 * Which reply's Activity holds a step on the way to it — a message said
 * there, or the record of a Request answered there — or null for a message
 * the conversation shows itself. A search or a link that names such a step
 * opens that Activity rather than the conversation. The answer is the key of
 * the turn the step is in: it already holds something, so the reply going on
 * does not rename it, as it can the stretch a reply has only just begun.
 */
export function conversationTurnRevealing(
  groups: readonly TranscriptGroup[],
  entryId: string,
): string | null {
  const activity = conversationActivities(groups).find(({ steps }) =>
    steps.some(({ id }) => id === entryId),
  );
  if (!activity) return null;
  const holding = groups.find(
    (group) =>
      group.kind === "turn" &&
      activity.keys.includes(group.key) &&
      group.turn.work.some(({ id }) => id === entryId),
  );
  return holding?.key ?? null;
}

/** What a chat shows of what is loaded, whatever is under way in it. */
export function chatRows(entries: readonly TranscriptEntry[]): readonly ConversationRow[] {
  return conversationRows(groupTranscriptEntries(entries, { chat: true }), {
    atComputer: () => false,
    live: false,
    chat: true,
  });
}

/**
 * Whether a chat shows `entryId`, which it holds, nowhere: in no row, nor in a reply's Activity.
 * What a Run of its own came to is one. Only the whole transcript has it.
 */
export function chatLeavesOut(entries: readonly TranscriptEntry[], entryId: string): boolean {
  return (
    conversationTurnRevealing(groupTranscriptEntries(entries, { chat: true }), entryId) === null &&
    !chatRows(entries).some(({ group }) =>
      group.kind === "turn"
        ? [group.turn.reply, ...(group.turn.answers ?? [])].some((entry) => entry?.id === entryId)
        : group.entry.id === entryId,
    )
  );
}

/** A Run's stretches as one turn: the last one's state, and all they did in order. */
function joinedTurn(turns: readonly Turn[]): Turn {
  const [only] = turns;
  const last = turns.at(-1);
  if (!last || !only) throw new Error("A reply gathers at least one turn.");
  if (turns.length === 1) return only;
  const answers = turns.flatMap((turn) => turn.answers ?? []);
  const deferredWork = turns.flatMap((turn) => turn.deferredWork ?? []);
  return {
    ...last,
    ...(answers.length ? { answers } : {}),
    ...(deferredWork.length ? { deferredWork } : {}),
    assignments: turns.flatMap((turn) => turn.assignments),
    work: turns.flatMap((turn) => turn.work),
  };
}

/**
 * How far into a transcript its reader has been shown, by transcript item
 * position. Active intermediate messages hold back the watermark until a reply
 * or direct message settles their stretch, even if the Run continues.
 * A Run whose own entry is not loaded is under way while its turn still is.
 */
export function observedPosition(
  entries: readonly TranscriptEntry[],
  conversation: boolean,
  chat = false,
): string | null {
  let unshown: bigint | null = null;
  if (conversation) {
    const runs = new Map<string, RunEntry>();
    const direct = new Map<string, bigint>();
    for (const entry of entries) {
      if (
        entry.kind === "message" &&
        entry.direct === true &&
        entry.published !== false &&
        entry.runId &&
        entry.position !== undefined
      ) {
        const position = BigInt(entry.position);
        if (position > (direct.get(entry.runId) ?? -1n)) direct.set(entry.runId, position);
      }
      if (entry.kind === "run" && entry.runId !== null) runs.set(entry.runId, entry);
    }
    for (const group of groupTranscriptEntries(entries, { chat })) {
      if (group.kind !== "turn") continue;
      const run = group.turn.runId === null ? undefined : runs.get(group.turn.runId);
      const underWay = run
        ? !isTerminalRunEntryStatus(run.status)
        : turnState(group.turn) !== "settled";
      // A turn that has answered shows what it wrote, though its Run goes on.
      if (!underWay || group.turn.reply !== null) continue;
      for (const entry of group.turn.work) {
        if (entry.kind !== "message" || entry.position === undefined) continue;
        if (group.turn.answers?.includes(entry)) continue;
        const position = BigInt(entry.position);
        // A direct message makes the preceding stretch observable while its Run continues.
        if (position <= (direct.get(entry.runId ?? "") ?? -1n)) continue;
        if (unshown === null || position < unshown) unshown = position;
      }
    }
  }
  let furthest: bigint | null = null;
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.published === false || entry.streaming === true) continue;
    if (entry.position === undefined) continue;
    const position = BigInt(entry.position);
    if (unshown !== null && position >= unshown) continue;
    if (furthest === null || position > furthest) furthest = position;
  }
  return furthest === null ? null : furthest.toString();
}

/** Only published messages the transcript shows can be missed by its reader. */
export function incomingTranscriptMessages(
  entries: readonly TranscriptEntry[],
  viewerUserId: string | null,
  conversation: boolean,
  chat = false,
): readonly (MessageEntry & { readonly position: string })[] {
  // A turn's intermediate messages are inside its steps. Only its reply, and in a
  // chat what it says on the way, is a message in the conversation.
  const messages = conversation
    ? conversationRows(groupTranscriptEntries(entries, { chat }), {
        live: false,
        atComputer: () => false,
        chat,
      }).flatMap(({ group }) =>
        group.kind === "message"
          ? [group.entry]
          : group.kind === "turn"
            ? [
                ...(group.turn.answers ?? []),
                ...(group.turn.reply !== null ? [group.turn.reply] : []),
              ]
            : [],
      )
    : entries.filter((entry): entry is MessageEntry => entry.kind === "message");
  return messages.filter(
    (entry): entry is MessageEntry & { readonly position: string } =>
      entry.kind === "message" &&
      entry.position !== undefined &&
      entry.published !== false &&
      entry.streaming !== true &&
      !(entry.author.kind === "human" && entry.author.userId === viewerUserId),
  );
}

/** What a turn did and wrote on the way to its reply. */
function stepsOf(turn: Turn): readonly WorkEntry[] {
  const answers = turn.answers;
  if (turn.reply === null && (!answers || answers.length === 0)) return turn.work;
  const visible = new Set<WorkEntry>([
    ...(answers ?? []),
    ...(turn.reply !== null ? [turn.reply] : []),
  ]);
  return turn.work.filter((entry) => !visible.has(entry));
}

function isProducing(entry: WorkEntry): boolean {
  return (
    (entry.kind === "tool" && entry.state === "running") ||
    (entry.kind === "node" && entry.status === "running") ||
    (entry.kind === "reasoning" && entry.state === "streaming") ||
    (entry.kind === "message" && entry.streaming === true)
  );
}

/**
 * A turn's status line, in words alone. What the work consisted of, and which
 * of its steps failed, is in the groups and steps the line opens, each of
 * which says its own failures. A Run that failed says so below the turn.
 */
export interface WorkSummary {
  /**
   * While live, "Working", or why the turn is not working (stopping, waiting
   * for the person, queued, starting, running on in the background); once
   * settled, how long it took.
   */
  readonly label: string;
  /**
   * When the work under way began, set only while the turn is plainly working:
   * the line reads "Working · 12s" and ticks. What the agent is
   * doing at that moment is the trace's live row, so the line never says it again.
   */
  readonly since?: string;
  readonly state: TurnState;
  /**
   * The agent is plainly at work, which a turn that is stopping, waiting,
   * queued, starting or running on in the background is not: the one case in
   * which the line is drawn as live.
   */
  readonly working?: true;
}

/**
 * A task's turn's status line, or null when it has none. The line stands while
 * the turn is under way, when it has steps to open, and when its Run ended
 * without a reply. A turn with just one answer needs no disclosure.
 */
export function workSummary(turn: Turn): WorkSummary | null {
  const { run } = turn;
  const state = turnState(turn);
  const silent = run?.status === "completed" && run.replyMessageId === null;
  if (state === "settled" && !turnFolds(turn) && !silent) return null;
  if (run?.status === "queued" && turn.inputQueuePaused) return { label: "Queued", state };
  if (state !== "settled") {
    if (!turnWorking(turn)) return { label: liveLabel(turn, state), state };
    const start = turn.since ?? run?.startedAt ?? run?.createdAt;
    const waited = start ? waitingTime(turn.work)(Date.parse(start)) : 0;
    const since = start && waited ? new Date(Date.parse(start) + waited).toISOString() : start;
    return { label: "Working", ...(since ? { since } : {}), state, working: true };
  }
  // Use the whole run when its clock is known, falling back to the visible step span.
  const steps = stepsOf(turn);
  const duration = workDuration(steps, turn.deferredWork, turn.responseRuns ?? (run ? [run] : []));
  const deferredOnlyThinking = (turn.deferredWork ?? []).every(
    (entry) => entry.onlyThinking === true,
  );
  const onlyThinking =
    (steps.length > 0 || (turn.deferredWork?.length ?? 0) > 0) &&
    deferredOnlyThinking &&
    steps.every((entry) => entry.kind === "reasoning");
  const verb = onlyThinking ? "Thought" : "Worked";
  return {
    label: foldedSubagentSummary(
      silent && run.endedAt ? silentRunLabel(run) : duration ? `${verb} for ${duration}` : verb,
      turnSubagentCount(turn),
      turn.assignments.length,
    ),
    state,
  };
}

/**
 * Where a live turn's latest step happened. A failed step that never reached
 * the computer is not the agent being there. A phone's action leaves its name
 * to the place beside it, so the live line says the name only once.
 */
export type TurnComputer = ComputerPlace & { readonly action: string };

export function turnComputer(turn: Turn): TurnComputer | null {
  if (turnState(turn) !== "live") return null;
  const latest = turn.work.findLast((entry): entry is ToolEntry => entry.kind === "tool");
  const place = latest ? computerPlace(latest) : null;
  if (!latest || !place || toolTone(latest) === "error") return null;
  return {
    ...place,
    action:
      latest.state === "running" && isComputerUseCall(latest)
        ? place.kind === "phone" && latest.integration?.effect === "read"
          ? "Looking"
          : toolPresentation(latest).activeLabel
        : place.kind === "app"
          ? `Using ${place.app}`
          : "Using",
  };
}

/** What the latest turn under way is doing, in its own live line's words; null when none is. */
export function liveTurnWords(groups: readonly TranscriptGroup[]): string | null {
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (group?.kind !== "turn") continue;
    const state = turnState(group.turn);
    if (state !== "settled") return liveLabel(group.turn, state);
  }
  return null;
}

function liveLabel(turn: Turn, state: Exclude<TurnState, "settled">): string {
  if (state === "stopping") return "Stopping";
  if (state === "waiting") return "Waiting for you";
  // The turn is over; what it started runs on in the background.
  if (turn.run?.background) {
    const live = turn.work.filter(
      (entry) => entry.kind === "node" && entry.status === "running",
    ).length;
    return live > 0 ? `Background · ${countNoun(live, "task")}` : "Background";
  }
  const computer = turnComputer(turn);
  if (computer) {
    if (computer.kind === "phone") {
      const preposition =
        computer.action === "Using" ? " " : computer.action === "Looking" ? " at " : " on ";
      return `${computer.action}${preposition}${computer.computer}`;
    }
    return `${computer.action} on ${computer.computer}`;
  }
  for (let index = turn.work.length - 1; index >= 0; index -= 1) {
    const entry = turn.work[index];
    if (entry?.kind === "tool" && entry.state === "running") {
      return toolPresentation(entry).activeLabel;
    }
    if (entry?.kind === "reasoning" && entry.state === "streaming") return "Thinking";
    // A running subagent says what it is doing on its own row and in Running
    // now; the turn's line says what the agent itself is doing.
    if (entry?.kind === "node" && entry.status === "running" && entry.nodeKind === "task")
      return entry.title;
  }
  for (let index = turn.work.length - 1; index >= 0; index -= 1) {
    const entry = turn.work[index];
    if (entry?.kind !== "message") break;
    if (entry.streaming === true) return "Writing";
  }
  const startHold = turnStartHold(turn);
  if (startHold !== null) return startHold;
  if (turn.run?.status === "queued" || turn.run?.status === "starting") return "Starting";
  return "Working";
}

/**
 * The turn is under way and only its own work holds it: it is not stopping,
 * waiting on the person, queued, starting, or running on in the background
 * after its turn ended. Each of those is said by the status line instead.
 */
function turnWorking(turn: Turn): boolean {
  const status = turn.run?.status;
  return (
    turnState(turn) === "live" &&
    turn.run?.background !== true &&
    status !== "queued" &&
    status !== "starting"
  );
}

/**
 * From the first thing the agent did to the last, less what it waited on a
 * person for. A decision is the person's, so its receipt bounds no work: it
 * can come long after a durable Request let the Run finish.
 */
function workDuration(
  work: readonly WorkEntry[],
  deferredWork: readonly TurnDeferredWork[] | undefined,
  runs: readonly RunEntry[],
): string | null {
  // Completed returns can be hours apart. Sum only the individual working intervals.
  const spans: [number, number][] = [];
  for (const run of runs) {
    if (!run.endedAt) continue;
    const start = Date.parse(run.startedAt ?? run.createdAt);
    const end = Date.parse(run.endedAt);
    if (end >= start) spans.push([start, end]);
  }
  if (spans.length !== runs.length || !spans.length) {
    let first = Infinity;
    let last = -Infinity;
    const include = (from?: string, to?: string | null) => {
      if (from && Date.parse(from) < first) first = Date.parse(from);
      if (to && Date.parse(to) > last) last = Date.parse(to);
    };
    for (const entry of work) {
      if (entry.kind !== "request")
        include(
          entry.createdAt,
          ("completedAt" in entry ? entry.completedAt : null) ?? entry.createdAt,
        );
    }
    for (const entry of deferredWork ?? []) include(entry.startedAt, entry.endedAt);
    if (last < first) return null;
    spans.splice(0, spans.length, [first, last]);
  }
  const waited = waitingTime(work);
  let elapsed = 0;
  for (const [start, end] of spans) elapsed += end - start - waited(start, end);
  return formatDuration(elapsed);
}

/** Count overlapping waits once, across successive runs or up to the live clock. */
function waitingTime(work: readonly WorkEntry[]) {
  const waits = work
    .flatMap((entry) =>
      entry.kind === "request" && entry.waitedSince !== undefined
        ? [[Date.parse(entry.waitedSince), Date.parse(entry.createdAt)] as const]
        : [],
    )
    .filter(([from, to]) => to > from)
    .sort(([a], [b]) => a - b);
  let index = 0;
  return (start: number, end = Infinity) => {
    let waited = 0;
    let counted = start;
    while (index < waits.length) {
      const [from, to] = waits[index]!;
      if (from >= end) break;
      waited += Math.max(0, Math.min(to, end) - Math.max(counted, from));
      counted = Math.max(counted, to);
      if (to > end) break;
      index++;
    }
    return waited;
  };
}

function countNoun(count: number, noun: string): string {
  const plural = noun === "search" ? "searches" : `${noun}s`;
  return `${count} ${count === 1 ? noun : plural}`;
}

/* ---- The trace ---- */

/**
 * One thing that happened in a turn, as its own row: something the agent
 * wrote, a thought, a step (a tool call, or the receipt of a Request it made),
 * a browser tab it entered, a background task, or a subagent. Every row but a
 * note and a place carries the head it is drawn with.
 *
 * A row is named by its entry, so its key holds while the turn streams and a
 * row a reader opened stays open.
 */
export type WorkRow =
  | { readonly entry: MessageEntry; readonly key: string; readonly kind: "note" }
  | {
      readonly entry: ReasoningEntry;
      readonly head: ActivityStepHead;
      readonly key: string;
      readonly kind: "reasoning";
    }
  | {
      readonly entry: RequestReceiptEntry | ToolEntry;
      readonly head: ActivityStepHead;
      readonly key: string;
      readonly kind: "step";
    }
  /** Where the Run began acting in a browser tab, an app or a phone: a point in the trace, not a span. */
  | { readonly entry: PlaceEntry; readonly key: string; readonly kind: "place" }
  /** A background task. */
  | {
      readonly entry: NodeEntry;
      readonly head: ActivityStepHead;
      readonly key: string;
      readonly kind: "task";
    }
  /** A subagent's card, standing where it started. */
  | {
      readonly entry: NodeEntry;
      readonly head: ActivityStepHead;
      readonly key: string;
      readonly kind: "subagent";
    };

/**
 * A row that can be part of a stretch of work: everything but what the agent
 * wrote and a subagent's card, which each stand between stretches.
 */
export type StretchRow = Exclude<WorkRow, { kind: "note" | "subagent" }>;

/**
 * A turn's work as rows, one for each entry, in the order it happened. A
 * thought with nothing visible in it — a model that does not think aloud, or
 * one whose thinking is redacted — leaves no row. `active` is whether the
 * trace is still live: in one that is not, a call or a thought the Run left
 * open reads as stopped short, not as under way.
 */
export function workRows(
  work: readonly WorkEntry[],
  { active = true }: { readonly active?: boolean } = {},
): WorkRow[] {
  const rows: WorkRow[] = [];
  for (const entry of work) {
    switch (entry.kind) {
      case "message":
        rows.push({ entry, key: `note:${entry.id}`, kind: "note" });
        break;
      case "reasoning":
        // A thought with nothing to read draws no row, arriving or done: a
        // model that hides its thinking leaves no blank line, and a stretch
        // never loses the row its key was made from.
        if (!hasVisibleReasoning(entry)) break;
        rows.push({
          entry,
          head: activityStepHead(entry, { active }),
          key: `reasoning:${entry.id}`,
          kind: "reasoning",
        });
        break;
      case "place":
        rows.push({ entry, key: `place:${entry.id}`, kind: "place" });
        break;
      case "node": {
        const row = { entry, head: nodeHead(entry), key: `subagent:${entry.id}` };
        rows.push(
          entry.nodeKind === "task" ? { ...row, kind: "task" } : { ...row, kind: "subagent" },
        );
        break;
      }
      case "request":
        rows.push({ entry, head: activityStepHead(entry), key: `step:${entry.id}`, kind: "step" });
        break;
      case "tool":
        rows.push({
          entry,
          head: toolRowHead(entry, active),
          key: `step:${entry.id}`,
          kind: "step",
        });
        break;
    }
  }
  return rows;
}

/**
 * A step's head as its row draws it. A Computer use step whose own words do
 * not say where it happened names the app and the computer beside them, since
 * nothing around the row does.
 */
function toolRowHead(tool: ToolEntry, active: boolean): ActivityStepHead {
  const head = activityStepHead(tool, { active });
  if (head.detail || computerPlace(tool) === null) return head;
  return { ...head, detail: computerStepPlace(tool), detailKind: "prose" };
}

/** Whether a reasoning entry carries text worth showing (or truncated text to fetch on open). */
export function hasVisibleReasoning(
  entry: Pick<ReasoningEntry, "previewTruncated" | "text">,
): boolean {
  return entry.text.trim().length > 0 || entry.previewTruncated === true;
}

/**
 * A stretch of two or more rows of work, drawn as one line: a sentence that
 * says what the stretch did, which opens to list its rows. A stretch is what
 * lies between two things the agent wrote, or a subagent's card.
 */
export interface WorkGroup {
  /** `group:` and its first row's key, so it holds as the stretch grows. */
  readonly key: string;
  readonly rows: readonly StretchRow[];
  /** "Read 2 files and ran 2 commands": what the stretch did, in one sentence. */
  readonly summary: string;
  /** The glyph of the kind of work that says most of it; `asterisk` for a stretch that only thought. */
  readonly icon: ActivityIcon;
  /** The first three tabs, apps or phones it worked in, for the marks beside its sentence. */
  readonly places: readonly PlaceEntry[];
  /** How many of its steps reported an error, which the line says beside its sentence. */
  readonly errors: number;
  /**
   * Set on the stretch under way in a live turn: the head of what it is doing
   * now, and the line of its latest thought when that says something more. A
   * live stretch draws as that head until it is opened.
   */
  readonly live: {
    readonly head: ActivityStepHead;
    readonly thought: string | null;
  } | null;
}

/**
 * One item of a trace as it is drawn: a row on its own, a stretch folded into
 * a group, or, at the end of a live turn that is doing nothing visible, the
 * line that says it is thinking.
 */
export type TraceItem =
  | { readonly key: string; readonly kind: "row"; readonly row: WorkRow }
  | { readonly group: WorkGroup; readonly key: string; readonly kind: "group" }
  | { readonly key: string; readonly kind: "thinking"; readonly label: string };

const thinkingHead: ActivityStepHead = {
  detail: "",
  detailKind: "prose",
  duration: null,
  errors: 0,
  icon: "asterisk",
  label: "Thinking",
  tone: "running",
};

/**
 * How a trace is drawn, the same way wherever it is: a turn under its status
 * line, a subagent's steps, a reply's Activity.
 *
 * What the agent wrote and a subagent's card each stand alone. Between them,
 * a stretch of one row is that row, and a stretch of two or more is a group.
 * While the agent is at work the trace's last stretch is a group whatever its
 * length, so its key holds as it grows, and it carries what it is doing now.
 * A visible group of working subagents speaks for itself. A trace at work
 * that ends anywhere else ends with a line that says it is
 * thinking, or that it is waiting on its subagents when they are all that is
 * at work.
 *
 * `turn` is the turn the rows are from, or null for rows drawn without one;
 * `active` is whether they are still live, which a turn says for itself. A
 * turn that is stopping, waiting on the person, queued, starting or running on
 * in the background is not at work: its status line says why, and its trace
 * reads as what it has done so far. Neither is a turn whose latest word is
 * not among the rows, as when a reply's Activity leaves the reply out: what
 * the agent is doing now is writing it, somewhere else. `waitingOn` counts
 * subagents still running that are drawn beside the trace rather than as its
 * rows.
 */
export function turnTrace(
  rows: readonly WorkRow[],
  turn: Turn | null,
  {
    active = turn !== null && turnState(turn) !== "settled",
    waitingOn = 0,
  }: { readonly active?: boolean; readonly waitingOn?: number } = {},
): TraceItem[] {
  const latest = turn?.work.at(-1);
  const writingElsewhere = latest?.kind === "message" && rows.at(-1)?.entry !== latest;
  const working = active && (turn === null || turnWorking(turn)) && !writingElsewhere;
  const idle = working ? thinkingLabel(rows, waitingOn) : null;
  const items: TraceItem[] = [];
  let stretch: StretchRow[] = [];
  const flush = (live: boolean) => {
    const [only] = stretch;
    if (only === undefined) return;
    // A group's item takes its first row's key, which no other item in the
    // trace carries: a live stretch of one step settling into that step's row
    // stays the same item, and its place in the list does not redraw.
    if (stretch.length === 1 && !live) items.push({ key: only.key, kind: "row", row: only });
    else
      items.push({ group: workGroup(stretch, live ? idle : null), key: only.key, kind: "group" });
    stretch = [];
  };
  for (const row of rows) {
    if (row.kind === "note" || row.kind === "subagent") {
      flush(false);
      items.push({ key: row.key, kind: "row", row });
    } else {
      stretch.push(row);
    }
  }
  flush(working);
  const last = items.at(-1);
  const underWay =
    last?.kind === "group"
      ? last.group.live !== null
      : last?.kind === "row" && last.row.kind === "note" && last.row.entry.streaming === true;
  if (idle !== null && !underWay) items.push({ key: "thinking", kind: "thinking", label: idle });
  return items;
}

/** What a trace at work with nothing under way at its end is doing: thinking, or waiting on its subagents. */
function thinkingLabel(rows: readonly WorkRow[], waitingOn: number): string | null {
  const subagents =
    waitingOn +
    rows.filter((row) => row.kind === "subagent" && row.entry.status === "running").length;
  // A background task runs on by itself: it is not the agent doing something.
  const producing = rows.some(
    (row) => row.kind !== "subagent" && row.kind !== "task" && isProducing(row.entry),
  );
  if (!subagents || producing) return "Thinking";
  if (!waitingOn && rows.at(-1)?.kind === "subagent") return null;
  return `Waiting on ${countNoun(subagents, "subagent")}`;
}

/** `idle` is set for the stretch under way: what it is doing when no step of it is going. */
function workGroup(rows: readonly StretchRow[], idle: string | null): WorkGroup {
  const [first] = rows;
  if (first === undefined) throw new Error("A stretch of work has at least one row");
  const errors = rows.filter(isStep).reduce((sum, row) => sum + row.head.errors, 0);
  const places = new Map<string, PlaceEntry>();
  for (const row of rows) if (row.kind === "place") places.set(row.entry.tabId, row.entry);
  const { icon, summary } = stretchSummary(rows);
  return {
    errors,
    icon,
    key: `group:${first.key}`,
    live: idle === null ? null : stretchLive(rows, idle),
    places: [...places.values()].slice(0, 3),
    rows,
    summary,
  };
}

/**
 * What a stretch under way is doing now: the newest thing still going, a tool
 * call running or a thought arriving; else `idle`, thinking or waiting on its
 * subagents, never a step it already finished. A background task runs on by
 * itself, so it is never what the agent is doing now. A thought arriving is
 * the head itself, in its own words. Otherwise the latest thought's line
 * stands above the head, saying why.
 */
function stretchLive(rows: readonly StretchRow[], idle: string): NonNullable<WorkGroup["live"]> {
  const going = rows.findLast(
    (row) =>
      (row.kind === "step" && row.head.tone === "running") ||
      (row.kind === "reasoning" && row.entry.state === "streaming"),
  );
  if (going?.kind === "reasoning") return { head: going.head, thought: null };
  const head =
    going?.kind === "step"
      ? going.head
      : idle === thinkingHead.label
        ? thinkingHead
        : { ...thinkingHead, label: idle };
  const thought = rows.findLast(
    (row): row is Extract<StretchRow, { kind: "reasoning" }> => row.kind === "reasoning",
  );
  const line = thought ? liveThoughtLine(thought.entry.text) : "";
  return { head, thought: line && line !== head.label ? line : null };
}

/** A step the agent took: a tool call, a Request's receipt, or a background task. */
function isStep(row: StretchRow): row is Extract<StretchRow, { kind: "step" | "task" }> {
  return row.kind === "step" || row.kind === "task";
}

/* ---- What a stretch did, in one sentence ---- */

/**
 * The kinds of step a stretch's sentence counts together. Everything that is
 * not one of the named kinds — Opensteer's own tools, an MCP server's, a
 * Request's receipt, a background task — is one more action. Finding tools,
 * like those, is said only when there is little else to say.
 */
type StretchAction =
  | "browser"
  | "command"
  | "computer"
  | "delegate"
  | "edit"
  | "integration"
  | "lookup"
  | "other"
  | "read"
  | "search"
  | "web-page"
  | "web-search";

function stretchAction(row: StretchRow): StretchAction | null {
  if (row.kind === "reasoning") return null;
  // A page is where browser work happened; a window or a phone, Computer use.
  if (row.kind === "place") return row.entry.site === null ? "computer" : "browser";
  if (row.kind === "task" || row.entry.kind === "request") return "other";
  switch (toolPresentation(row.entry).kind) {
    case "browser":
      return "browser";
    case "command":
      return "command";
    case "computer":
      return "computer";
    case "delegate":
      return "delegate";
    case "edit":
      return "edit";
    case "integration-call":
      return "integration";
    case "integration-lookup":
      return "lookup";
    case "list":
    case "search":
      return "search";
    case "read":
      return "read";
    case "web-page":
      return "web-page";
    case "web-search":
      return "web-search";
    default:
      return "other";
  }
}

/** What leads a sentence: what changed things first, what looked around next, the rest last. */
function stretchActionPriority(action: StretchAction): number {
  switch (action) {
    case "browser":
    case "command":
    case "computer":
    case "delegate":
    case "edit":
      return 0;
    case "lookup":
    case "other":
      return 2;
    default:
      return 1;
  }
}

/** One clause of a stretch's sentence, and the glyph it would lead the line with. */
interface StretchClause {
  /** How many of the stretch's steps the clause speaks for; a place is no step. */
  readonly count: number;
  readonly icon: ActivityIcon;
  readonly label: string;
}

/**
 * A stretch in one sentence. Its steps are counted by kind, and the two kinds
 * that say most lead, in the order they first happened: "Read 2 files and ran
 * 2 commands". Whatever else it did is a count at the end — "and took 3 other
 * actions" — so the line stays one line however long the stretch. Thoughts
 * are said only for a stretch that did nothing else: "Thought for 12s".
 */
function stretchSummary(rows: readonly StretchRow[]): {
  readonly icon: ActivityIcon;
  readonly summary: string;
} {
  const byAction = new Map<StretchAction, StretchRow[]>();
  for (const row of rows) {
    const action = stretchAction(row);
    if (action === null) continue;
    const members = byAction.get(action);
    if (members) members.push(row);
    else byAction.set(action, [row]);
  }
  if (byAction.size === 0) {
    const thought = rows.reduce(
      (sum, row) => sum + (row.kind === "reasoning" ? (elapsedMilliseconds(row.entry) ?? 0) : 0),
      0,
    );
    const duration = significant(thought);
    return { icon: "asterisk", summary: duration ? `Thought for ${duration}` : "Thought" };
  }
  const clauses = [...byAction].map(([action, members], index) => ({
    ...stretchClause(action, members),
    index,
    priority: stretchActionPriority(action),
  }));
  const leading = [...clauses]
    .sort((left, right) => left.priority - right.priority || left.index - right.index)
    .slice(0, 2);
  const said = [...leading].sort((left, right) => left.index - right.index);
  const steps = rows.filter((row) => row.kind !== "reasoning" && row.kind !== "place").length;
  const rest = steps - said.reduce((sum, clause) => sum + clause.count, 0);
  const labels = said.map((clause) => clause.label);
  if (rest > 0) labels.push(`Took ${countNoun(rest, "other action")}`);
  return { icon: leading[0]?.icon ?? "sparkles", summary: joinClauses(labels) };
}

function stretchClause(action: StretchAction, members: readonly StretchRow[]): StretchClause {
  const tools = members.flatMap((row) =>
    row.kind === "step" && row.entry.kind === "tool" ? [row.entry] : [],
  );
  const count = members.filter((row) => row.kind !== "place").length;
  switch (action) {
    case "read":
      return { count, icon: "file", label: `Read ${countNoun(fileCount(tools), "file")}` };
    case "edit":
      return { count, icon: "pencil", label: `Edited ${countNoun(fileCount(tools), "file")}` };
    case "search":
      return { count, icon: "search", label: `Searched code ${times(count)}` };
    case "command":
      return { count, icon: "terminal", label: `Ran ${countNoun(count, "command")}` };
    case "web-search":
      return { count, icon: "globe", label: `Searched the web ${times(count)}` };
    case "web-page":
      return { count, icon: "globe", label: `Read ${countNoun(count, "web page")}` };
    case "delegate":
      return { count, icon: "share", label: `Ran ${countNoun(count, "subagent")}` };
    case "lookup":
      return { count, icon: "puzzle", label: `Looked up tools ${times(count)}` };
    case "browser": {
      const sites = [
        ...new Set(
          members.flatMap((row) =>
            row.kind === "place"
              ? [
                  (row.entry.site ? pageSiteLabel(row.entry.site) : null) ||
                    row.entry.title ||
                    "Page",
                ]
              : [],
          ),
        ),
      ];
      return {
        count,
        icon: "browser",
        label: `Used ${sites.length ? namesList(sites) : "the browser"}`,
      };
    }
    case "computer":
      return { count, icon: "laptop", label: `Used ${computerNames(members, tools)}` };
    case "integration": {
      const names = [
        ...new Set(
          tools.flatMap((tool) => (tool.integration ? [tool.integration.integration] : [])),
        ),
      ];
      return {
        count,
        icon: "puzzle",
        label: names.length
          ? `Used ${namesList(names)}`
          : `Called ${countNoun(count, "plugin tool")}`,
      };
    }
    case "other": {
      const heads = members.flatMap((row) => (row.kind === "place" ? [] : [row.head]));
      const [head] = heads;
      const [only] = members;
      // One tool call says itself: "Sent a message". A task's title or a
      // Request's is a name, not a thing done, so those are counted.
      if (
        members.length === 1 &&
        head !== undefined &&
        only?.kind === "step" &&
        only.entry.kind === "tool"
      )
        return { count, icon: head.icon, label: head.label };
      const label = members.every((row) => row.kind === "task")
        ? `Ran ${countNoun(count, "background task")}`
        : members.every((row) => row.kind === "step" && row.entry.kind === "request")
          ? `${members.some((row) => row.entry.kind === "request" && row.entry.unanswered) ? "Made" : "Answered"} ${countNoun(count, "request")}`
          : `Took ${countNoun(count, "action")}`;
      return { count, icon: head?.icon ?? "sparkles", label };
    }
  }
}

/**
 * The apps and phones a Computer use stretch worked in. Apps on one Mac name
 * that Mac once: "Slack and Notes on Alex's MacBook Pro". A window or phone
 * the Run entered names it when no step does.
 */
function computerNames(members: readonly StretchRow[], tools: readonly ToolEntry[]): string {
  const places = new Map<string, ComputerPlace>();
  for (const tool of tools) {
    const place = computerPlace(tool);
    if (place === null) continue;
    places.set(
      place.kind === "phone"
        ? `phone:${place.runnerId}`
        : `${place.bundleId}\u0000${place.runnerId}`,
      place,
    );
  }
  const found = [...places.values()];
  if (found.length === 0) {
    const titles = [
      ...new Set(members.flatMap((row) => (row.kind === "place" ? [row.entry.title] : []))),
    ].filter(Boolean);
    return titles.length ? namesList(titles) : "a computer";
  }
  const [first] = found;
  if (
    first?.kind === "app" &&
    found.every((place) => place.kind === "app" && place.runnerId === first.runnerId)
  )
    return `${namesList(found.map((place) => (place.kind === "app" ? place.app : "")))} on ${first.computer}`;
  return namesList([
    ...new Set(
      found.map((place) =>
        place.kind === "phone" ? place.computer : `${place.app} on ${place.computer}`,
      ),
    ),
  ]);
}

/** Files a stretch's reads or edits touched, each once; a step that names none counts as one. */
function fileCount(tools: readonly ToolEntry[]): number {
  const paths = new Set<string>();
  let unnamed = 0;
  for (const tool of tools) {
    const touched = toolPresentation(tool).paths;
    if (touched.length === 0) unnamed += 1;
    for (const path of touched) paths.add(path);
  }
  return paths.size + unnamed;
}

function times(count: number): string {
  return count === 1 ? "once" : `${count} times`;
}

/** Two names joined; more as the first two and how many others. */
function namesList(names: readonly string[]): string {
  return names.length > 2
    ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`
    : names.join(" and ");
}

/**
 * Clauses as one sentence: the first keeps its capital, the rest continue it.
 * A clause that opens on a name — "GitHub", "PR" — keeps the name's case. When
 * a clause joins names of its own, a comma before the last "and" keeps the
 * clauses apart: "Used westelm.com and ikea.com, and ran 2 commands".
 */
function joinClauses(labels: readonly string[]): string {
  const clauses = labels.map((label, index) =>
    index === 0 ? label : label.replace(/^[A-Z][a-z]*\b/u, (word) => word.toLowerCase()),
  );
  const last = clauses.pop();
  if (last === undefined) return "";
  if (clauses.length === 0) return last;
  const serial = [...clauses, last].some((clause) => clause.includes(" and "));
  return `${clauses.join(", ")}${serial ? "," : ""} and ${last}`;
}

/**
 * The items an open trace draws: its latest, where the story is, with how
 * many earlier ones wait behind one control. A group is one item. A kept entry
 * extends the window back to the item that holds it, inside a group or not.
 * Keep the finished reply last, outside the step limit, even if a tool
 * finished after it. Its key stays the same when the steps open or close.
 */
export function traceWindow(
  items: readonly TraceItem[],
  {
    showAll,
    keep,
    replyIds,
  }: {
    readonly showAll: boolean;
    readonly keep: string | null;
    /** Kept answer message IDs in order, with the terminal reply last when present. */
    readonly replyIds?: readonly string[] | undefined;
  },
): { items: readonly TraceItem[]; hidden: number } {
  const terminalId = replyIds?.at(-1);
  const answer =
    terminalId === undefined
      ? undefined
      : items.findLast(
          (item) =>
            item.kind === "row" && item.row.kind === "note" && item.row.entry.id === terminalId,
        );
  const ordered =
    answer && answer !== items.at(-1)
      ? [...items.filter((item) => item !== answer), answer]
      : items;
  const stepCount = answer ? ordered.length - 1 : ordered.length;
  let hidden = showAll ? 0 : Math.max(0, stepCount - traceWindowItems);
  if (keep !== null && hidden > 0) {
    const index = ordered.findIndex((item) => traceHolds(item, keep));
    if (index >= 0) hidden = Math.min(hidden, index);
  }
  if (hidden === 0) return { items: ordered, hidden: 0 };
  const earlierReplyIds = replyIds && replyIds.length > 1 ? new Set(replyIds.slice(0, -1)) : null;
  if (!earlierReplyIds) {
    return { items: ordered.slice(hidden), hidden };
  }
  const preserved: TraceItem[] = [];
  for (let index = 0; index < hidden; index += 1) {
    const item = ordered[index]!;
    if (item.kind === "row" && item.row.kind === "note" && earlierReplyIds.has(item.row.entry.id)) {
      preserved.push(item);
    }
  }
  if (preserved.length === 0) {
    return { items: ordered.slice(hidden), hidden };
  }
  return { items: [...preserved, ...ordered.slice(hidden)], hidden: hidden - preserved.length };
}

// Bounds what a long turn mounts and redraws on each streamed step on a phone.
export const traceWindowItems = 30;

/**
 * Whether a trace item, or a group, draws the entry `entryId`: what a reveal
 * — a search hit, a link to a step — opens to show it.
 */
export function traceHolds(item: TraceItem | WorkGroup, entryId: string): boolean {
  if (!("kind" in item)) return item.rows.some((row) => row.entry.id === entryId);
  switch (item.kind) {
    case "row":
      return item.row.entry.id === entryId;
    case "group":
      return traceHolds(item.group, entryId);
    case "thinking":
      return false;
  }
}

/* ---- Steps ---- */

/**
 * One step's row, however the step was produced. Reasoning, tool calls and
 * resolved decisions reduce to the same shape, so a renderer never branches
 * on an entry kind to draw a head.
 */
export interface ActivityStepHead {
  detail: string;
  detailKind: "code" | "prose";
  duration: string | null;
  /** How many of the steps under this head reported an error. */
  errors: number;
  icon: ActivityIcon;
  label: string;

  surface?: ActivitySurface;
  tone: ActivityTone;
}

export function activityStepHead(
  entry: DelegationEntry | NodeEntry | ReasoningEntry | RequestReceiptEntry | ToolEntry,
  options?: { readonly active?: boolean },
): ActivityStepHead {
  switch (entry.kind) {
    case "node":
      return nodeHead(entry);
    case "delegation":
      return delegationHead(entry);
    case "request":
      return {
        detail: entry.outcome,
        detailKind: "prose",
        duration: null,
        errors: 0,
        icon:
          entry.declined || entry.unanswered
            ? "stop"
            : entry.succeeded === false
              ? "alert-circle"
              : "check-circle",
        label: entry.title,
        tone:
          entry.declined || entry.unanswered || entry.succeeded === false ? "stopped" : "decided",
      };
    case "reasoning":
      return reasoningHead(entry, options?.active ?? true);
    case "tool": {
      const presentation = toolPresentation(entry);
      const tone = toolTone(entry);
      const running = entry.state === "running" && options?.active !== false;
      return {
        detail: presentation.hint,
        detailKind: presentation.hintKind,
        duration: running ? null : significantDuration(entry),
        errors: tone === "error" ? 1 : 0,
        icon: presentation.icon,
        label: running ? presentation.activeLabel : presentation.label,
        ...(presentation.surface && entry.state === "done"
          ? { surface: presentation.surface }
          : {}),
        tone: running ? "running" : tone === "running" ? "stopped" : tone,
      };
    }
  }
}

/** A subagent's head: what it was asked to do, and how far it got. */
function nodeHead(node: NodeEntry): ActivityStepHead {
  const tone: ActivityTone =
    node.status === "running"
      ? "running"
      : node.status === "completed"
        ? "done"
        : node.status === "failed"
          ? "error"
          : "stopped";
  return {
    detail: node.model ?? "",
    detailKind: "prose",
    duration: significantDuration(node),
    errors: node.status === "failed" ? 1 : 0,
    icon: node.nodeKind === "task" ? "terminal" : "sparkles",
    label: node.nodeKind === "task" ? node.title : `Subagent: ${node.title}`,
    tone,
  };
}

function toolTone(tool: ToolEntry): ActivityTone {
  switch (tool.state) {
    case "failed": {
      const headline = computerUseHeadline(tool);
      return headline === null ||
        (tool.tool?.name.startsWith("computer.") &&
          !headline.includes("Stopped") &&
          !headline.includes("stopped"))
        ? "error"
        : "stopped";
    }
    case "stopped":
    case "declined":
      return "stopped";
    case "done":
      // A sign-in that came back without signing in must not read as done.
      return signInStep(tool)?.succeeded === false || cardUseFailed(tool) ? "stopped" : "done";
    default:
      return tool.state;
  }
}

function delegationHead(entry: DelegationEntry): ActivityStepHead {
  const title = entry.childThread.title;
  if (entry.delivery.status === "undeliverable") {
    return {
      detail: "This Thread can no longer receive the result.",
      detailKind: "prose",
      duration: null,
      errors: 1,
      icon: "alert-circle",
      label: `Could not deliver ${title}'s result`,
      tone: "error",
    };
  }
  if (entry.outcome === "failed") {
    return {
      detail: entry.failure?.ownerMessage ?? entry.failure?.message ?? entry.resultPreview ?? "",
      detailKind: "prose",
      duration: null,
      errors: 1,
      icon: "alert-circle",
      label: `${title} failed`,
      tone: "error",
    };
  }
  if (entry.outcome === "interrupted") {
    return {
      detail: entry.resultPreview ? firstLine(entry.resultPreview) : "",
      detailKind: "prose",
      duration: null,
      errors: 0,
      icon: "stop",
      label: `${title} stopped`,
      tone: "stopped",
    };
  }
  return {
    detail: entry.resultPreview ? firstLine(entry.resultPreview) : "Completed",
    detailKind: "prose",
    duration: null,
    errors: 0,
    icon: "check-circle",
    label: `${title} completed`,
    tone: "done",
  };
}

/**
 * A delegate call's words. Only a call that starts a subagent is a `delegate`
 * step a stretch counts as running one; one that waits on, writes to, reads or
 * stops a subagent is one more action. A step recorded before calls carried an
 * action started one.
 */
function delegateWords(action: string | undefined): {
  readonly activeLabel: string;
  readonly kind: "delegate" | "tool";
  readonly label: string;
} {
  switch (action) {
    case "wait":
      return { activeLabel: "Waiting on subagents", kind: "tool", label: "Waited on subagents" };
    case "message":
      return { activeLabel: "Messaging a subagent", kind: "tool", label: "Messaged a subagent" };
    case "resume":
      return { activeLabel: "Resuming a subagent", kind: "tool", label: "Resumed a subagent" };
    case "stop":
      return { activeLabel: "Stopping a subagent", kind: "tool", label: "Stopped a subagent" };
    case "output":
      return {
        activeLabel: "Checking background output",
        kind: "tool",
        label: "Checked background output",
      };
    default:
      return { activeLabel: "Running a subagent", kind: "delegate", label: "Ran a subagent" };
  }
}

/**
 * A reasoning trace's single-line preview across every model and harness:
 * extracts a leading bold `**Heading**` (Codex, Gemini/Antigravity, Muse) when
 * present, otherwise strips Markdown markup and returns the first clean sentence
 * (including CJK sentence punctuation).
 */
export function liveThoughtLine(markdown: string): string {
  const cleaned = markdown.replace(/<\/?thought>/giu, "");
  const heading = /^\s*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?:\n|$)/u.exec(cleaned)?.[1];
  // The first block only: lines wrapped inside a paragraph read on as one, but
  // a blank line, a list item or a heading starts something else.
  const lead = cleaned.trimStart();
  const first = /^#{1,6}[ \t]/u.test(lead)
    ? (lead.split(/\r?\n/u)[0] ?? "")
    : (lead.split(/\r?\n(?:[ \t]*\r?\n|(?=[ \t]*(?:#{1,6}|[-*+]|\d+\.)[ \t]))/u)[0] ?? "");
  const text = (heading ?? first)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+\.)[ \t]+/gmu, "")
    .replace(/`+|\*\*|__|~~/gu, "")
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?![\w*])/gu, "$1$2")
    .replace(/\s+/gu, " ")
    .trim();
  if (!text) return "";
  if (heading !== undefined) return text;
  // CJK sentences end in full-width marks with no space after them.
  const end = /[.?!]["'”’)]?(?=\s)|[。！？]["'”’）」』]?/u.exec(text);
  return end ? text.slice(0, end.index + end[0].length) : text;
}

/**
 * A thought's row says the thought: its line, else that it is thinking or
 * thought. How long it took is its duration, and its title once opened.
 */
function reasoningHead(entry: ReasoningEntry, active: boolean): ActivityStepHead {
  const streaming = active && entry.state === "streaming";
  return {
    detail: "",
    detailKind: "prose",
    duration: streaming ? null : significantDuration(entry),
    errors: 0,
    icon: "asterisk",
    label: liveThoughtLine(entry.text) || (streaming ? "Thinking" : "Thought"),
    tone: streaming ? "running" : "done",
  };
}

/**
 * What an opened thought is titled, its text being below it: "Thinking" while
 * it streams in a live trace, then "Thought for 6s", or "Thought" when that
 * was too quick to say.
 */
export function thoughtTitle(
  entry: ReasoningEntry,
  options?: { readonly active?: boolean },
): string {
  if ((options?.active ?? true) && entry.state === "streaming") return "Thinking";
  const duration = significantDuration(entry);
  return duration ? `Thought for ${duration}` : "Thought";
}

/**
 * The trace carries a duration only when it says something: a step of a few
 * seconds is the common case, and its timing is noise.
 */
function significantDuration(entry: TimedEntry): string | null {
  return significant(elapsedMilliseconds(entry) ?? 0);
}

function significant(milliseconds: number): string | null {
  return milliseconds >= 5_000 ? formatDuration(milliseconds) : null;
}

interface TimedEntry {
  readonly completedAt?: string | null | undefined;
  readonly createdAt: string;
}

function elapsedMilliseconds(entry: TimedEntry): number | null {
  if (!entry.completedAt) return null;
  const started = Date.parse(entry.createdAt);
  const completed = Date.parse(entry.completedAt);
  if (!Number.isFinite(started) || !Number.isFinite(completed) || completed < started) return null;
  return completed - started;
}

export function formatDuration(milliseconds: number): string {
  if (milliseconds < 1_000) return "<1s";
  const seconds = Math.round(milliseconds / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes < 60) return remainder ? `${minutes}m ${remainder}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const minutesLeft = minutes % 60;
    return minutesLeft ? `${hours}h ${minutesLeft}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const hoursLeft = hours % 24;
  return hoursLeft ? `${days}d ${hoursLeft}h` : `${days}d`;
}

/* ---- Tools ---- */

export type StepKind =
  | "browser"
  | "command"
  | "computer"
  | "delegate"
  | "edit"
  | "integration-call"
  | "integration-lookup"
  | "integration-request"
  | "list"
  | "plan"
  | "read"
  | "search"
  | "task"
  | "tool"
  | "web-page"
  | "web-search";

export interface ToolPresentation {
  /** How the step reads while the call is still open. */
  activeLabel: string;
  /** The command the step ran, as a person would type it. */
  command: string | null;
  /** True when the label is the engine's own description of the step. */
  describes: boolean;
  hint: string;
  /** Whether the hint is verbatim (a path, a command) or words about the step. */
  hintKind: "code" | "prose";
  icon: ActivityIcon;
  kind: StepKind;
  label: string;
  /** Files the step changed or read. */
  paths: readonly string[];
  surface?: ActivitySurface;
}

/**
 * How a step reads, from the step the Home recorded with its card. Each
 * engine's name for an act became one kind of step there, so a step reads the
 * same whichever engine took it, and the same before and after it is opened.
 */
export function toolPresentation(tool: ToolEntry): ToolPresentation {
  const { step } = tool;
  const paths = step.paths ?? [];
  // A read, search or listing the engine did by running a command keeps it.
  const command = step.action === "command" ? (step.target ?? null) : null;
  switch (step.kind) {
    case "command":
      return commandPresentation(step);
    case "read": {
      const file = paths.length === 1 ? baseName(paths[0] ?? "") : "";
      return present({
        activeLabel: step.subject
          ? `Reading ${step.subject}`
          : paths.length > 1
            ? "Reading files"
            : file
              ? `Reading ${file}`
              : "Reading a file",
        command,
        hint: pathsHint(paths) || (paths.length === 0 ? (step.target ?? "") : ""),
        icon: "file",
        kind: "read",
        label: step.subject
          ? `Read ${step.subject}`
          : paths.length > 1
            ? `Read ${paths.length} files`
            : file
              ? `Read ${file}`
              : "Read a file",
        paths,
      });
    }
    case "search":
      return present({
        activeLabel: step.subject ? `Searching for ${step.subject}` : "Searching the code",
        command,
        hint: step.target ?? paths.join(", "),
        icon: "search",
        kind: "search",
        label: step.subject ? `Searched for ${step.subject}` : "Searched the code",
      });
    case "list":
      return present({
        activeLabel: "Listing files",
        command,
        hint: step.target ?? paths.join(", "),
        icon: "folder",
        kind: "list",
        label: "Listed files",
      });
    case "edit": {
      const file = paths.length === 1 ? baseName(paths[0] ?? "") : "";
      return present({
        activeLabel: file ? `Editing ${file}` : "Editing files",
        hint: pathsHint(paths),
        icon: "pencil",
        kind: "edit",
        label: file ? `Edited ${file}` : "Edited files",
        paths,
      });
    }
    case "web-search":
      return present({
        activeLabel: "Searching the web",
        hint: step.target ?? "",
        icon: "globe",
        kind: "web-search",
        label: "Searched the web",
      });
    case "web-page":
      return present({
        activeLabel: "Reading a page",
        hint: step.target ?? "",
        icon: "globe",
        kind: "web-page",
        label: "Read a page",
      });
    case "plan":
      return present({
        activeLabel: "Updating the plan",
        hint: step.target ?? "",
        icon: "list",
        kind: "plan",
        label: "Updated the plan",
      });
    case "delegate":
      return present({ hint: step.target ?? "", icon: "share", ...delegateWords(step.action) });
    case "image":
      return present({
        activeLabel: "Generating an image",
        hint: step.target ?? "",
        hintKind: "prose",
        icon: "sparkles",
        kind: "tool",
        label: "Generated an image",
      });
    case "tools":
      return lookupPresentation(tool, step);
    case "integration":
      return integrationPresentation(tool, step);
    case "computer":
      return computerStepPresentation(tool, step);
    case "home":
      return (homeSteps.get(step.name ?? "") ?? unknownHomeStep)(tool, step);
    case "mcp":
    case "other": {
      const label = humanizeToolName(step.name ?? tool.tool?.name ?? "");
      return present({
        activeLabel: label,
        hint: step.target ?? "",
        icon: step.kind === "mcp" ? "puzzle" : "sparkles",
        kind: "tool",
        label,
      });
    }
  }
}

function present(
  presentation: Partial<ToolPresentation> &
    Pick<ToolPresentation, "activeLabel" | "hint" | "icon" | "kind" | "label">,
): ToolPresentation {
  return { command: null, describes: false, hintKind: "code", paths: [], ...presentation };
}

function commandPresentation(step: ToolStep): ToolPresentation {
  if (step.action === "browser")
    return present({
      activeLabel: "Using the browser",
      command: step.target ?? null,
      hint: "Browser page work",
      hintKind: "prose",
      icon: "browser",
      kind: "browser",
      label: "Used the browser",
    });
  const command = step.target ?? null;
  if (step.description) {
    const label = sentence(step.description);
    return present({
      activeLabel: label,
      command,
      describes: true,
      hint: command ?? "",
      icon: "terminal",
      kind: "command",
      label,
    });
  }
  return present({
    activeLabel: "Running a command",
    command,
    hint: command ?? "",
    icon: "terminal",
    kind: "command",
    label: "Ran a command",
  });
}

/** Finding what there is to use: tools, an app's tools, the apps on a Mac, the devices. */
function lookupPresentation(tool: ToolEntry, step: ToolStep): ToolPresentation {
  const lookup = (activeLabel: string, label: string, hint = "") =>
    present({
      activeLabel,
      hint,
      hintKind: "prose",
      icon: "puzzle",
      kind: "integration-lookup",
      label,
    });
  switch (step.action) {
    case "load":
      return lookup("Loading tools", "Loaded tools", step.target ?? "");
    case "mcp":
      return step.subject
        ? lookup(`Loading ${step.subject} tools`, `Loaded ${step.subject} tools`)
        : lookup("Loading MCP tools", "Loaded MCP tools");
    case "describe":
      return lookup(
        "Reading plugin tools",
        tool.integration ? `Looked up ${tool.integration.operation.title}` : "Read plugin tools",
      );
    case "apps":
      return lookup("Listing installed apps", "Listed installed apps", searchedFor([step.target]));
    case "devices":
      return lookup(
        "Listing Macs and phones",
        "Listed Macs and phones",
        searchedFor([step.target]),
      );
    default:
      return lookup("Finding plugin tools", "Found plugin tools", searchedFor([step.target]));
  }
}

/**
 * A connected app, read by what each call addressed: the subject the Home
 * resolved when it recorded the call. A call without one still names the
 * operation it asked for; only a call recorded by opaque reference says no more.
 */
function integrationPresentation(tool: ToolEntry, step: ToolStep): ToolPresentation {
  switch (step.action) {
    case "call": {
      const subject = tool.integration;
      return present({
        activeLabel: subject ? `Using ${subject.integration}` : "Calling plugin tools",
        hint: subject ? `${subject.integration} · ${subject.account}` : "",
        hintKind: "prose",
        icon: "puzzle",
        kind: "integration-call",
        label:
          subject?.operation.title ??
          (step.target ? `Called ${step.target}` : "Called plugin tools"),
      });
    }
    case "access":
    case "server-access": {
      const target = step.action === "server-access" ? "local server access" : "app access";
      return present({
        activeLabel: `Requesting ${target}`,
        hint: step.target ?? "",
        hintKind: "prose",
        icon: "puzzle",
        kind: "integration-request",
        label: `Requested ${target}`,
      });
    }
    default: {
      // A gateway tool newer than this app, named the way the Home recorded it: its arguments
      // carry opaque references, never words.
      const label = humanizeToolName(step.name ?? tool.tool?.name ?? "");
      return present({ activeLabel: label, hint: "", icon: "puzzle", kind: "tool", label });
    }
  }
}

/** One app on a Mac, or the whole phone, named by the Home's resolved subject. */
type ComputerPlace =
  | ({ readonly kind: "app" } & Readonly<NonNullable<IntegrationCallSubject["computerApp"]>>)
  | ({ readonly kind: "phone" } & Readonly<NonNullable<IntegrationCallSubject["phone"]>>);

function computerPlace(tool: ToolEntry): ComputerPlace | null {
  const subject = tool.integration;
  if (subject?.computerApp) return { kind: "app", ...subject.computerApp };
  if (subject?.phone) return { kind: "phone", ...subject.phone };
  return null;
}

/** An observe or act on an app or phone, as opposed to running code or reading how to act. */
function isComputerUseCall(tool: ToolEntry): boolean {
  return (
    tool.step.kind === "computer" &&
    tool.step.action !== "code" &&
    tool.step.action !== "describe" &&
    computerPlace(tool) !== null
  );
}

/** The headline a Computer use result opened with, once the call returned one. */
function computerUseHeadline(tool: ToolEntry): string | null {
  return tool.state === "running" || !isComputerUseCall(tool)
    ? null
    : (tool.step.result?.line ?? null);
}

function computerStepPresentation(tool: ToolEntry, step: ToolStep): ToolPresentation {
  if (step.action === "code")
    return present({
      activeLabel: "Running computer code",
      hint: "",
      icon: "laptop",
      kind: "tool",
      label: "Ran computer code",
    });
  const place = computerPlace(tool);
  if (step.action === "describe" || !place)
    return present({
      activeLabel: "Reading plugin tools",
      hint: place?.kind === "phone" ? place.computer : "",
      hintKind: "prose",
      icon: place ? "laptop" : "puzzle",
      kind: place ? "computer" : "integration-lookup",
      label: tool.integration
        ? `Looked up ${tool.integration.operation.title}`
        : "Read plugin tools",
    });
  return computerPresentation(tool, place);
}

/**
 * A Computer use step says what happened in the app. A finished observe or
 * act opens with the Home's own sentence for it, even when it stopped short;
 * a failure that never reached the app has no such sentence, so it says which
 * app it could not use and keeps the reason as its detail. An act's headline
 * names only its actions, so the line that draws it names the app beside it.
 */
function computerPresentation(tool: ToolEntry, place: ComputerPlace): ToolPresentation {
  const looks = tool.integration?.effect === "read";
  const target = place.kind === "app" ? place.app : place.computer;
  const headline = computerUseHeadline(tool);
  const failed = tool.state === "failed" && headline === null;
  return present({
    activeLabel: looks ? `Looking at ${target}` : actingLabel(tool.step.action, place),
    describes: headline !== null,
    hint: failed ? (tool.step.result?.error ?? "") : "",
    hintKind: "prose",
    icon: "laptop",
    kind: "computer",
    label:
      headline ??
      (failed
        ? looks
          ? `Couldn't look at ${target}`
          : `Couldn't use ${target}`
        : tool.state === "stopped" || tool.state === "declined"
          ? looks
            ? `Stopped looking at ${target}`
            : `Stopped using ${target}`
          : looks
            ? `Looked at ${target}`
            : `Used ${target}`),
  });
}

/** What a running act is doing, from its first action that is not a wait. */
function actingLabel(action: string | undefined, place: ComputerPlace): string {
  const verb =
    action === "wait"
      ? "Waiting"
      : action === undefined
        ? undefined
        : (place.kind === "phone" ? phoneActingVerbs : actingVerbs)[action];
  if (place.kind === "phone") return verb ?? "Using";
  return verb ? `${verb} in ${place.app}` : `Using ${place.app}`;
}

const actingVerbs: Partial<Record<string, string>> = {
  click: "Clicking",
  key: "Pressing keys",
  scroll: "Scrolling",
  setValue: "Setting a value",
  type: "Typing",
};

const phoneActingVerbs: Partial<Record<string, string>> = {
  tap: "Tapping",
  longPress: "Pressing",
  swipe: "Swiping",
  drag: "Dragging",
  type: "Typing",
  clear: "Clearing a field",
  navigate: "Navigating",
  launch: "Opening an app",
  scroll: "Scrolling",
  wake: "Waking the screen",
};

/**
 * Where a Computer use step happened, for a line that does not otherwise say
 * so. A phone is named only when the step itself does not already name it.
 */
function computerStepPlace(tool: ToolEntry): string {
  const place = computerPlace(tool);
  if (!place) return "";
  if (place.kind === "phone") return computerStepNamesPlace(tool) ? "" : place.computer;
  return computerStepNamesPlace(tool)
    ? `on ${place.computer}`
    : `${place.app} on ${place.computer}`;
}

/**
 * Whether a Computer use step's own words name its place: an act's headline
 * names only its actions, and a lookup names the operation.
 */
function computerStepNamesPlace(tool: ToolEntry): boolean {
  if (!isComputerUseCall(tool)) return false;
  if (computerPlace(tool)?.kind === "phone" && tool.state === "running")
    return tool.integration?.effect === "read";
  return tool.integration?.effect === "read" || computerUseHeadline(tool) === null;
}

/* ---- Opensteer's own tools ---- */

type HomeStep = (tool: ToolEntry, step: ToolStep) => ToolPresentation;
type StepWords = readonly [active: string, done: string];

/** What `access_request` asked for, by its ask's kind. */
const accessAsks = new Map<string, readonly [StepWords, ActivityIcon]>([
  ["computer", [["Asking for computer access", "Asked for computer access"], "laptop"]],
  [
    "full_disk_access",
    [["Asking for full access to a Mac", "Asked for full access to a Mac"], "laptop"],
  ],
  ["app", [["Asking for an app", "Asked for an app"], "laptop"]],
  ["phone", [["Asking for a phone", "Asked for a phone"], "laptop"]],
  ["data-app", [["Asking for an app's data", "Asked for an app's data"], "puzzle"]],
  [
    "plugin-account",
    [["Requesting a connected account", "Requested a connected account"], "puzzle"],
  ],
  ["browser-profile", [["Asking for a browser profile", "Asked for a browser profile"], "browser"]],
]);

/**
 * A step that reads the same whatever it was given. `kind` is what a stretch
 * counts it as: a tool that drives a page is browser work.
 */
function said(
  [activeLabel, label]: StepWords,
  icon: ActivityIcon,
  kind: StepKind = "tool",
): HomeStep {
  return () => present({ activeLabel, hint: "", icon, kind, label });
}

/**
 * A step that says which of its tool's actions it took, and the name it gave
 * when `named`. An action from a newer Home reads as `otherwise`.
 */
function saidByAction<Action extends string>(
  words: Readonly<Record<Action, StepWords>>,
  otherwise: StepWords,
  icon: ActivityIcon,
  named = false,
): HomeStep {
  const byAction = new Map<string, StepWords>(Object.entries<StepWords>(words));
  return (_tool, step) => {
    const [activeLabel, label] = byAction.get(step.action ?? "") ?? otherwise;
    const hint = named ? (step.subject ?? "") : "";
    return present({ activeLabel, hint, hintKind: "prose", icon, kind: "tool", label });
  };
}

/** A step that names what it started: its title, else the first words it was given. */
function startedTask([activeLabel, label]: StepWords): HomeStep {
  return (_tool, step) =>
    present({
      activeLabel,
      hint: step.subject ?? "",
      hintKind: "prose",
      icon: "share",
      kind: "task",
      label,
    });
}

const unknownHomeStep: HomeStep = (tool, step) => {
  const label = humanizeToolName(step.name ?? tool.tool?.name ?? "");
  return present({ activeLabel: label, hint: "", icon: "puzzle", kind: "tool", label });
};

/** Transcripts outlive their tool inventory, so removed names stay readable. */
const homeSteps = new Map<string, HomeStep>([
  ["tool_search", said(["Finding tools", "Found tools"], "list")],
  [
    "background_wait",
    saidByAction(
      { clear: ["Clearing background waits", "Cleared background waits"] },
      ["Waiting on background commands", "Waited on background commands"],
      "terminal",
    ),
  ],
  ["opensteer_task_list", said(["Looking up tasks", "Looked up tasks"], "list")],
  ["opensteer_task_read", said(["Reading a task", "Read a task"], "list")],
  ["opensteer_task_create", startedTask(["Starting a task", "Started a task"])],
  ["opensteer_task_delegate", startedTask(["Delegating a task", "Delegated a task"])],
  ["opensteer_task_send", said(["Sending to a task", "Sent to a task"], "share")],
  ["opensteer_task_wait", said(["Waiting for a task", "Waited for a task"], "list")],
  ["opensteer_task_interrupt", said(["Stopping a task", "Stopped a task"], "stop")],
  ["opensteer_task_resume", said(["Resuming a task", "Resumed a task"], "list")],
  [
    "opensteer_task_queue",
    saidByAction(
      {
        list: ["Looking at queued work", "Looked at queued work"],
        cancel: ["Cancelling queued work", "Cancelled queued work"],
        move: ["Reordering queued work", "Reordered queued work"],
        steer: ["Steering queued work", "Steered queued work"],
      },
      ["Managing queued work", "Managed queued work"],
      "list",
    ),
  ],
  [
    "opensteer_task_update",
    saidByAction(
      {
        done: ["Marking a task done", "Marked a task done"],
        reopen: ["Reopening a task", "Reopened a task"],
      },
      ["Renaming a task", "Renamed a task"],
      "pencil",
      true,
    ),
  ],
  ["opensteer_task_configure", said(["Changing a task’s AI", "Changed a task’s AI"], "pencil")],
  [
    "opensteer_delegation_status",
    said(["Checking delegated work", "Checked delegated work"], "list"),
  ],
  [
    "opensteer_delegation_wait",
    said(["Waiting for delegated work", "Waited for delegated work"], "list"),
  ],
  [
    "opensteer_delegation_cancel",
    said(["Stopping delegated work", "Stopped delegated work"], "stop"),
  ],
  ["opensteer_subagent_read", said(["Reading a subagent", "Read a subagent"], "list")],
  ["opensteer_subagent_stop", said(["Stopping a subagent", "Stopped a subagent"], "stop")],

  ["opensteer_request_list", said(["Checking its requests", "Checked its requests"], "list")],
  ["opensteer_request_read", said(["Reading a request", "Read a request"], "list")],
  ["opensteer_request_answer", said(["Answering a request", "Answered a request"], "pencil")],
  ["opensteer_request_withdraw", said(["Withdrawing a request", "Withdrew a request"], "stop")],

  ["opensteer_automation_list", said(["Looking up automations", "Looked up automations"], "list")],
  ["opensteer_automation_read", said(["Reading an automation", "Read an automation"], "list")],
  [
    "opensteer_automation_create",
    saidByAction({}, ["Creating an automation", "Created an automation"], "pencil", true),
  ],
  [
    "opensteer_automation_update",
    saidByAction({}, ["Changing an automation", "Changed an automation"], "pencil", true),
  ],
  [
    "opensteer_automation_control",
    saidByAction(
      {
        pause: ["Pausing an automation", "Paused an automation"],
        resume: ["Resuming an automation", "Resumed an automation"],
        archive: ["Archiving an automation", "Archived an automation"],
        reschedule: ["Rescheduling an automation", "Rescheduled an automation"],
        run_now: ["Running an automation", "Ran an automation"],
        cancel_pending: ["Cancelling an automation run", "Cancelled an automation run"],
      },
      ["Changing an automation", "Changed an automation"],
      "pencil",
    ),
  ],

  ["opensteer_ai_account_list", said(["Looking up AI accounts", "Looked up AI accounts"], "list")],
  [
    "opensteer_commands",
    said(["Looking up what it can change", "Looked up what it can change"], "list"),
  ],
  ["opensteer_command", said(["Changing Opensteer", "Changed Opensteer"], "pencil")],
  ["opensteer_state", said(["Reading Opensteer's settings", "Read Opensteer's settings"], "list")],
  [
    "opensteer_ai_account_update",
    saidByAction(
      {
        rename: ["Renaming an AI account", "Renamed an AI account"],
        enable: ["Turning on an AI account", "Turned on an AI account"],
        disable: ["Turning off an AI account", "Turned off an AI account"],
        set_default: ["Changing the default AI account", "Changed the default AI account"],
        set_model_limits: ["Changing model limits", "Changed model limits"],
      },
      ["Changing an AI account", "Changed an AI account"],
      "pencil",
      true,
    ),
  ],
  [
    "opensteer_defaults_read",
    said(["Reading new-task defaults", "Read new-task defaults"], "list"),
  ],
  [
    "opensteer_defaults_update",
    said(["Changing new-task defaults", "Changed new-task defaults"], "pencil"),
  ],

  ["plugin_execute", said(["Running a plugin program", "Ran a plugin program"], "puzzle")],
  ["plugin_resume", said(["Continuing a plugin program", "Continued a plugin program"], "puzzle")],
  ["plugin_skills", said(["Reading a plugin's skills", "Read a plugin's skills"], "puzzle")],
  [
    "plugin_resources",
    said(["Checking a plugin's background work", "Checked a plugin's background work"], "puzzle"),
  ],
  [
    "opensteer_plugin_export",
    said(["Exporting plugin source", "Exported plugin source"], "folder"),
  ],
  [
    "opensteer_plugin_activate",
    said(["Switching plugin versions", "Switched plugin versions"], "puzzle"),
  ],
  ["local_server_add", said(["Registering a local server", "Registered a local server"], "puzzle")],
  ["local_server_list", said(["Listing local servers", "Listed local servers"], "puzzle")],
  ["local_server_remove", said(["Removing a local server", "Removed a local server"], "puzzle")],
  [
    "plugin_account_request",
    said(["Requesting a connected account", "Requested a connected account"], "puzzle"),
  ],
  [
    "access_request",
    (_tool, step) => {
      const [[activeLabel, label], icon] = accessAsks.get(step.action ?? "") ?? [
        ["Asking for access", "Asked for access"] as StepWords,
        "laptop" as ActivityIcon,
      ];
      return present({
        activeLabel,
        hint: step.subject ?? "",
        hintKind: "prose",
        icon,
        kind: "tool",
        label,
      });
    },
  ],
  ["computer_list", said(["Looking up computers", "Looked up computers"], "laptop")],
  [
    "computer_update",
    saidByAction({}, ["Renaming a computer", "Renamed a computer"], "laptop", true),
  ],
  [
    "computer_remove",
    saidByAction(
      { session: ["Ending computer access", "Ended computer access"] },
      ["Removing a computer", "Removed a computer"],
      "laptop",
    ),
  ],
  [
    "computer_access_request",
    saidByAction(
      { full_disk_access: ["Asking for full access to a Mac", "Asked for full access to a Mac"] },
      ["Asking for computer access", "Asked for computer access"],
      "laptop",
    ),
  ],

  [
    "browser_profile_list",
    said(["Looking up browser profiles", "Looked up browser profiles"], "browser"),
  ],
  [
    "browser_profile_update",
    saidByAction({}, ["Renaming a browser profile", "Renamed a browser profile"], "browser", true),
  ],
  [
    "browser_profile_remove",
    saidByAction(
      {
        history: ["Clearing browser history", "Cleared browser history"],
        history_url: ["Removing a history entry", "Removed a history entry"],
        site: ["Forgetting a website", "Forgot a website"],
      },
      ["Deleting a browser profile", "Deleted a browser profile"],
      "browser",
    ),
  ],
  [
    "browser_profile_request",
    said(["Asking for a browser profile", "Asked for a browser profile"], "browser"),
  ],
  ["saved_login_request", signInPresentation("Getting your saved login for")],
  ["chrome_cookies_request", signInPresentation("Copying your Chrome sign-in for")],
  [
    "card_request",
    (tool, step) => {
      const access = cardAccess(tool);
      const site = access?.site ?? step.subject;
      const domain = site ? browserSiteLabel(site) : "the site";
      return present({
        activeLabel: `Requesting card use on ${domain}`,
        label:
          access?.status === "ready"
            ? `Card ready to fill on ${domain}`
            : access?.status === "declined"
              ? "Card use not allowed"
              : `Card use on ${domain}`,
        hint:
          access?.status === "pending"
            ? "Waiting for you"
            : access?.status === "unavailable"
              ? access.reason
              : "",
        hintKind: "prose",
        icon: "browser",
        kind: "browser",
      });
    },
  ],

  ["opensteer_messaging_bridge_list", said(["Looking up chats", "Looked up chats"], "share")],
  [
    "opensteer_messaging_bridge_update",
    saidByAction(
      { resume: ["Resuming a chat", "Resumed a chat"] },
      ["Pausing a chat", "Paused a chat"],
      "share",
    ),
  ],
  [
    "opensteer_messaging_bridge_remove",
    said(["Disconnecting a chat", "Disconnected a chat"], "share"),
  ],

  ["opensteer_plugin_list", said(["Looking up plugins", "Looked up plugins"], "puzzle")],
  [
    "opensteer_plugin_catalog",
    said(["Searching the plugin catalog", "Searched the plugin catalog"], "puzzle"),
  ],
  [
    "opensteer_plugin_resource_update",
    said(["Updating a plugin's background work", "Updated a plugin's background work"], "puzzle"),
  ],
  [
    "opensteer_plugin_install",
    (_tool, step) =>
      present({
        activeLabel: "Installing a plugin",
        hint: step.subject ?? "",
        hintKind: "prose",
        icon: "folder",
        kind: "tool",
        label: "Installed a plugin",
      }),
  ],
  ["opensteer_plugin_remove", said(["Removing a plugin", "Removed a plugin"], "puzzle")],
  ["opensteer_plugin_publish", said(["Publishing a plugin", "Published a plugin"], "share")],
  [
    "opensteer_plugin_start",
    said(["Starting a plugin's server", "Started a plugin's server"], "share"),
  ],
  [
    "opensteer_plugin_stop",
    said(["Stopping a plugin's server", "Stopped a plugin's server"], "share"),
  ],

  ["app_list", said(["Listing apps", "Listed apps"], "share")],
  ["app_publish", said(["Publishing an app", "Published an app"], "share")],
  ["app_start", said(["Starting an app", "Started an app"], "share")],
  ["app_stop", said(["Stopping an app", "Stopped an app"], "share")],
  ["app_delete", said(["Deleting an app", "Deleted an app"], "share")],
  ["html_preview", said(["Previewing a visual", "Previewed a visual"], "share")],
  ["html_render", said(["Showing a visual", "Showed a visual"], "share")],
  ["send_to_person", said(["Sending a message", "Sent a message"], "share")],
  ["show_to_person", said(["Sending to your screen", "Sent to your screen"], "share")],
  // Saved task history still holds calls made under these earlier names.
  ["person_notify", said(["Sending a message", "Sent a message"], "share")],
  ["person_show", said(["Sending to your screen", "Sent to your screen"], "share")],
  ["ask_person", said(["Asking you", "Asked you"], "share")],

  [
    "browser_access_request",
    said(["Asking for browser access", "Asked for browser access"], "browser"),
  ],
  [
    "browser_profile_create",
    said(["Creating a browser profile", "Created a browser profile"], "browser"),
  ],
  [
    "browser_profile_save",
    said(["Saving the browser profile", "Saved the browser profile"], "browser"),
  ],
  ["browser_use", said(["Running a browser script", "Ran a browser script"], "browser", "browser")],
  [
    "browser_connect",
    said(["Opening direct browser control", "Opened direct browser control"], "browser", "browser"),
  ],
  [
    "browser_session_close",
    said(["Closing the browser", "Closed the browser"], "browser", "browser"),
  ],
  ["browser_session_list", said(["Looking up browsers", "Looked up browsers"], "browser")],
  [
    "browser_session_open",
    (_tool, step) =>
      present({
        activeLabel: "Opening a browser",
        hint:
          step.action === "existing"
            ? "Existing session"
            : step.action === "profile"
              ? "Saved profile"
              : "Fresh session",
        icon: "browser",
        kind: "browser",
        label: "Opened a browser",
        surface: "browser",
      }),
  ],
  ["tab_list", said(["Looking at tabs", "Looked at tabs"], "browser")],
  ["tab_open", said(["Opening a tab", "Opened a tab"], "browser")],
  ["tab_close", said(["Closing tabs", "Closed tabs"], "browser")],
  ["tab_organize", said(["Arranging tabs", "Arranged tabs"], "browser")],
  ["tab_group_update", said(["Updating a tab group", "Updated a tab group"], "browser")],
]);

/**
 * A sign-in step reads by what it came to, from the result the Home recorded:
 * a check when it did what it asked, an alert when it did not, and the browser
 * while it is still on its way.
 */
function signInPresentation(activeVerb: string): HomeStep {
  return (tool, step) => {
    const domain = step.subject ? browserSiteLabel(step.subject) : "a site";
    const result = signInStep(tool);
    return present({
      activeLabel: `${activeVerb} ${domain}`,
      hint: result?.hint ?? (step.subject ? domain : ""),
      hintKind: "prose",
      icon:
        result?.succeeded === true
          ? "check-circle"
          : result?.succeeded === false
            ? "alert-circle"
            : "browser",
      kind: "browser",
      label: result?.label ?? `Tried to sign in to ${domain}`,
    });
  };
}

function cardAccess(tool: ToolEntry): CardAccessResult | null {
  const access = tool.step.result?.access;
  return access?.credential === "card" ? access.result : null;
}

function cardUseFailed(tool: ToolEntry): boolean {
  const status = cardAccess(tool)?.status;
  return status === "declined" || status === "unavailable" || status === "needs-approval";
}

/** What a finished sign-in step came to, or null for any other step. */
function signInStep(tool: ToolEntry): SignInStep | null {
  if (tool.state !== "done") return null;
  const access = tool.step.result?.access;
  if (access?.credential === "login") return savedLoginStep(access.result);
  if (access?.credential === "chrome") return chromeCookiesStep(access.result);
  return null;
}

/**
 * What searches looked for, as the queries they were: quoted, so a query
 * reads as something asked rather than something found.
 */
function searchedFor(queries: readonly (string | null | undefined)[]): string {
  const quoted = [
    ...new Set(queries.filter((query): query is string => typeof query === "string" && !!query)),
  ].map((query) => `"${query}"`);
  if (quoted.length === 0) return "";
  const last = quoted.pop();
  return `for ${quoted.length > 0 ? `${quoted.join(", ")} and ${last}` : last}`;
}

/**
 * The paths beside a label that already names the file: nothing for a bare
 * file name, which the label has said, and the path that places it otherwise.
 */
function pathsHint(paths: readonly string[]): string {
  const [only] = paths;
  return paths.length === 1 && only !== undefined && baseName(only) === only
    ? ""
    : paths.join(", ");
}

function baseName(path: string): string {
  return (
    path
      .replace(/[/\\]+$/u, "")
      .split(/[/\\]/u)
      .at(-1) || path
  );
}

function sentence(text: string): string {
  const line = firstLine(text).trim().replace(/\.$/u, "");
  return line ? line.charAt(0).toLocaleUpperCase() + line.slice(1) : line;
}

export function humanizeToolName(name: string): string {
  const label = name
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replaceAll(/[._-]+/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  return label ? label.charAt(0).toLocaleUpperCase() + label.slice(1).toLowerCase() : "Used a tool";
}

export function firstLine(text: string): string {
  return text.trimStart().split("\n", 1)[0] ?? "";
}

/* ---- A step's detail ---- */

export interface ToolBody {
  argumentsText: string;
  /**
   * Whether the input and the output each sit behind their own disclosure,
   * closed until asked for: a Computer use result is a whole accessibility
   * tree, any other gateway result is written for the model, and the step's
   * label already says what it did.
   */
  collapsed: boolean;
  command: string | null;
  /** What an edit changed, file by file, in place of its input. */
  files: readonly FileDiff[];
  output: string;
  outputLabel: string;
  /**
   * What the step did, as prose above everything else, when the step's own
   * label does not already say it; empty for most steps.
   */
  summary: string;
}

/** Everything a step's detail shows, wording included, from its body once it is read. */
export function toolBody(tool: ToolEntry): ToolBody {
  const presentation = toolPresentation(tool);
  if (presentation.kind === "computer") return computerBody(tool);
  if (presentation.kind === "task" && tool.state !== "failed") {
    const args = tool.arguments;
    const task =
      isRecord(args) && typeof args.task === "string" && args.task.trim() ? args.task : "";
    return {
      argumentsText: "",
      collapsed: false,
      command: null,
      files: [],
      output: task,
      outputLabel: "Task",
      summary: "",
    };
  }
  const output = toolOutputText(tool);
  const files =
    tool.step.kind === "edit" ? fileDiffs(tool.tool?.name ?? "", tool.arguments, output) : null;
  if (files)
    return {
      argumentsText: "",
      collapsed: false,
      command: null,
      files,
      // What came back says the edit was made, which the change itself shows.
      output: tool.state === "done" ? "" : output,
      outputLabel: outputLabel(tool),
      summary: "",
    };
  // The body holds the whole command; the step keeps a line of it.
  const command =
    presentation.command === null ? null : (commandFrom(tool.arguments) ?? presentation.command);
  return {
    argumentsText: command === null ? toolArgumentsText(tool) : "",
    // A gateway result is written for the model: catalogs, schemas and the
    // references it passes back, none of it the step's story.
    collapsed:
      tool.step.kind === "integration" ||
      tool.step.kind === "tools" ||
      tool.step.kind === "computer",
    command,
    files: [],
    output,
    outputLabel: outputLabel(tool),
    summary: "",
  };
}

/**
 * A Computer use step is titled by its headline, so its detail need not say
 * it again. What the app looked like afterwards is the rest of the result —
 * the observation the Home returned, header, tree and notes — and it follows
 * under its own name. A failure that never reached the app has only its error
 * sentence, which the step's title cannot hold, so that is the summary.
 */
function computerBody(tool: ToolEntry): ToolBody {
  const text = toolOutputText(tool);
  const headline = computerUseHeadline(tool);
  const base = {
    argumentsText: toolArgumentsText(tool),
    collapsed: true,
    command: null,
    files: [],
  };
  if (tool.tool?.name.startsWith("computer."))
    return {
      ...base,
      output: text.split("\n").slice(1).join("\n"),
      outputLabel: "Output",
      summary: "",
    };
  if (headline !== null)
    return {
      ...base,
      output: text.slice(text.indexOf("\n") + 1),
      outputLabel: "Observation",
      summary: "",
    };
  if (tool.state === "failed")
    return { ...base, output: "", outputLabel: "Error", summary: text.trim() };
  return { ...base, output: text, outputLabel: outputLabel(tool), summary: "" };
}

function outputLabel(tool: ToolEntry): string {
  switch (tool.state) {
    case "running":
      return "Output so far";
    case "stopped":
      return "Output before it stopped";
    case "declined":
      return "Response";
    case "failed":
      return "Error";
    case "done":
      return "Output";
  }
}

/** What a step's state means, in a few words for its detail. */
export function toolStatusLabel(tool: ToolEntry): string {
  switch (tool.state) {
    case "running":
      return "Running";
    case "done":
      return cardUseFailed(tool)
        ? "Card use unavailable"
        : signInStep(tool)?.succeeded === false
          ? "Didn’t sign in"
          : "Done";
    case "declined":
      return "Declined";
    case "failed":
      return toolTone(tool) === "stopped" ? "Stopped before finishing" : "Returned an error";
    case "stopped":
      // Cut off before it returned: a read changed nothing, a write may have happened.
      return tool.step.effect === "read" ? "Stopped before it finished" : "Stopped · may have run";
  }
}

export function toolArgumentsText(tool: ToolEntry): string {
  const args = shownArguments(tool);
  if (args === undefined || args === null) return "";
  if (typeof args === "string") return clipText(args);
  try {
    return clipText(JSON.stringify(args, null, 2));
  } catch {
    return "";
  }
}

/** Show the called tool's input; the wrapper adds no information to a single call. */
function shownArguments(tool: ToolEntry): unknown {
  const args = tool.arguments;
  if (tool.step.kind === "integration" && tool.step.action === "call" && isRecord(args)) {
    if (isRecord(args.calls)) return args.calls.input;
    if (typeof args.calls === "string") return args.calls;
  }
  return args;
}

/** Completed output is already provider-neutral at the harness boundary. */
export function toolOutputText(tool: ToolEntry): string {
  if (tool.state === "running") return clipText(tool.streamText);
  return tool.output?.text ?? clipText(tool.streamText);
}

function clipText(value: string): string {
  const max = 20_000;
  return value.length <= max ? value : `…${value.slice(value.length - max)}`;
}

export { runTerminationUnprovenCode };

export function isRunTerminationUnproven(run: Pick<RunEntry, "error" | "status">): boolean {
  return run.status === "failed" && run.error?.code === runTerminationUnprovenCode;
}

export function isRunEngineRetired(run: Pick<RunEntry, "interruptedCause" | "status">): boolean {
  return run.status === "interrupted" && run.interruptedCause === "engine-retired";
}

export function runInterruptedTitle(
  run: Pick<RunEntry, "interruptedCause" | "status">,
  options?: { readonly conversation?: boolean | undefined; readonly mobile?: boolean | undefined },
): string {
  if (run.interruptedCause === "lease-lost") return "Run interrupted";
  if (isRunEngineRetired(run)) return "Run cut short";
  if (options?.conversation === true) return "Stopped.";
  return options?.mobile === true ? "This run stopped." : "Run stopped.";
}

export function runInterruptedMessage(
  run: Pick<RunEntry, "interruptedCause" | "status">,
): string | null {
  if (run.interruptedCause === "lease-lost")
    return "Opensteer couldn’t resume this task. Check what the agent did last. Send a message to continue.";
  if (isRunEngineRetired(run)) {
    return "This Run was cut short: Opensteer had to end its shared engine to make sure another task had stopped; it will start again when work next needs it. What it was doing at that moment may not have finished; send a message to continue.";
  }
  return null;
}

/**
 * Whether a Run is between attempts: a restart has ended one, to take a steered
 * message or to recover from an interruption, and the next has not started yet.
 * Once it runs, the transcript says why where it happened (the steered message,
 * or Opensteer's note that it resumed the task), so nothing is said after it ends.
 */
export function isRunRestarting(run: Pick<RunEntry, "attempt" | "status"> | null): boolean {
  return (
    run !== null && (run.attempt ?? 1) > 1 && (run.status === "queued" || run.status === "starting")
  );
}

export function runOutcomeTitle(
  run: Pick<RunEntry, "error" | "status">,
  options?: { readonly conversation?: boolean | undefined; readonly mobile?: boolean | undefined },
): string {
  if (isRunTerminationUnproven(run)) return "Couldn’t confirm this stopped";
  if (run.error?.code === "harness_usage_limit") return "Usage limit reached";
  if (options?.conversation === true) return "Opensteer couldn’t finish";
  return options?.mobile === true ? "This run failed" : "Run failed";
}

export function runOutcomeMessage(run: Pick<RunEntry, "error" | "status">): string | null {
  if (isRunTerminationUnproven(run)) {
    return "Stopping could not be confirmed. Something from this Run may still be running on that device.";
  }
  if (run.error?.code === "harness_usage_limit") {
    return null;
  }
  return run.error?.ownerMessage ?? run.error?.message ?? null;
}

interface ActivityFeedPresentation {
  detail: string;
  detailKind: "code" | "prose";
  icon: ActivityIcon;
  label: string;
  marker: ActivityTone | "failed";
}

export function activityFeedPresentation(entry: ActivityFeedEntry): ActivityFeedPresentation {
  if (entry.kind === "run") {
    if (entry.status === "interrupted") {
      return {
        detail: runInterruptedMessage(entry) ?? "",
        detailKind: "prose",
        icon: "stop",
        label: runInterruptedTitle(entry),
        marker: "stopped",
      };
    }
    if (isRunTerminationUnproven(entry)) {
      return {
        detail: runOutcomeMessage(entry) ?? "",
        detailKind: "prose",
        icon: "stop",
        label: runOutcomeTitle(entry),
        marker: "stopped",
      };
    }
    return {
      detail: runOutcomeMessage(entry) ?? "",
      detailKind: "prose",
      icon: "alert-circle",
      label: runOutcomeTitle(entry),
      marker: "failed",
    };
  }
  const head = activityStepHead(entry);
  // The feed has no row to name the app a Computer use step happened in, and a
  // gateway step's output and input are for the model, never a detail.
  const detail =
    entry.kind !== "tool"
      ? head.detail
      : computerPlace(entry)
        ? head.detail || computerStepPlace(entry)
        : entry.step.kind === "integration" ||
            entry.step.kind === "tools" ||
            entry.step.kind === "computer"
          ? head.detail
          : head.detail || toolOutputText(entry) || toolArgumentsText(entry);
  return {
    detail,
    detailKind: head.detailKind,
    icon: head.icon,
    label: head.label,
    marker: head.tone,
  };
}
