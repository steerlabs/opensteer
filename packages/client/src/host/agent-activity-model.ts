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
 * An agent's turn is a chronological stream of prose and compact tool rows.
 * Reasoning and messages always stand on their own; only adjacent tool steps
 * can fold into a digest. Web, desktop and mobile draw this structure with their own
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
 * is information, never alarm: only a Run that failed is drawn as a failure,
 * and that is the Run's outcome, not a step's tone.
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
  readonly deferredWork?: readonly TurnDeferredWork[];
  readonly nodes?: readonly NodeEntry[];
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
  readonly inputQueuePaused?: boolean;
  /** Why the Thread's queued work has not started, as `threadStartHold` words it. */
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
  readonly inputQueuePaused: boolean;
  readonly startHold: string | null;
  readonly assignments: Readonly<Record<string, AssignmentSummary>>;
  readonly groups: TranscriptGroup[];
}

const groupedTranscriptCache = new WeakMap<readonly TranscriptEntry[], CachedGrouping[]>();

/**
 * The transcript in reading order. Entries keep their first-arrival order; a
 * turn gathers only what is adjacent and belongs to the same Run, so nothing
 * is pulled out of the position it arrived in.
 */
export function groupTranscriptEntries(
  entries: readonly TranscriptEntry[],
  {
    inputQueuePaused = false,
    startHold = null,
    assignments = emptyGroupingAssignments,
  }: {
    readonly inputQueuePaused?: boolean;
    readonly startHold?: string | null;
    readonly assignments?: Readonly<Record<string, AssignmentSummary>>;
  } = {},
): TranscriptGroup[] {
  const cachedList = groupedTranscriptCache.get(entries);
  if (cachedList) {
    for (const cached of cachedList) {
      if (
        cached.inputQueuePaused === inputQueuePaused &&
        cached.startHold === startHold &&
        cached.assignments === assignments
      ) {
        return cached.groups;
      }
    }
  }
  const result = computeGroupTranscriptEntries(entries, {
    inputQueuePaused,
    startHold,
    assignments,
  });
  const record: CachedGrouping = {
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
    inputQueuePaused,
    startHold,
    assignments,
  }: {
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
        readonly entries: TranscriptEntry[];
        readonly kind: "stretch";
        readonly runId: string | null;
      };

  const slots: Slot[] = [];
  // A turn that answered while its work ran on in the background ends there:
  // what the Run does next is a turn of its own, with a reply of its own.
  const turnReplies = new Set(
    entries.flatMap((entry) => (entry.kind === "run" ? (entry.turnReplyMessageIds ?? []) : [])),
  );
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
      open = null;
      continue;
    }
    if (entry.kind === "message" && entry.addressedToUserId) {
      slots.push({
        group: { entry, key: entry.clientSendKey ?? entry.id, kind: "message" },
        kind: "group",
      });
      open = { after: entry.id, entries: [], kind: "stretch", runId: entry.runId };
      slots.push(open);
      continue;
    }
    if (entry.kind === "message" && (entry.messageKind === "input" || entry.runId === null)) {
      open = null;
      // A Run's first entry follows the message that seeds it, so a Run already
      // drawn above is one this message joined while it ran.
      const joinedRun =
        entry.messageKind === "input" && entry.runId !== null && runsDrawn.has(entry.runId);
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
      if (entry.messageKind === "input" && entry.runId !== null) {
        open = { after: entry.id, entries: [], kind: "stretch", runId: entry.runId };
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
    if (entry.kind === "message" && turnReplies.has(entry.id)) open = null;
  }

  const runs = new Map<string, RunEntry>();
  const lastStretch = new Map<string, Extract<Slot, { kind: "stretch" }>>();
  for (const slot of slots) {
    if (slot.kind !== "stretch" || slot.runId === null) continue;
    lastStretch.set(slot.runId, slot);
    for (const entry of slot.entries) if (entry.kind === "run") runs.set(slot.runId, entry);
  }

  const inputsByRun = new Map<string | null, MessageEntry[]>();
  const returnsByRun = new Map<
    string | null,
    Extract<TranscriptEntry, { kind: "assignment-return" }>
  >();
  const assignmentsById = new Map(Object.entries(assignments));
  for (const entry of entries) {
    if (entry.kind === "message" && entry.messageKind === "input") {
      const inputs = inputsByRun.get(entry.runId) ?? [];
      inputs.push(entry);
      inputsByRun.set(entry.runId, inputs);
    } else if (entry.kind === "assignment-return" && !returnsByRun.has(entry.runId)) {
      returnsByRun.set(entry.runId, entry);
    } else if (entry.kind === "assignment") {
      assignmentsById.set(entry.assignment.id, entry.assignment);
    }
  }

  const groups: TranscriptGroup[] = [];
  for (const slot of slots) {
    if (slot.kind === "group") {
      groups.push(slot.group);
      continue;
    }
    const { runId } = slot;
    const run =
      runId !== null && lastStretch.get(runId) === slot ? (runs.get(runId) ?? null) : null;
    // A steer or a turn's reply can split a Run, and each reply is in whichever
    // stretch it was written.
    const runEntry = runId === null ? undefined : runs.get(runId);
    const replies = new Set([
      ...(runEntry?.replyMessageId ? [runEntry.replyMessageId] : []),
      ...(runEntry?.turnReplyMessageIds ?? []),
    ]);
    const continued = runId !== null && lastStretch.get(runId) !== slot;
    const inputs = inputsByRun.get(runId) ?? [];
    const returning = returnsByRun.get(runId);
    const returnId =
      returning?.assignmentId ??
      (runEntry?.startedBy?.kind === "platform" && runEntry.startedBy.cause === "assignment-result"
        ? runEntry.startedBy.referenceId
        : undefined);
    const task = returnId ? assignmentsById.get(returnId) : undefined;
    const seed = inputs.find((entry) => entry.author.kind !== "human");
    const startedBy = runEntry?.startedBy;
    const turn = {
      ...(startedBy ? { startedBy } : {}),
      personWaiting:
        startedBy === undefined ||
        runEntry?.personWaiting === true ||
        inputs.some((entry) => entry.author.kind === "human"),
      ...(startedBy && startedBy.kind !== "human"
        ? {
            source: {
              author: startedBy,
              createdAt: returning?.createdAt ?? seed?.createdAt ?? runEntry!.createdAt,
              ...(task ? { task } : {}),
            },
          }
        : {}),
      ...turnFrom(slot.entries, runId, run, replies),
      ...(continued ? { continued } : {}),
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
  return groups;
}

function turnFrom(
  entries: readonly TranscriptEntry[],
  runId: string | null,
  run: RunEntry | null,
  replies: ReadonlySet<string>,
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
  for (const entry of all) {
    if (entry.kind === "tool" && (entry.nodeId || spawnCalls.has(entry.callId))) continue;
    if (entry.kind === "node" && entry.parentNodeId !== null) continue;
    work.push(entry);
  }
  const deferredWork = all.flatMap((entry): TurnDeferredWork[] =>
    (entry.kind === "tool" || entry.kind === "reasoning") && entry.deferredWork
      ? [{ itemId: entry.itemId ?? entry.id, ...entry.deferredWork }]
      : [],
  );
  const reply =
    work.findLast(
      (entry): entry is MessageEntry => entry.kind === "message" && replies.has(entry.id),
    ) ?? null;
  return {
    assignments,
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
 * answered says nothing more.
 */
export function hasRunOutcome(run: RunEntry): boolean {
  return (
    run.status === "failed" ||
    run.status === "interrupted" ||
    (run.status === "completed" && run.replyMessageId === null)
  );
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

/**
 * Whether a task's turn has steps to fold behind its status line. The line
 * leads the turn whether it is live or settled, so finishing changes only its
 * words. A turn that only spoke has nothing to fold.
 */
export function turnFolds(turn: Turn): boolean {
  return (
    turn.work.some((entry) => entry.kind !== "message") || (turn.deferredWork?.length ?? 0) > 0
  );
}

/**
 * Whether a task's turn shows its whole story. Under way, it is told as it
 * happens: what the agent says between the steps it takes, in order. Settled,
 * it folds to its last word. The reader's own choice, once made, holds.
 */
export function turnOpen(turn: Turn, chosen: boolean | null): boolean {
  return chosen ?? turnState(turn) !== "settled";
}

/**
 * What a folded turn still shows: its last word — the reply the Run named, or
 * else the last thing the agent wrote. What it said on the way is part of the
 * story behind the status line, so it never runs into the answer.
 */
export function turnWords(turn: Turn): readonly WorkEntry[] {
  const last = turn.reply ?? turn.work.findLast((entry) => entry.kind === "message");
  const live = turn.work.filter(
    (entry) => entry.kind === "node" && entry.nodeKind !== "task" && entry.status === "running",
  );
  return last === undefined ? live : [last, ...live];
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
  return [turn.run, turn.reply, ...turn.work, ...turn.assignments].some(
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
  for (const original of groups) {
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
      group.entry.author.kind !== "human"
    )
      continue;
    if (group.kind === "turn" && !conversationTurnShows(group.turn, options)) continue;
    const previous = rows.at(-1)?.group;
    const joined =
      group.kind === "turn" &&
      previous?.kind === "message" &&
      previous.entry.messageKind === "input" &&
      previous.entry.runId !== null &&
      previous.entry.runId === group.turn.runId;
    rows.push({ group, key: joined ? `turn:after:${previous.entry.id}` : group.key });
  }
  return rows;
}

/**
 * Its reply, typing or why it has not started, the tasks it handed out, how
 * its Run ended, or its work on a computer. A turn nobody waited on shows only
 * a reply, a task that needs the reader, a failure or its work on a computer.
 */
function conversationTurnShows(turn: Turn, { atComputer, live }: ConversationRowOptions): boolean {
  if (turn.run?.compaction) return true;
  if (turn.run?.retry?.status === "retrying") return true;
  const { composing, reply, startHold, unprompted } = conversationTurn(turn);
  const ended =
    turn.run !== null &&
    (unprompted
      ? turn.run.status === "failed"
      : hasRunOutcome(turn.run) || (turn.run.attempt ?? 1) > 1);
  return (
    reply !== null ||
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

/** A Run's stretches as one turn: the last one's state, and all they did in order. */
function joinedTurn(turns: readonly Turn[]): Turn {
  const [only] = turns;
  const last = turns.at(-1);
  if (!last || !only) throw new Error("A reply gathers at least one turn.");
  if (turns.length === 1) return only;
  const deferredWork = turns.flatMap((turn) => turn.deferredWork ?? []);
  return {
    ...last,
    ...(deferredWork.length ? { deferredWork } : {}),
    assignments: turns.flatMap((turn) => turn.assignments),
    work: turns.flatMap((turn) => turn.work),
  };
}

/**
 * How far into a transcript its reader has been shown, by the Host's message
 * sequence. Active intermediate messages hold back the watermark until a reply
 * or addressed message settles their stretch, even if the Run continues.
 * A Run whose own entry is not loaded is under way while its turn still is.
 */
export function observedSequence(
  entries: readonly TranscriptEntry[],
  conversation: boolean,
): string | null {
  let unshown: bigint | null = null;
  if (conversation) {
    const runs = new Map<string, RunEntry>();
    const addressed = new Map<string, bigint>();
    for (const entry of entries) {
      if (
        entry.kind === "message" &&
        entry.addressedToUserId &&
        entry.published !== false &&
        entry.runId &&
        entry.sequence !== undefined
      ) {
        const sequence = BigInt(entry.sequence);
        if (sequence > (addressed.get(entry.runId) ?? -1n)) addressed.set(entry.runId, sequence);
      }
      if (entry.kind === "run" && entry.runId !== null) runs.set(entry.runId, entry);
    }
    for (const group of groupTranscriptEntries(entries)) {
      if (group.kind !== "turn") continue;
      const run = group.turn.runId === null ? undefined : runs.get(group.turn.runId);
      const underWay = run
        ? !isTerminalRunEntryStatus(run.status)
        : turnState(group.turn) !== "settled";
      // A turn that has answered shows what it wrote, though its Run goes on.
      if (!underWay || group.turn.reply !== null) continue;
      for (const entry of group.turn.work) {
        if (entry.kind !== "message" || entry.sequence === undefined) continue;
        const sequence = BigInt(entry.sequence);
        // An addressed message makes the preceding stretch observable while its Run continues.
        if (sequence <= (addressed.get(entry.runId ?? "") ?? -1n)) continue;
        if (unshown === null || sequence < unshown) unshown = sequence;
      }
    }
  }
  let furthest: bigint | null = null;
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.published === false) continue;
    if (entry.sequence === undefined) continue;
    const sequence = BigInt(entry.sequence);
    if (unshown !== null && sequence >= unshown) continue;
    if (furthest === null || sequence > furthest) furthest = sequence;
  }
  return furthest === null ? null : furthest.toString();
}

/** Only published messages the transcript shows can be missed by its reader. */
export function incomingTranscriptMessages(
  entries: readonly TranscriptEntry[],
  viewerUserId: string | null,
  conversation: boolean,
): readonly (MessageEntry & { readonly sequence: string })[] {
  // A turn's intermediate messages are inside its steps. Only its reply is
  // a message in the conversation, even after that turn has finished.
  const messages = conversation
    ? conversationRows(groupTranscriptEntries(entries), {
        live: false,
        atComputer: () => false,
      }).flatMap(({ group }) =>
        group.kind === "message"
          ? [group.entry]
          : group.kind === "turn" && group.turn.reply !== null
            ? [group.turn.reply]
            : [],
      )
    : entries.filter((entry): entry is MessageEntry => entry.kind === "message");
  return messages.filter(
    (entry): entry is MessageEntry & { readonly sequence: string } =>
      entry.kind === "message" &&
      entry.sequence !== undefined &&
      entry.published !== false &&
      entry.streaming !== true &&
      !(entry.author.kind === "human" && entry.author.userId === viewerUserId),
  );
}

/** What a turn did and wrote on the way to its reply. */
function stepsOf(turn: Turn): readonly WorkEntry[] {
  return turn.reply === null ? turn.work : turn.work.filter((entry) => entry !== turn.reply);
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
 * of its steps failed, is in the steps the line opens: the agent reads a
 * failed step and carries on, so a count of them beside the line would only
 * alarm. A Run that failed says so below the turn.
 */
export interface WorkSummary {
  /** While live, what the agent is doing now; once settled, how long it took. */
  readonly label: string;
  readonly state: TurnState;
}

/**
 * A task's turn's status line, or null when it has none. The line stands while
 * the turn is under way, when it has steps to open, and when its Run ended
 * without a reply, which only the line can say; a turn that settled on its
 * words alone did no work to sum up.
 */
export function workSummary(turn: Turn): WorkSummary | null {
  const { run } = turn;
  const state = turnState(turn);
  const silent = run?.status === "completed" && run.replyMessageId === null;
  if (state === "settled" && !turnFolds(turn) && !silent) return null;
  if (run?.status === "queued" && turn.inputQueuePaused) return { label: "Queued", state };
  if (state !== "settled") return { label: liveLabel(turn, state), state };
  // The work is what came before the reply: writing the answer is not more of it.
  const steps = stepsOf(turn);
  const duration = workDuration(steps, turn.deferredWork);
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
 * From the first thing the agent did to the last, less what it waited on a
 * person for. A decision is the person's, so its receipt bounds no work: it
 * can come long after a durable Request let the Run finish.
 */
function workDuration(
  work: readonly WorkEntry[],
  deferredWork?: readonly TurnDeferredWork[],
): string | null {
  const done = work.filter((entry) => entry.kind !== "request");
  const started = [
    ...done.map((entry) => Date.parse(entry.createdAt)),
    ...(deferredWork ?? []).map((entry) =>
      entry.startedAt ? Date.parse(entry.startedAt) : Number.NaN,
    ),
  ]
    .filter(Number.isFinite)
    .sort((left, right) => left - right)[0];
  const completed = [
    ...done.map((entry) =>
      Date.parse(
        entry.kind === "tool" || entry.kind === "reasoning" || entry.kind === "node"
          ? (entry.completedAt ?? entry.createdAt)
          : entry.createdAt,
      ),
    ),
    ...(deferredWork ?? []).map((entry) =>
      entry.endedAt ? Date.parse(entry.endedAt) : Number.NaN,
    ),
  ]
    .filter(Number.isFinite)
    .sort((left, right) => right - left)[0];
  if (started === undefined || completed === undefined || completed < started) return null;
  const waits = work
    .flatMap((entry) =>
      entry.kind === "request" && entry.waitedSince !== undefined
        ? [[Date.parse(entry.waitedSince), Date.parse(entry.createdAt)] as const]
        : [],
    )
    .sort(([left], [right]) => left - right);
  let waited = 0;
  let counted = started;
  for (const [from, to] of waits) {
    const begin = Math.max(from, counted);
    const end = Math.min(to, completed);
    if (end <= begin) continue;
    waited += end - begin;
    counted = end;
  }
  return formatDuration(completed - started - waited);
}

function countNoun(count: number, noun: string): string {
  const plural = noun === "search" ? "searches" : `${noun}s`;
  return `${count} ${count === 1 ? noun : plural}`;
}

/* ---- The digest ---- */

/**
 * Prose interrupts a tool group. Keeping it as a sibling prevents a tool or
 * run-status disclosure from owning the visibility of something the agent said.
 */
export type WorkRow =
  | {
      readonly entries: readonly (RequestReceiptEntry | ToolEntry | PlaceEntry)[];
      readonly places: readonly PlaceEntry[];
      readonly currentPlace: PlaceEntry | null;
      /** What the row's steps share, so a renderer can lay a Computer use row out as a timeline. */
      readonly group: StepGroup | null;
      readonly head: ActivityStepHead;
      readonly key: string;
      readonly kind: "steps";
    }
  | { readonly entry: MessageEntry; readonly key: string; readonly kind: "note" }
  /** A helper card, or a background activity. */
  | {
      readonly entry: NodeEntry;
      readonly head: ActivityStepHead;
      readonly key: string;
      readonly kind: "subagent" | "task";
    }
  /** Where the Run began acting in a browser tab: a point in the trace, not a span. */
  | { readonly entry: PlaceEntry; readonly key: string; readonly kind: "place" }
  | { readonly entry: ReasoningEntry; readonly key: string; readonly kind: "reasoning" };

export type StepGroup =
  | "browser"
  | "command"
  | "computer"
  | "edit"
  | "explore"
  | "integrations"
  | "integration-call"
  | "web";

// Bounds what a long turn mounts and redraws on each streamed step on a phone.
export const traceWindowRows = 30;

/**
 * The rows an open trace draws: its latest, where the story is, with how many
 * earlier ones wait behind one control. A kept entry extends the window back
 * to its row, including when it belongs to a digest. The last word stays drawn.
 */
export function traceWindow(
  rows: readonly WorkRow[],
  { showAll, keep }: { readonly showAll: boolean; readonly keep: string | null },
): { rows: readonly WorkRow[]; hidden: number } {
  let hidden = showAll ? 0 : Math.max(0, rows.length - traceWindowRows);
  if (keep !== null && hidden > 0) {
    const index = rows.findIndex((row) =>
      row.kind === "steps" ? row.entries.some((entry) => entry.id === keep) : row.entry.id === keep,
    );
    if (index >= 0) hidden = Math.min(hidden, index);
  }
  return { rows: hidden === 0 ? rows : rows.slice(hidden), hidden };
}

/**
 * Rows are only ever appended or grown, so a row's key — its first step — is
 * stable while the turn streams, and a row a reader opened stays open.
 */
export function workRows(work: readonly WorkEntry[]): WorkRow[] {
  type Steps = {
    entries: (RequestReceiptEntry | ToolEntry | PlaceEntry)[];
    group: StepGroup | null;
    /** Steps share a group and, for targeted calls, the same resource identity. */
    joinKey: string | null;
    key: string;
    kind: "steps";
  };
  const result: (Exclude<WorkRow, { kind: "steps" }> | Steps)[] = [];

  let pending: PlaceEntry[] = [];
  // A tab is entered while a command runs, so it joins the browser row still
  // open (reasoning doesn't close it), else the next browser command's row.
  // Only a tab with no browser row before the next message, Request or
  // subagent stands alone.
  let open: Steps | null = null;
  let browserRow: Steps | null = null;
  const flushPlaces = () => {
    for (const entry of pending) {
      if (browserRow) browserRow.entries.push(entry);
      else result.push({ entry, key: `place:${entry.id}`, kind: "place" });
    }
    pending = [];
    open = null;
    browserRow = null;
  };
  for (const entry of work) {
    if (entry.kind === "place") {
      // Only a page has a site; a window or phone place stands on its own row.
      if (entry.site === null) {
        flushPlaces();
        result.push({ entry, key: `place:${entry.id}`, kind: "place" });
        continue;
      }
      if (open) open.entries.push(entry);
      else pending.push(entry);
      continue;
    }
    if (entry.kind === "message" || entry.kind === "node" || entry.kind === "request")
      flushPlaces();
    const last = result.at(-1);
    if (entry.kind === "message") {
      result.push({ entry, key: `note:${entry.id}`, kind: "note" });
      continue;
    }
    if (entry.kind === "reasoning") {
      // Drop empty / redacted reasoning blocks that finished with no visible text so
      // non-thinking or redacted-thinking models never leave blank "Thought" rows.
      if (entry.state !== "streaming" && !hasVisibleReasoning(entry)) continue;
      result.push({ entry, key: `reasoning:${entry.id}`, kind: "reasoning" });
      continue;
    }
    if (entry.kind === "node") {
      result.push({
        entry,
        head: nodeHead(entry),
        key: `subagent:${entry.id}`,
        kind: entry.nodeKind === "task" ? "task" : "subagent",
      });
      continue;
    }
    const presentation = entry.kind === "tool" ? toolPresentation(entry) : null;
    const group =
      presentation?.kind === "browser" && presentation.command === null
        ? null
        : presentation
          ? stepGroup(presentation.kind)
          : null;
    const joinKey = entry.kind === "tool" && group !== null ? groupJoinKey(entry, group) : null;
    const places = group === "browser" ? pending : [];
    if (group === "browser") pending = [];
    let row: Steps;
    if (last?.kind === "steps" && joinKey !== null && last.joinKey === joinKey) {
      row = last;
      row.entries.push(...places, entry);
    } else {
      row = { entries: [...places, entry], group, joinKey, key: `row:${entry.id}`, kind: "steps" };
      result.push(row);
    }
    open = group === "browser" ? row : null;
    if (open) browserRow = open;
  }
  flushPlaces();

  return result.map((row) =>
    row.kind !== "steps"
      ? row
      : {
          entries: row.entries,
          group: row.group,
          head: browserRowHead(row.entries, row.group),
          places: rowPlaces(row.entries),
          currentPlace: row.entries.findLast((entry) => entry.kind === "place") ?? null,
          key: row.key,
          kind: "steps",
        },
  );
}

/**
 * Computer use folds steps on one app or phone. Runner ids keep computers
 * apart even when they share a display name.
 */
function groupJoinKey(tool: ToolEntry, group: StepGroup): string | null {
  if (group === "integration-call") {
    const subject = tool.integration;
    if (!subject || subject.effect !== "read") return null;
    return JSON.stringify([group, subject.integration, subject.account, subject.operation.name]);
  }
  if (group !== "computer") return group;
  const place = computerPlace(tool);
  return place
    ? place.kind === "phone"
      ? `phone:${place.runnerId}`
      : `computer:${place.bundleId}\u0000${place.runnerId}`
    : group;
}

function stepGroup(kind: StepKind): StepGroup | null {
  switch (kind) {
    case "browser":
      return "browser";
    case "command":
      return "command";
    case "list":
    case "read":
    case "search":
      return "explore";
    case "edit":
      return "edit";
    case "computer":
      return "computer";
    case "integration-call":
      return "integration-call";
    case "integration-lookup":
      return "integrations";
    case "web-page":
    case "web-search":
      return "web";
    default:
      return null;
  }
}

function rowPlaces(
  entries: readonly (RequestReceiptEntry | ToolEntry | PlaceEntry)[],
): PlaceEntry[] {
  const places = new Map<string, PlaceEntry>();
  for (const entry of entries) {
    if (entry.kind !== "place") continue;
    if (!places.has(entry.tabId)) places.set(entry.tabId, entry);
  }
  return [...places.values()];
}

function browserRowHead(
  entries: readonly (RequestReceiptEntry | ToolEntry | PlaceEntry)[],
  group: StepGroup | null,
): ActivityStepHead {
  const steps = entries.filter((entry) => entry.kind !== "place");
  const head = rowHead(steps, group);
  const places = rowPlaces(entries);
  if (group !== "browser") return head;
  const labels = places.map(
    (entry) => (entry.site ? pageSiteLabel(entry.site) : null) || entry.title || "Page",
  );
  const names =
    labels.length > 2
      ? `${labels.slice(0, 2).join(", ")} and ${labels.length - 2} more`
      : labels.join(" and ");
  const tools = steps.filter((entry) => entry.kind === "tool");
  const running = tools.findLast((entry) => entry.state === "running");
  return {
    ...head,
    label: `${running ? "Using" : "Used"} ${names || "the browser"}`,
    detail: countNoun(tools.length, "step"),
    detailKind: "prose",
    icon: "browser",
  };
}

function rowHead(
  entries: readonly (RequestReceiptEntry | ToolEntry)[],
  group: StepGroup | null,
): ActivityStepHead {
  const [first] = entries;
  if (first === undefined) throw new Error("A tool group must contain a step");
  if (group === "computer" && first.kind === "tool") return computerRowHead(entries, first);
  if (entries.length === 1 || group === null) return activityStepHead(first);

  const tools = entries.filter((entry): entry is ToolEntry => entry.kind === "tool");
  const running = tools.findLast((entry) => entry.state === "running");
  const errors = errorCount(tools);
  const tone: ActivityTone = running
    ? "running"
    : tools.some((entry) => entry.state === "stopped" || entry.state === "declined")
      ? "stopped"
      : errors === tools.length
        ? "error"
        : "done";
  const live = running ? toolPresentation(running) : null;
  const liveDetail = live ? live.hint || live.activeLabel : null;
  const presentations = tools.map(toolPresentation);

  switch (group) {
    case "browser":
      return {
        detail: countNoun(tools.length, "step"),
        detailKind: "prose",
        duration: null,
        errors,
        icon: "browser",
        label: running ? "Using the browser" : "Used the browser",
        tone,
      };
    case "command":
      return {
        detail: liveDetail ?? "",
        detailKind: "code",
        duration: null,
        errors,
        icon: "terminal",
        label: running ? "Running commands" : `Ran ${tools.length} commands`,
        tone,
      };
    case "explore":
      return {
        detail: liveDetail ?? exploreCounts(presentations),
        detailKind: liveDetail ? "code" : "prose",
        duration: null,
        errors,
        icon: "search",
        label: running ? "Exploring" : "Explored",
        tone,
      };
    case "edit": {
      const paths = [...new Set(presentations.flatMap((presentation) => presentation.paths))];
      return {
        detail: paths.map(baseName).join(", "),
        detailKind: "code",
        duration: null,
        errors,
        icon: "pencil",
        label: running
          ? "Editing files"
          : `Edited ${paths.length > 1 ? `${paths.length} files` : paths.length === 1 ? baseName(paths[0] ?? "") : `${tools.length} times`}`,
        tone,
      };
    }
    case "computer":
      throw new Error("A Computer use row has its own head");
    case "integration-call": {
      const latest = tools.at(-1);
      if (!latest) throw new Error("An integration group must contain a call");
      const presentation = toolPresentation(running ?? latest);
      return {
        detail: `${presentation.hint} · ${countNoun(tools.length, "call")}`,
        detailKind: "prose",
        duration: null,
        errors,
        icon: "puzzle",
        label: (running ?? latest).integration?.operation.title ?? presentation.label,
        tone,
      };
    }
    case "integrations": {
      // Every search here was a Mac listing its apps, or some were integration lookups.
      const listingApps = tools.every(listsAppsOnMac);
      const searches = tools.filter(
        (entry) =>
          entry.step.kind === "tools" &&
          (entry.step.action === "apps" ||
            entry.step.action === "devices" ||
            entry.step.action === "search"),
      );
      const looked = [...new Set(presentations.map((presentation) => presentation.hint))];
      return {
        detail:
          liveDetail ??
          (searches.length > 0
            ? searchedFor(searches.map((entry) => entry.step.target))
            : looked.filter(Boolean).join(", ")),
        detailKind: "prose",
        duration: null,
        errors,
        icon: "puzzle",
        label: running
          ? listingApps
            ? "Listing apps on a Mac"
            : "Looking up tools"
          : listingApps
            ? "Listed apps on a Mac"
            : "Looked up tools",
        tone,
      };
    }
    case "web": {
      const searches = presentations.filter(
        (presentation) => presentation.kind === "web-search",
      ).length;
      const pages = presentations.length - searches;
      return {
        detail:
          liveDetail ??
          [
            searches > 0 ? countNoun(searches, "search") : "",
            pages > 0 ? countNoun(pages, "page") : "",
          ]
            .filter(Boolean)
            .join(", "),
        detailKind: liveDetail ? "code" : "prose",
        duration: null,
        errors,
        icon: "globe",
        label: running
          ? "Browsing the web"
          : pages === 0
            ? "Searched the web"
            : searches === 0
              ? `Read ${pages} pages`
              : "Browsed the web",
        tone,
      };
    }
  }
}

/**
 * One app or phone, however many steps it took. A Mac row names the app and
 * the Mac; a phone row names the phone once. Reading how to act stays in the
 * row but is not counted as a step taken on the computer. A step that stopped before finishing only paints the row while
 * it is the latest thing that happened, so a stop the agent recovered from
 * reads as done.
 */
function computerRowHead(
  entries: readonly (RequestReceiptEntry | ToolEntry)[],
  first: ToolEntry,
): ActivityStepHead {
  const place = computerPlace(first);
  const tools = entries.filter((entry): entry is ToolEntry => entry.kind === "tool");
  const errors = errorCount(tools);
  if (tools.length === 1) {
    const head = activityStepHead(first);
    return {
      ...head,
      detail:
        head.detail ||
        (first.state === "running" && place?.kind !== "phone" ? "" : computerStepPlace(first)),
      detailKind: "prose",
    };
  }
  const app = place?.kind === "phone" ? place.computer : (place?.app ?? "an app");
  const running = tools.findLast((entry) => entry.state === "running");
  if (running) {
    return {
      detail:
        place?.kind === "phone" &&
        running.integration?.effect === "read" &&
        isComputerUseCall(running)
          ? "Looking"
          : toolPresentation(running).activeLabel,
      detailKind: "prose",
      duration: null,
      errors,
      icon: "laptop",
      label: `Using ${app}`,
      tone: "running",
    };
  }
  const calls = tools.filter(isComputerUseCall).length;
  const latest = tools.at(-1);
  return {
    detail: [
      calls > 0 ? countNoun(calls, "step") : "",
      place?.kind === "app" ? `on ${place.computer}` : "",
    ]
      .filter(Boolean)
      .join(" "),
    detailKind: "prose",
    duration: null,
    errors,
    icon: "laptop",
    label: `Used ${app}`,
    tone: latest ? toolTone(latest) : "done",
  };
}

/**
 * Where a Computer use step happened outside its row. A phone is named only
 * when the step itself does not already name it.
 */
function computerStepPlace(tool: ToolEntry): string {
  const place = computerPlace(tool);
  if (!place) return "";
  if (place.kind === "phone") return computerStepNamesPlace(tool) ? "" : place.computer;
  return computerStepNamesPlace(tool)
    ? `on ${place.computer}`
    : `${place.app} on ${place.computer}`;
}

function listsAppsOnMac(tool: ToolEntry): boolean {
  return tool.step.kind === "tools" && tool.step.action === "apps";
}

function exploreCounts(presentations: readonly ToolPresentation[]): string {
  const reads = presentations.filter((presentation) => presentation.kind === "read").length;
  const searches = presentations.length - reads;
  return [
    reads > 0 ? `${reads} ${reads === 1 ? "file" : "files"}` : "",
    searches > 0 ? countNoun(searches, "search") : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/** Whether a reasoning entry carries text worth showing (or truncated text to fetch on open). */
export function hasVisibleReasoning(
  entry: Pick<ReasoningEntry, "previewTruncated" | "text">,
): boolean {
  return entry.text.trim().length > 0 || entry.previewTruncated === true;
}

/**
 * One collapsible stretch of non-prose work (`reasoning`, `steps`, `place`, `task`)
 * between visible assistant messages or subagent cards. Folding heterogeneous stretches
 * keeps streaming and settled turns scannable across every harness and screen size.
 */
export interface WorkTraceGroup {
  readonly duration: string | null;
  readonly errors: number;
  readonly icon: ActivityIcon;
  readonly key: string;
  readonly live: boolean;
  readonly liveLabel: string;
  readonly liveThought: string | null;
  readonly onlyThinking: boolean;
  readonly places: readonly PlaceEntry[];
  readonly rows: readonly WorkRow[];
  readonly settledLabel: string;
  readonly stepCount: number;
  readonly thoughtCount: number;
  readonly tone: ActivityTone;
}

export type WorkTraceItem =
  | { readonly key: string; readonly kind: "row"; readonly row: WorkRow }
  | { readonly group: WorkTraceGroup; readonly key: string; readonly kind: "work-group" };

/**
 * Groups consecutive non-prose `WorkRow` items (thoughts, mixed tool calls, places,
 * background tasks) between visible assistant messages (`note`) and subagent cards.
 * Single-row stretches stay unnested; stretches with 2+ rows fold into one `WorkTraceGroup`.
 */
export function workTraceGroups(
  rows: readonly WorkRow[],
  options: { readonly active?: boolean; readonly minGroupSize?: number } = {},
): WorkTraceItem[] {
  const active = options.active === true;
  const minGroupSize = Math.max(2, options.minGroupSize ?? 2);
  const segments: (
    | { readonly kind: "single"; readonly row: WorkRow }
    | { readonly kind: "stretch"; readonly rows: WorkRow[] }
  )[] = [];
  let stretch: WorkRow[] = [];
  const flush = () => {
    if (stretch.length === 0) return;
    if (stretch.length < minGroupSize) {
      for (const row of stretch) segments.push({ kind: "single", row });
    } else {
      segments.push({ kind: "stretch", rows: stretch });
    }
    stretch = [];
  };
  for (const row of rows) {
    if (row.kind === "note" || row.kind === "subagent") {
      flush();
      segments.push({ kind: "single", row });
    } else {
      stretch.push(row);
    }
  }
  flush();

  const lastStretchIndex = segments.findLastIndex((segment) => segment.kind === "stretch");
  return segments.map((segment, index): WorkTraceItem => {
    if (segment.kind === "single") {
      return { key: segment.row.key, kind: "row", row: segment.row };
    }
    const group = buildWorkTraceGroup(segment.rows, {
      active,
      trailing: index === lastStretchIndex,
    });
    return { group, key: group.key, kind: "work-group" };
  });
}

function buildWorkTraceGroup(
  rows: readonly WorkRow[],
  { active, trailing }: { readonly active: boolean; readonly trailing: boolean },
): WorkTraceGroup {
  const first = rows[0]!;
  const thoughts: ReasoningEntry[] = [];
  const placesByTab = new Map<string, PlaceEntry>();
  let stepCount = 0;
  let errors = 0;
  let anyRunning = false;
  let anyStopped = false;
  let activeHead: ActivityStepHead | null = null;
  let latestStepHead: ActivityStepHead | null = null;
  let latestThought: ReasoningEntry | null = null;
  const timestamps: { start: number; end: number }[] = [];

  for (const row of rows) {
    if (row.kind === "reasoning") {
      thoughts.push(row.entry);
      latestThought = row.entry;
      if (active && row.entry.state === "streaming") anyRunning = true;
      const start = Date.parse(row.entry.createdAt);
      const end = Date.parse(row.entry.completedAt ?? row.entry.createdAt);
      if (Number.isFinite(start) && Number.isFinite(end)) timestamps.push({ start, end });
      continue;
    }
    if (row.kind === "place") {
      stepCount += 1;
      placesByTab.set(row.entry.tabId, row.entry);
      continue;
    }
    if (row.kind === "task") {
      stepCount += 1;
      latestStepHead = row.head;
      if (active && row.head.tone === "running") {
        anyRunning = true;
        activeHead = row.head;
      }
      if (row.head.tone === "error") errors += 1;
      if (row.head.tone === "stopped") anyStopped = true;
      continue;
    }
    if (row.kind === "steps") {
      for (const place of row.places) placesByTab.set(place.tabId, place);
      const concrete = row.entries.filter((entry) => entry.kind !== "place");
      stepCount += Math.max(1, concrete.length);
      errors += row.head.errors;
      latestStepHead = row.head;
      if (active && row.head.tone === "running") {
        anyRunning = true;
        activeHead = row.head;
      }
      if (row.head.tone === "stopped") anyStopped = true;
      for (const entry of concrete) {
        if (entry.kind === "tool") {
          const start = Date.parse(entry.createdAt);
          const end = Date.parse(entry.completedAt ?? entry.createdAt);
          if (Number.isFinite(start) && Number.isFinite(end)) timestamps.push({ start, end });
        }
      }
    }
  }

  const onlyThinking = stepCount === 0 && thoughts.length > 0;
  const live = active && (anyRunning || trailing);
  const places = [...placesByTab.values()];
  const started = timestamps.length > 0 ? Math.min(...timestamps.map((t) => t.start)) : null;
  const completed = timestamps.length > 0 ? Math.max(...timestamps.map((t) => t.end)) : null;
  const elapsed =
    started !== null && completed !== null && completed >= started ? completed - started : null;
  const duration = elapsed !== null && elapsed >= 1_000 ? formatDuration(elapsed) : null;

  const latestThoughtText = latestThought ? liveThoughtLine(latestThought.text) : "";
  const liveLabel = activeHead
    ? activeHead.label
    : live && latestThought?.state === "streaming"
      ? "Thinking"
      : latestStepHead
        ? latestStepHead.label
        : onlyThinking
          ? "Thinking"
          : "Working";
  const liveThought =
    live && latestThoughtText && latestThoughtText !== liveLabel ? latestThoughtText : null;

  const siteLabels = places
    .map((entry) => (entry.site ? pageSiteLabel(entry.site) : null) || entry.title)
    .filter((label): label is string => Boolean(label));
  const settledLabel = onlyThinking
    ? duration
      ? `Thought for ${duration}`
      : "Thought"
    : buildWorkGroupSettledLabel({
        duration,
        siteLabels,
        stepCount,
        thoughtCount: thoughts.length,
      });

  const icon: ActivityIcon = activeHead
    ? activeHead.icon
    : onlyThinking
      ? "asterisk"
      : places.length > 0
        ? "browser"
        : (latestStepHead?.icon ?? "sparkles");

  const tone: ActivityTone = live
    ? "running"
    : errors > 0 && errors >= stepCount && stepCount > 0
      ? "error"
      : anyStopped
        ? "stopped"
        : "done";

  return {
    duration,
    errors,
    icon,
    key: `group:${first.key}`,
    live,
    liveLabel,
    liveThought,
    onlyThinking,
    places: places.slice(0, 3),
    rows,
    settledLabel,
    stepCount,
    thoughtCount: thoughts.length,
    tone,
  };
}

/**
 * Turn-aware trace layout shared by Web and Mobile.
 *
 * A turn with its own `WorkStatus` header already folds a single contiguous stretch
 * of work behind that header, so wrapping a single-stretch turn inside another closed
 * `WorkGroup` would create double-folding. `turnTraceItems` therefore folds stretches
 * into `WorkGroup`s when:
 *   - there is no outer turn status line (`hasTurnStatus === false`, e.g. Chat Activity), or
 *   - intermediate prose precedes work (multiple interleaved stretches around prose).
 *
 * Single-stretch turns stay unnested directly under `WorkStatus` (and callers may cap
 * long live stretches inside a bounded auto-following scroll viewport).
 */
export function turnTraceItems(
  rows: readonly WorkRow[],
  options?: {
    readonly active?: boolean;
    readonly folded?: boolean;
    readonly hasTurnStatus?: boolean;
  },
): WorkTraceItem[] {
  const active = options?.active ?? false;
  const folded = options?.folded ?? false;
  const hasTurnStatus = options?.hasTurnStatus ?? true;
  if (folded) {
    return rows.map((row) => ({ key: row.key, kind: "row", row }));
  }
  const hasProseBeforeWork = rows.some(
    (row, index) =>
      row.kind === "note" &&
      rows.slice(index + 1).some((after) => after.kind !== "note" && after.kind !== "subagent"),
  );
  if (!hasTurnStatus || hasProseBeforeWork) {
    return workTraceGroups(rows, { active, minGroupSize: 3 });
  }
  return rows.map((row) => ({ key: row.key, kind: "row", row }));
}

function buildWorkGroupSettledLabel({
  duration,
  siteLabels,
  stepCount,
  thoughtCount,
}: {
  readonly duration: string | null;
  readonly siteLabels: readonly string[];
  readonly stepCount: number;
  readonly thoughtCount: number;
}): string {
  const parts: string[] = [];
  if (siteLabels.length > 0) {
    const names =
      siteLabels.length > 2
        ? `${siteLabels.slice(0, 2).join(", ")} +${siteLabels.length - 2}`
        : siteLabels.join(" & ");
    parts.push(`Used ${names}`);
  } else if (thoughtCount > 0) {
    parts.push("Thought");
  }
  if (stepCount > 0) parts.push(countNoun(stepCount, "step"));
  if (parts.length === 0) return duration ? `Worked for ${duration}` : "Worked";
  return parts.join(" · ");
}

function thoughtHead(thoughts: readonly ReasoningEntry[], active = true): ActivityStepHead {
  const streaming = active && thoughts.some((entry) => entry.state === "streaming");
  const last = thoughts.at(-1);
  const elapsed = thoughts.reduce((sum, entry) => sum + (elapsedMilliseconds(entry) ?? 0), 0);
  return {
    detail: last ? liveThoughtLine(last.text) : "",
    detailKind: "prose",
    duration: null,
    errors: 0,
    icon: "asterisk",
    label: streaming
      ? "Thinking"
      : elapsed >= 1_000
        ? `Thought for ${formatDuration(elapsed)}`
        : "Thought",
    tone: streaming ? "running" : "done",
  };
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
        // A declined Request, or a sign-in that did not sign in, must not read
        // as done at a glance.
        icon: entry.declined ? "stop" : entry.succeeded === false ? "alert-circle" : "check-circle",
        label: entry.title,
        tone: entry.declined || entry.succeeded === false ? "stopped" : "decided",
      };
    case "reasoning":
      return thoughtHead([entry], options?.active ?? true);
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
  const ran =
    node.completedAt === null ? null : Date.parse(node.completedAt) - Date.parse(node.createdAt);
  return {
    detail: node.model ?? "",
    detailKind: "prose",
    duration: ran !== null && ran >= 1_000 ? formatDuration(ran) : null,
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

function errorCount(tools: readonly ToolEntry[]): number {
  return tools.filter((tool) => toolTone(tool) === "error").length;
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
 * A reasoning trace's single-line preview across every model and harness:
 * extracts a leading bold `**Heading**` (Codex, Gemini/Antigravity, Muse) when
 * present, otherwise strips Markdown markup and returns the first clean sentence
 * (including CJK sentence punctuation).
 */
export function liveThoughtLine(markdown: string): string {
  const cleaned = markdown.replace(/<\/?thought>/giu, "");
  const heading = /^\s*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?:\n|$)/u.exec(cleaned)?.[1];
  const text = (heading ?? cleaned)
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

/** A reasoning summary's first line, without the Markdown that dresses it as a heading. */
export function reasoningHeadline(text: string): string {
  return liveThoughtLine(text);
}

/**
 * The trace carries a duration only when it says something. Sub-second calls
 * are the common case and their timing is noise.
 */
function significantDuration(entry: ReasoningEntry | ToolEntry): string | null {
  const elapsed = elapsedMilliseconds(entry);
  return elapsed === null || elapsed < 1_000 ? null : formatDuration(elapsed);
}

function elapsedMilliseconds(entry: ReasoningEntry | ToolEntry): number | null {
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
    case "read":
      return present({
        activeLabel: step.subject
          ? `Reading ${step.subject}`
          : paths.length > 1
            ? "Reading files"
            : "Reading a file",
        command,
        hint: paths.join(", ") || (step.target ?? ""),
        icon: "file",
        kind: "read",
        label: step.subject
          ? `Read ${step.subject}`
          : paths.length > 1
            ? `Read ${paths.length} files`
            : "Read a file",
        paths,
      });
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
    case "edit":
      return present({
        activeLabel: "Editing files",
        hint: paths.join(", "),
        icon: "pencil",
        kind: "edit",
        label: paths.length === 1 ? `Edited ${baseName(paths[0] ?? "")}` : "Edited files",
        paths,
      });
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
      return present({
        activeLabel: "Running a subagent",
        hint: step.target ?? "",
        icon: "share",
        kind: "delegate",
        label: "Ran a subagent",
      });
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
 * names only its actions, because the row it sits in names the app, so a step
 * shown outside that row names the app beside it.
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

/** A step that reads the same whatever it was given. */
function said([activeLabel, label]: StepWords, icon: ActivityIcon): HomeStep {
  return () => present({ activeLabel, hint: "", icon, kind: "tool", label });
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
  ["browser_use", said(["Running a browser script", "Ran a browser script"], "browser")],
  [
    "browser_connect",
    said(["Opening direct browser control", "Opened direct browser control"], "browser"),
  ],
  ["browser_session_close", said(["Closing the browser", "Closed the browser"], "browser")],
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
      output: task,
      outputLabel: "Task",
      summary: "",
    };
  }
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
    output: toolOutputText(tool),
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
  const base = { argumentsText: toolArgumentsText(tool), collapsed: true, command: null };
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
  if (isRunEngineRetired(run)) return "Run cut short";
  if (options?.conversation === true) return "Stopped.";
  return options?.mobile === true ? "This run stopped." : "Run stopped.";
}

export function runInterruptedMessage(
  run: Pick<RunEntry, "interruptedCause" | "status">,
): string | null {
  if (isRunEngineRetired(run)) {
    return "This Run was cut short: Opensteer had to end its shared engine to make sure another task had stopped; it will start again when work next needs it. What it was doing at that moment may not have finished; send a message to continue.";
  }
  return null;
}

export function runOutcomeTitle(
  run: Pick<RunEntry, "error" | "status">,
  options?: { readonly conversation?: boolean | undefined; readonly mobile?: boolean | undefined },
): string {
  if (isRunTerminationUnproven(run)) return "Couldn’t confirm this stopped";
  if (options?.conversation === true) return "Opensteer couldn’t finish";
  return options?.mobile === true ? "This run failed" : "Run failed";
}

export function runOutcomeMessage(run: Pick<RunEntry, "error" | "status">): string | null {
  if (isRunTerminationUnproven(run)) {
    return "Stopping could not be confirmed. Something from this Run may still be running on that device.";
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
        icon: isRunEngineRetired(entry) ? "alert-circle" : "stop",
        label: runInterruptedTitle(entry),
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
