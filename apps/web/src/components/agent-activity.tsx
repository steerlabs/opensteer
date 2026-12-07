import { AsleepStepLine, isAsleepStep } from "./asleep-moment.js";
import { RetainedToolImage } from "./asset-image.js";
import { useVirtualTranscript } from "./virtual-transcript.js";
import { useWindowedRows } from "./workspace/windowed-rows.js";
import {
  hostMessageOutbox,
  messageDeliveryActions,
  messageDeliveryStatusShown,
  type MessageDeliveryAction,
} from "@opensteer/client/host";
import {
  presentClientIssue,
  presentDeliveryActions,
  presentMessageActionFailure,
  presentMessageDelivery,
  presentMessageTakeBack,
} from "@opensteer/client/feedback";
import { ActionLine } from "./action-line.js";
import { MessageDelivery } from "./message-delivery.js";
import { Refusal, useAction } from "./use-action.js";
import {
  TranscriptImageContext,
  useClientConnectionName,
  useMainComputerAway,
} from "@opensteer/client/react";
import { AssetImage } from "./asset-image.js";
import {
  compactionDisclosure,
  compactionLabel,
  providerRetryDetail,
  providerRetryLabel,
} from "@opensteer/client/host";
import {
  useTabRead,
  useToolOutput,
  useTranscriptMessage,
  useTranscriptText,
} from "@opensteer/client/react";
import { copyText } from "@opensteer/shared/clipboard";
import { voiceCallSeed } from "@opensteer/core";
import { AppCard } from "./apps/app-card.js";
import { AppMark } from "./computer-apps/app-icons.js";
import { useTaskSnapshot } from "./task-rows.js";
import { taskMark, threadMark } from "@opensteer/client/host";
import { pluginReceiptOutcome } from "./plugins/plugin-request-receipt.js";
import {
  createContext,
  memo,
  useContext,
  useCallback,
  Fragment,
  Suspense,
  lazy,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  TabStore,
  type BrowserSessionUseSummary,
  type HostSnapshot,
  incomingMessageAction,
  activityStepHead,
  conversationActivities,
  conversationActivityTurn,
  conversationPlaces,
  conversationRows,
  transcriptRowItemId,
  passwordsSetupOffer,
  type PasswordsSetupOffer,
  conversationTurn,
  formatClockTime,
  groupTranscriptEntries,
  hasRunOutcome,
  isRunEngineRetired,
  isRunTerminationUnproven,
  runInterruptedMessage,
  runInterruptedTitle,
  runOutcomeMessage,
  runOutcomeTitle,
  silentRunLabel,
  isTerminalRunEntryStatus,
  incomingMessagePreview,
  justSent,
  messagePages,
  placeReply,
  replyPlaces,
  threadActivityIndicator,
  toolBody,
  turnComputer,
  turnState,
  turnTraceItems,
  workRows,
  type WorkTraceGroup,
  traceWindow,
  workSummary,
  folderMonogram,
  messageAuthorName,
  messageFoldLines,
  turnFolds,
  turnOpen,
  turnWords,
  subagentTurnModel,
  SubagentCache,
  type AgentCard,
  type AgentGroup,
  type SubagentDetailEntry,
  type SubagentReader,
  type ActivityStepHead,
  type ActivityTone,
  type ConversationActivity as ReplyActivity,
  type ConversationActivitySelection,
  type AssignmentEntry,
  type AnsweredQuestionEntry,
  type DelegationEntry,
  type MessageEntry,
  type TranscriptGroup,
  type PlaceEntry,
  type ReasoningEntry,
  type ReplyPlace,
  type RequestReceiptEntry,
  type RunEntry,
  type ThreadActivity,
  type ToolEntry,
  type TranscriptEntry,
  type Turn,
  type TurnDeferredWork,
  type WorkEntry,
  type WorkRow,
  type WorkSummary,
  type HostClient,
} from "@opensteer/client/host";
import {
  computerUseNow,
  computerUseNowSummary,
  computerUseStop,
  computerUseStopLabel,
  computerUseStops,
  computerUseStopSentence,
  type ComputerUseNow,
  type ComputerUseStop,
} from "@opensteer/client/integrations";
import { useComputerUseStop, useComputerUseStopForRun } from "@opensteer/client/react";
import type { AssignmentSummary, BrowserPageContentPart, WaitingRequest } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { replyParts, type ReplyPart } from "@opensteer/shared/markdown";
import {
  TranscriptHostClientContext,
  MessageAttachments,
} from "./attachments/message-attachments.js";
import { CopyMark } from "./copy-mark.js";
import type { MarkdownProfile } from "./markdown.js";
import { readableMarkdown } from "./references/readable-markdown.js";
import { Dialog } from "./dialog.js";
import { Icon, type IconName } from "./icon.js";
import { LoadingRows } from "./loading-rows.js";
import { Popover } from "./popover.js";
import { SiteMark } from "./site-mark.js";
import {
  appChip,
  pageChip,
  phoneChip,
  sameChip,
  sameChips,
  SurfaceChip,
  SurfaceChips,
  SurfaceLink,
  type ChipSurface,
} from "./surface-chips.js";
import { MessageFold } from "./message-fold.js";
import { AnsweredQuestionRow } from "./answered-question.js";
import { useToast } from "./toast.js";
import { TaskMark, AgentOrb } from "./workspace/task-mark.js";
import { automationPath, useMediaQuery } from "../ui-utils.js";
import { AreaLink } from "./workspace/area-link.js";
import { DelegationLine } from "./task-line.js";
import { EditedMark } from "./message-revisions.js";
import { AgentFolds, AgentGroupRow, AgentRow, AgentsLive, WorkflowRow } from "./subagent-rows.js";
import { act, failureWords } from "./use-action.js";

// Fetched with this module, not when a reply is first drawn: until it lands a
// reply shows its raw Markdown, and on a weak link that wait is what people see.
const markdownChunk = import("./markdown.js");
const Markdown = lazy(() => markdownChunk);

/**
 * The newest rows stay drawn wherever the reader is, so streaming and following the tail never
 * flicker: a screen's height of them, at most eight. A long report is a screen by itself, so a
 * research task holds only its last reply.
 */
const transcriptTail = { rows: 8, px: 900 } as const;

const TranscriptLive = createContext(true);
/**
 * The request a waiting turn waits on is on screen, above the composer: a
 * "Waiting for you" line beside it would only repeat it.
 */
const RequestShown = createContext(false);
/**
 * A conversation reads as messages: Opensteer's reply is its bubble, and what
 * the turn did on the way there opens from it on request.
 */
const ConversationMode = createContext(false);
/** Quotes a reply into this conversation's composer. */
const ReplyWith = createContext<((message: MessageEntry) => void) | undefined>(undefined);
/** Opens a reply's Activity from the control the reader pressed. */
const OpenActivity = createContext<((turnKey: string, opener: HTMLElement) => void) | undefined>(
  undefined,
);
/** Each conversation turn's Activity, by turn key: the reply it belongs to. */
const ActivityOfTurn = createContext<ReadonlyMap<string, ReplyActivity>>(new Map());
/** The Activity a reply, or its typing, opened and still owns, if one is open. */
const ActivityOpenedFrom = createContext<ReplyActivityOwner | null>(null);
/**
 * Hands the conversation the control the owned Activity hangs from. The reply
 * under way that opened it becomes a reply, and the panel moves to that
 * reply's More rather than losing what it hung from.
 */
const ActivityAnchor = createContext<Dispatch<SetStateAction<HTMLElement | null>> | undefined>(
  undefined,
);

/**
 * A reply whose menu, or whose typing, opened the Activity on
 * screen: that control holds the panel until it closes, and nothing else
 * claims it.
 */
export interface ReplyActivityOwner {
  /** The panel's id, for the owning control's `aria-controls`. */
  readonly panelId: string;
  readonly turnKey: string;
  /** Closes the panel: the typing pressed again. */
  readonly onClose: () => void;
}
/** Activity reads as sentences: what each step did, not how long it took. */
const QuietSteps = createContext(false);
/** Draws the tasks one turn handed out, where they were handed out. */
type TaskRenderer = (entries: readonly AssignmentEntry[]) => ReactNode;
const TaskViews = createContext<TaskRenderer | undefined>(undefined);
/** The reader's Home: a message from it leads to Home itself, not to a Thread page. */
/** Every browser this reader can see, which a Run's pages are looked up in. */
const TranscriptBrowserUses = createContext<readonly BrowserSessionUseSummary[]>([]);
/**
 * The person's tabs, as links in the transcript open them. Each view that draws a tab reads it from
 * here itself (`useTabRead`), so a tab changing redraws the chips that draw it and nothing else.
 */
export type TranscriptTabSource = Pick<HostSnapshot, "tabs" | "browserProfiles">;
const noTabs: TranscriptTabSource = { tabs: new TabStore(), browserProfiles: [] };
const TranscriptBrowsers = createContext<TranscriptTabSource>(noTabs);
/** Whose transcript this is and the reader's Workspaces, which say who speaks in it. */
const Speakers = createContext<{
  readonly threadId: string | null;
}>({ threadId: null });

/**
 * The reader's Macs, and the client that stops one. Given, a live turn at work
 * on one of them says so where its status goes, with the Stop that ends it.
 */
export interface TranscriptComputers {
  readonly hostClient: HostClient;
  readonly machines: readonly MachineSummary[];
}
const ReaderComputers = createContext<TranscriptComputers | null>(null);

/** What the transcript's helper cards are read from, and whose transcript it is. */
interface AgentSource {
  readonly reader: SubagentReader;
  readonly threadId: string;
  /** Keeps each row's model the same object while it is unchanged, so only changed rows redraw. */
  readonly cache: SubagentCache;
}
/**
 * The source changes with every transcript update; rows read it through this store so only the
 * turns that draw helpers redraw when it does.
 */
class AgentSourceStore {
  #value: AgentSource;
  readonly #listeners = new Set<() => void>();
  constructor(value: AgentSource) {
    this.#value = value;
  }
  get = () => this.#value;
  set(value: AgentSource) {
    if (value === this.#value) return;
    this.#value = value;
    for (const listener of this.#listeners) listener();
  }
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
}
const AgentReader = createContext<AgentSourceStore | null>(null);
const noAgentSubscription = () => () => {};
const noAgentSource = () => null;

const noReader: SubagentReader = {
  assignments: {},
  connection: "connected",
  environments: [],
  network: "online",
  requests: {},
  threads: [],
  transcripts: {},
  waitingRequests: [],
};

/**
 * The reader the shared subagent model reads: the screen's own snapshot with
 * this transcript as drawn, and offline whenever the transcript is not live,
 * so a card says "Last known" exactly when the trace does.
 */
function useAgentSource(
  source: SubagentReader | null,
  entries: readonly TranscriptEntry[],
  threadId: string | null,
  live: boolean,
): AgentSourceStore {
  const cache = useMemo(() => new SubagentCache(), []);
  const value = useMemo(() => {
    const base = source ?? noReader;
    const id = threadId ?? "";
    const transcripts =
      base.transcripts?.[id] === entries
        ? base.transcripts
        : { ...base.transcripts, [id]: entries };
    return {
      cache,
      threadId: id,
      reader: {
        ...base,
        connection: live ? base.connection : "offline",
        transcripts,
      },
    };
  }, [cache, entries, live, source, threadId]);
  const [store] = useState(() => new AgentSourceStore(value));
  useLayoutEffect(() => store.set(value), [store, value]);
  return store;
}

/** Persists disclosure open/closed state across virtualized row unmounts, keyed by stable id. */
const TranscriptDisclosures = createContext<Map<string, boolean> | null>(null);

function usePersistentDisclosure(
  key: string,
  defaultOpen = false,
): [boolean, (next: boolean) => void] {
  const store = useContext(TranscriptDisclosures);
  const [open, setOpenState] = useState<boolean>(() => store?.get(key) ?? defaultOpen);
  const setOpen = useCallback(
    (next: boolean) => {
      store?.set(key, next);
      setOpenState(next);
    },
    [key, store],
  );
  return [open, setOpen];
}

const noWaitingRequests: readonly WaitingRequest[] = [];
const noActivities: ReadonlyMap<string, ReplyActivity> = new Map();
const noAssignments: Readonly<Record<string, AssignmentSummary>> = {};
const noBrowserUses: readonly BrowserSessionUseSummary[] = [];
const noPinnedRowKeys: readonly string[] = [];

/** The one or two rows live work appended after `before`, each of whose rows stands where it was. */
function appendedKeys(before: readonly string[], after: readonly string[]): string[] {
  if (before.length === 0) return [];
  const added = after.length - before.length;
  if (added < 1 || added > 2) return [];
  for (let index = 0; index < before.length; index++) {
    if (after[index] !== before[index]) return [];
  }
  return after.slice(before.length);
}

/** The arrival motion, set on the element itself so later renders of the row never cut it short. */
function riseIn(element: HTMLElement) {
  element.classList.add("transcript__virtual-slot--arrived");
  element.addEventListener(
    "animationend",
    () => element.classList.remove("transcript__virtual-slot--arrived"),
    { once: true },
  );
}

/**
 * The agent's side of the conversation.
 *
 * Prose and compact tool rows share the reading stream. The run's status is
 * a separate line: it never controls whether the agent's words are visible.
 */
export const AgentTranscript = memo(function AgentTranscript({
  activity = "idle",
  workLine = null,
  attachmentReader = null,
  conversation = false,
  computers = null,
  live = true,
  entries,
  waitingRequests = noWaitingRequests,
  assignments = noAssignments,
  browserSessions = noTabs,
  browserUses = noBrowserUses,
  activityOwner = null,
  onOpenActivity,
  onReply,
  onActivityAnchor,
  renderTask,
  requestShown = false,
  revealMessage = null,
  startHold = null,
  threadId = null,
  inputQueuePaused = false,
  queued = null,
  afterQueue = noLocalMessages,
  renderPasswordsSuggestion,
  subagentReader = null,
  viewerUserId = null,
  scroller = null,
  followTail = false,
  liveCut = null,
  pinnedRowKeys = noPinnedRowKeys,
  pinnedMessageIds = noPinnedRowKeys,
  rowItemsRef,
}: {
  /** What the Thread is doing, which decides the line under its transcript. */
  activity?: ThreadActivity;
  workLine?: string | null;
  /** The reply whose menu opened the Activity on screen, which its More then controls. */
  activityOwner?: ReplyActivityOwner | null;
  /** Reads the bytes behind message attachments; without it they show as names only. */
  attachmentReader?: HostClient | null;
  /**
   * Reads as a conversation: each turn shows its reply as Opensteer's message
   * and keeps everything else it did behind that message, until asked.
   */
  conversation?: boolean;
  computers?: TranscriptComputers | null;
  live?: boolean;
  entries: readonly TranscriptEntry[];
  waitingRequests?: readonly WaitingRequest[];
  assignments?: Readonly<Record<string, AssignmentSummary>>;
  browserSessions?: TranscriptTabSource;
  browserUses?: readonly BrowserSessionUseSummary[];
  /**
   * Given, each reply in a conversation that did anything on the way offers
   * its Activity, opened from the control the reader pressed.
   */
  onOpenActivity?: ((turnKey: string, opener: HTMLElement) => void) | undefined;
  /** Given, each reply in a conversation offers to be quoted into the composer. */
  onReply?: ((message: MessageEntry) => void) | undefined;
  /**
   * Draws a task's card under the reply that handed it out. Only a surface
   * holding the Host client can offer to view or stop one, so without it tasks
   * are not drawn.
   */
  renderTask?: TaskRenderer | undefined;
  /** Told the control the Activity on screen hangs from while a reply owns it. */
  onActivityAnchor?: Dispatch<SetStateAction<HTMLElement | null>> | undefined;
  /** A request waiting on the reader is on screen, so "Waiting for you" is not said again. */
  requestShown?: boolean;
  revealMessage?: { readonly id: string } | null;
  /** Why the Thread's queued work has not started, from `threadStartHold`. */
  startHold?: string | null;
  /** The Thread this transcript is, whose mark its own replies wear. */
  threadId?: string | null;
  inputQueuePaused?: boolean;
  /**
   * What waits behind the current turn, drawn at the conversation's foot
   * after its live status, inside the transcript so it reads like messages.
   */
  queued?: ReactNode;
  /** Local sends drawn by the queue, with status grouped with the transcript. */
  afterQueue?: readonly MessageEntry[];
  /** Draws an offer of Opensteer Passwords; a screen that has none shows no offer. */
  renderPasswordsSuggestion?: (offer: PasswordsSetupOffer) => ReactNode;
  /**
   * What helper cards read beyond the transcript: Requests, models, tasks and
   * whether the Host is in reach. Without it cards are drawn from the
   * transcript alone.
   */
  subagentReader?: SubagentReader | null;
  viewerUserId?: string | null;
  /**
   * The element the transcript scrolls in. Given, only the rows in and near
   * the viewport are drawn; the rest stand as spacers at their measured or
   * estimated heights.
   */
  scroller?: (() => HTMLElement | null) | null;
  /** True while the caller is actively following the live tail. */
  followTail?: boolean;
  /**
   * Names the subscription and snapshot (cut) the rows were drawn from while they are the live,
   * synchronized conversation's newest rows; null while they are a window of history, a page of it
   * is being read, or the transcript is catching up. Only a row live work appends within one such
   * cut rises in.
   */
  liveCut?: string | null;
  /** Row keys that the caller needs mounted even while off-screen (e.g. restore anchors). */
  pinnedRowKeys?: readonly string[];
  /** Message IDs whose containing row must stay mounted (survives turn-row renames on prepend). */
  pinnedMessageIds?: readonly string[];
  /**
   * Given, holds the rows as drawn, in order, each by its key and the item it starts at. A
   * reading position is measured on these: the rows a conversation draws can differ from the
   * transcript's groups.
   */
  rowItemsRef?: { current: ReadonlyMap<string, string | undefined> };
}) {
  const groups = useMemo(
    () => groupTranscriptEntries(entries, { inputQueuePaused, startHold, assignments }),
    [entries, inputQueuePaused, startHold, assignments],
  );
  const shownDelivery = useRef<ReadonlySet<string>>(new Set());
  const deliveryStatus = useMemo(() => {
    const own = [...entries, ...afterQueue].filter(
      (entry): entry is MessageEntry => entry.kind === "message" && !!entry.localDelivery,
    );
    const shown = messageDeliveryStatusShown(own.map((entry) => entry.localDelivery!.phase));
    const next = new Set(
      own.flatMap((entry, index) => (shown[index] ? [entry.clientSendKey ?? entry.id] : [])),
    );
    // The same members keep the same set, so own messages do not redraw on every update.
    const held = shownDelivery.current;
    if (next.size === held.size && [...next].every((key) => held.has(key))) return held;
    shownDelivery.current = next;
    return next;
  }, [afterQueue, entries]);
  const [deliveryNotes, setDeliveryNotes] = useState<ReadonlyMap<string, string>>(new Map());
  const noteDelivery = useCallback((key: string, words: string | null) => {
    setDeliveryNotes((current) => {
      if ((current.get(key) ?? null) === words) return current;
      const next = new Map(current);
      if (words === null) next.delete(key);
      else next.set(key, words);
      return next;
    });
  }, []);
  const deliveryFeedback = useMemo(
    () => ({ shown: deliveryStatus, notes: deliveryNotes, note: noteDelivery }),
    [deliveryStatus, deliveryNotes, noteDelivery],
  );
  const activities = useMemo(() => {
    if (!conversation) return noActivities;
    const byTurn = new Map<string, ReplyActivity>();
    for (const activity of conversationActivities(groups)) {
      for (const key of activity.keys) byTurn.set(key, activity);
    }
    return byTurn;
  }, [conversation, groups]);
  const stopTurn = groups.find(
    (group) => group.kind === "turn" && turnState(group.turn) !== "settled",
  );
  const keptStop = useKeptComputerStop(
    stopTurn?.kind === "turn" ? stopTurn.turn : null,
    null,
    computers,
    live,
  );
  const rows = useMemo(
    () =>
      conversation
        ? // Every turn at work on a computer is kept: its row decides in place
          // whether this reader is shown that Mac (ConversationTurn), and a
          // row that draws nothing takes no room on this screen. A reply
          // waiting on the person is kept while its live picture is.
          conversationRows(groups, {
            atComputer: (turn) =>
              turnComputer(turn) !== null || (keptStop !== null && turn.runId === keptStop.runId),
            live,
            waitingRequests,
          })
        : groups.map((group) => ({ group, key: group.key })),
    [conversation, groups, live, waitingRequests, keptStop],
  );
  const places = useMemo(
    () =>
      conversation
        ? conversationPlaces(
            rows.map(({ group }) => group),
            viewerUserId,
            Date.now(),
          )
        : null,
    [conversation, rows, viewerUserId],
  );
  const indicator =
    live && (workLine !== null || !(requestShown && activity === "waiting_for_you"))
      ? threadActivityIndicator(activity, { conversation, groups, startHold, workLine })
      : null;
  const speakers = useMemo(() => ({ threadId }), [threadId]);
  const agents = useAgentSource(subagentReader, entries, threadId, live);
  const passwordsOffer = useMemo(
    () => (renderPasswordsSuggestion ? passwordsSetupOffer(groups) : null),
    [groups, renderPasswordsSuggestion],
  );
  // A screen passes these inline; held stable, an update redraws only the rows it changed.
  const latest = useRef({ activityOwner, onOpenActivity, onReply, renderTask });
  latest.current = { activityOwner, onOpenActivity, onReply, renderTask };
  const hasReply = onReply !== undefined;
  const hasOpen = onOpenActivity !== undefined;
  const hasTask = renderTask !== undefined;
  const replyWith = useMemo(
    () => (hasReply ? (message: MessageEntry) => latest.current.onReply?.(message) : undefined),
    [hasReply],
  );
  const openWith = useMemo(
    () =>
      hasOpen
        ? (turnKey: string, opener: HTMLElement) => latest.current.onOpenActivity?.(turnKey, opener)
        : undefined,
    [hasOpen],
  );
  const taskView = useMemo<TaskRenderer | undefined>(
    () => (hasTask ? (entries) => latest.current.renderTask?.(entries) : undefined),
    [hasTask],
  );
  const ownerPanel = activityOwner?.panelId;
  const ownerTurn = activityOwner?.turnKey;
  const owner = useMemo<ReplyActivityOwner | null>(
    () =>
      ownerPanel !== undefined && ownerTurn !== undefined
        ? {
            panelId: ownerPanel,
            turnKey: ownerTurn,
            onClose: () => latest.current.activityOwner?.onClose(),
          }
        : null,
    [ownerPanel, ownerTurn],
  );
  const imageScope = useMemo(
    () => (attachmentReader && threadId ? { client: attachmentReader, threadId } : null),
    [attachmentReader, threadId],
  );
  const rowKeys = useMemo(() => rows.map(({ key }) => key), [rows]);
  const drawnRowItems = useMemo(
    () => new Map(rows.map(({ group, key }) => [key, transcriptRowItemId(group)] as const)),
    [rows],
  );
  useLayoutEffect(() => {
    if (rowItemsRef) rowItemsRef.current = drawnRowItems;
  }, [drawnRowItems, rowItemsRef]);
  // A row never measured stands at the height its words would take. A reply is drawn whole, so a
  // long report is estimated as long as it is: a short guess would draw rows that it then pushes
  // far out of view.
  const estimateRowHeight = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return 120;
      const { group } = row;
      const lines = (words: string) => Math.ceil(words.length / 80);
      if (group.kind === "message") {
        const { body, messageKind } = group.entry;
        // A person's words fold at twenty lines at most.
        return (
          44 + Math.max(1, messageKind === "input" ? Math.min(20, lines(body)) : lines(body)) * 22
        );
      }
      if (group.kind === "turn") return 60 + Math.max(2, lines(group.turn.reply?.body ?? "")) * 22;
      return 84;
    },
    [rows],
  );
  const [focusedRowKey, setFocusedRowKey] = useState<string | null>(null);
  useEffect(() => {
    const node = scroller?.() ?? null;
    if (!node) return;
    const onFocusIn = (event: FocusEvent) => {
      const row = (event.target as HTMLElement | null)?.closest<HTMLElement>(
        "[data-transcript-row]",
      );
      const key = row?.dataset.transcriptRow ?? null;
      setFocusedRowKey((current) => (current === key ? current : key));
    };
    const onFocusOut = (event: FocusEvent) => {
      const next = (event.relatedTarget as HTMLElement | null)?.closest<HTMLElement>(
        "[data-transcript-row]",
      );
      const key = next && node.contains(next) ? (next.dataset.transcriptRow ?? null) : null;
      setFocusedRowKey((current) => (current === key ? current : key));
    };
    node.addEventListener("focusin", onFocusIn);
    node.addEventListener("focusout", onFocusOut);
    return () => {
      node.removeEventListener("focusin", onFocusIn);
      node.removeEventListener("focusout", onFocusOut);
    };
  }, [scroller]);
  const disclosures = useMemo(() => new Map<string, boolean>(), [threadId]);
  const allPinnedKeys = useMemo(() => {
    const pinned = new Set<string>(pinnedRowKeys);
    if (ownerTurn !== undefined) pinned.add(ownerTurn);
    const wantedMessages = new Set<string>(pinnedMessageIds);
    if (revealMessage !== null) wantedMessages.add(revealMessage.id);
    if (wantedMessages.size > 0) {
      for (const { group, key } of rows) {
        if (group.kind === "message" && wantedMessages.has(group.entry.id)) {
          pinned.add(key);
        } else if (
          group.kind === "turn" &&
          ((group.turn.reply && wantedMessages.has(group.turn.reply.id)) ||
            group.turn.work.some((entry) => wantedMessages.has(entry.id)))
        ) {
          pinned.add(key);
        }
      }
    }
    if (focusedRowKey !== null) pinned.add(focusedRowKey);
    return [...pinned];
  }, [focusedRowKey, ownerTurn, pinnedMessageIds, pinnedRowKeys, revealMessage, rows]);
  const virtual = useVirtualTranscript({
    scroller,
    keys: rowKeys,
    estimate: estimateRowHeight,
    pinnedKeys: allPinnedKeys,
    tail: transcriptTail,
    followTail,
    initialAtTail:
      pinnedRowKeys.length === 0 && pinnedMessageIds.length === 0 && revealMessage === null,
  });
  // Only a row that live work appends while the transcript is shown rises in: the rows committed
  // last, each in place, with one or two more after them, all within one live cut. Rows there when
  // it was shown (a task opened or returned to), a page of history, a jump, a repair or a new cut
  // hold still, as do rows scrolled back into view: animating a whole turn makes the browser
  // composite it, which for a long report costs hundreds of milliseconds.
  const slots = useRef(new Map<string, HTMLElement>());
  const committed = useRef<{
    readonly cut: string | null;
    readonly keys: readonly string[];
  } | null>(null);
  useLayoutEffect(() => {
    const before = committed.current;
    committed.current = { cut: liveCut, keys: rowKeys };
    if (liveCut === null || before?.cut !== liveCut) return;
    for (const key of appendedKeys(before.keys, rowKeys)) {
      const slot = slots.current.get(key);
      if (slot) riseIn(slot);
    }
  }, [liveCut, rowKeys]);
  const observeSlot = (key: string, element: HTMLElement | null) => {
    virtual.observeRow(key, element);
    if (element) slots.current.set(key, element);
    else slots.current.delete(key);
  };
  const renderRowAt = (index: number) => {
    const { group, key } = rows[index]!;
    return (
      <TranscriptRow
        continued={places?.[index]?.continued === true}
        group={group}
        joined={places?.[index]?.joined === true}
        key={key}
        renderTask={taskView}
        reveal={revealMessage}
        rowKey={key}
        time={places?.[index]?.time ?? null}
        viewerUserId={viewerUserId}
      />
    );
  };
  const drawnRows = virtual.enabled
    ? virtual.items.map((item, position) => {
        if ("spacer" in item) {
          return (
            <div
              aria-hidden="true"
              className="transcript__spacer"
              key={`spacer:${position}`}
              style={{ height: Math.max(0, item.spacer) }}
            />
          );
        }
        const row = rows[item.index]!;
        return (
          <div
            className="transcript__virtual-slot"
            key={row.key}
            ref={(element) => observeSlot(row.key, element)}
          >
            {renderRowAt(item.index)}
          </div>
        );
      })
    : rows.map((_, index) => renderRowAt(index));

  return (
    <TranscriptDisclosures value={disclosures}>
      <DeliveryFeedback value={deliveryFeedback}>
        <TranscriptLive value={live}>
          <AgentsLive value={live}>
            <AgentReader value={agents}>
              <AgentFolds>
                <RequestShown value={requestShown}>
                  <ConversationMode value={conversation}>
                    <ReplyWith value={replyWith}>
                      <OpenActivity value={openWith}>
                        <ActivityOfTurn value={activities}>
                          <ActivityOpenedFrom value={owner}>
                            <ActivityAnchor value={onActivityAnchor}>
                              <TaskViews value={taskView}>
                                <TranscriptHostClientContext value={attachmentReader}>
                                  <ReaderComputers value={computers}>
                                    <TranscriptBrowserUses value={browserUses}>
                                      <TranscriptBrowsers value={browserSessions}>
                                        <Speakers value={speakers}>
                                          <TranscriptImageContext value={imageScope}>
                                            {drawnRows}
                                            {indicator === null ? null : indicator.kind ===
                                              "typing" ? (
                                              // No turn has begun, so there is no Activity to open yet.
                                              <div className="turn turn--conversation">
                                                <Typing />
                                              </div>
                                            ) : (
                                              <WorkingIndicator label={indicator.label} />
                                            )}
                                            {passwordsOffer === null
                                              ? null
                                              : renderPasswordsSuggestion?.(passwordsOffer)}
                                            {queued}
                                          </TranscriptImageContext>
                                        </Speakers>
                                      </TranscriptBrowsers>
                                    </TranscriptBrowserUses>
                                  </ReaderComputers>
                                </TranscriptHostClientContext>
                              </TaskViews>
                            </ActivityAnchor>
                          </ActivityOpenedFrom>
                        </ActivityOfTurn>
                      </OpenActivity>
                    </ReplyWith>
                  </ConversationMode>
                </RequestShown>
              </AgentFolds>
            </AgentReader>
          </AgentsLive>
        </TranscriptLive>
      </DeliveryFeedback>
    </TranscriptDisclosures>
  );
});

/* ---- A turn ---- */

interface TranscriptRowProps {
  readonly continued: boolean;
  readonly group: TranscriptGroup;
  readonly joined: boolean;
  readonly renderTask: TaskRenderer | undefined;
  readonly reveal: { readonly id: string } | null;
  readonly rowKey: string;
  readonly time: string | null;
  readonly viewerUserId: string | null;
}

/**
 * One transcript row. A row whose group holds the same entries as before skips rendering: a
 * streamed token redraws its own row alone.
 */
const TranscriptRow = memo(
  function TranscriptRow({
    continued,
    group,
    joined,
    renderTask,
    reveal,
    rowKey,
    time,
    viewerUserId,
  }: TranscriptRowProps) {
    return (
      <>
        {time ? <p className="transcript__time">{time}</p> : null}
        <div
          className="transcript__row"
          data-continued={continued || undefined}
          data-joined={joined || undefined}
          data-transcript-row={rowKey}
        >
          {group.kind === "app" ? (
            <AppCard entry={group.entry} />
          ) : group.kind === "turn" ? (
            <TurnView turn={group.turn} turnKey={group.key} reveal={reveal} />
          ) : group.kind === "delegation" ? (
            <DelegationNotice delegation={group.entry} />
          ) : group.kind === "question" ? (
            <TranscriptAnsweredQuestion entry={group.entry} />
          ) : group.kind === "assignment" ? (
            renderTask?.([group.entry])
          ) : (
            <TranscriptMessage
              joinedRun={group.joinedRun === true}
              reveal={reveal?.id === group.entry.id ? reveal : null}
              message={group.entry}
              viewerUserId={viewerUserId}
            />
          )}
        </div>
      </>
    );
  },
  // `renderTask` is a screen's inline renderer; an assignment row redraws when its entry does.
  (previous: TranscriptRowProps, next: TranscriptRowProps) =>
    previous.continued === next.continued &&
    previous.joined === next.joined &&
    previous.time === next.time &&
    previous.reveal === next.reveal &&
    previous.rowKey === next.rowKey &&
    previous.viewerUserId === next.viewerUserId &&
    sameGroup(previous.group, next.group),
);

/** Two groupings of the same row that hold the very same entries. */
function sameGroup(left: TranscriptGroup, right: TranscriptGroup): boolean {
  if (left === right) return true;
  if (left.kind !== right.kind || left.key !== right.key) return false;
  if (left.kind !== "turn" || right.kind !== "turn")
    return (
      "entry" in left &&
      "entry" in right &&
      left.entry === right.entry &&
      (left.kind !== "message" || right.kind !== "message" || left.joinedRun === right.joinedRun)
    );
  const [a, b] = [left.turn, right.turn];
  const same = <T,>(x: readonly T[] | undefined, y: readonly T[] | undefined) =>
    x === y || (!!x && !!y && x.length === y.length && x.every((item, i) => item === y[i]));
  return (
    a.run === b.run &&
    a.reply === b.reply &&
    a.runId === b.runId &&
    a.continued === b.continued &&
    a.inputQueuePaused === b.inputQueuePaused &&
    a.startHold === b.startHold &&
    a.personWaiting === b.personWaiting &&
    a.startedBy === b.startedBy &&
    a.source === b.source &&
    same(a.work, b.work) &&
    same(a.assignments, b.assignments) &&
    same(a.nodes, b.nodes) &&
    same(a.deferredWork, b.deferredWork)
  );
}
function TurnView({
  turn,
  turnKey,
  reveal,
}: {
  turn: Turn;
  turnKey: string;
  reveal: { readonly id: string } | null;
}) {
  const live = useContext(TranscriptLive);
  const conversation = useContext(ConversationMode);
  const renderTask = useContext(TaskViews);
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = turnOpen(turn, chosen);
  const handledReveal = useRef<typeof reveal>(null);
  const targetInWork =
    reveal !== null &&
    turn.work.some((entry) => entry.kind === "message" && entry.id === reveal.id);
  const hiddenTarget = targetInWork && !turnWords(turn).some((entry) => entry.id === reveal.id);
  useLayoutEffect(() => {
    if (conversation || !targetInWork || handledReveal.current === reveal) return;
    handledReveal.current = reveal;
    if (hiddenTarget) setChosen(true);
  }, [conversation, reveal, hiddenTarget, targetInWork]);
  if (
    turn.run?.compaction &&
    (turn.run.compaction.reason === "idle" || turn.run.compaction.reason === "before-send")
  )
    return <CompactionDivider run={turn.run} />;
  if (conversation) return <ConversationTurn turn={turn} turnKey={turnKey} />;
  const spoken = turn.reply ?? turn.work.find((entry) => entry.kind === "message");
  const outcome = turn.run !== null && showsRunOutcome(turn.run);
  // The chips are the record of a turn that is done; while it works, its place is marked in the trace.
  const placesShown = !turn.continued && turnState(turn) === "settled";
  const placesUnderOutcome = placesShown && outcome && turn.reply === null;
  return (
    <div className="turn" data-run-id={turn.runId ?? undefined}>
      {turn.run?.compaction ? <CompactionDivider run={turn.run} /> : null}
      {turn.run?.retry?.status === "retrying" ? <ProviderRetryNotice run={turn.run} /> : null}
      <AgentByline author={spoken?.kind === "message" ? spoken.author : null} />
      <TurnContent
        fold={turnFolds(turn) ? { open, onToggle: () => setChosen(!open) } : undefined}
        turn={turn}
        reveal={reveal?.id ?? null}
        live={live}
      />
      {placesShown && !placesUnderOutcome ? <ReplySurfaces turn={turn} turnKey={turnKey} /> : null}
      {renderTask?.(turn.assignments)}
      {turn.run && outcome ? <RunOutcome run={turn.run} /> : null}
      {placesUnderOutcome ? <ReplySurfaces turn={turn} turnKey={turnKey} /> : null}
    </div>
  );
}

/**
 * Who speaks, when it is not the task itself: another task's work keeps
 * that task's mark and name, and the orb is Opensteer's for its own
 * conversation and its platform notes. A task's own turns have no byline,
 * because the header above them already names the task.
 */
function AgentByline({ author }: { author: MessageEntry["author"] | null }) {
  const reader = useContext(TranscriptHostClientContext);
  const { threadId: transcriptThreadId } = useContext(Speakers);
  const agent = author?.kind === "agent" ? author : null;
  const threadId = agent?.threadId ?? transcriptThreadId;
  if (author?.kind === "platform" || threadId === null) {
    return (
      <span className="msg--assistant__author">
        <AgentOrb size={16} />
        Opensteer
      </span>
    );
  }
  if (agent === null || agent.threadId === transcriptThreadId) return null;
  return (
    <span className="msg--assistant__author">
      {reader ? (
        <BylineTaskMark reader={reader} threadId={agent.threadId} />
      ) : (
        <TaskMark size={16} mark={taskMark({ icon: null })} />
      )}
      {agent.displayName}
    </span>
  );
}

function BylineTaskMark({
  reader,
  threadId,
}: {
  readonly reader: HostClient;
  readonly threadId: string;
}) {
  const mark = threadMark(threadId, useTaskSnapshot(reader));
  return <TaskMark size={16} mark={mark} />;
}

function WorkStatus({
  onToggle,
  open,
  summary,
  turn,
}: {
  /** Given, the line is the disclosure for the turn's folded trace. */
  onToggle?: () => void;
  open?: boolean;
  summary: WorkSummary;
  turn: Turn;
}) {
  const connected = useContext(TranscriptLive);
  const requestShown = useContext(RequestShown);
  const now = useComputerUseNow(turn);
  const kept = useKeptComputerStop(turn, now);
  const live = connected && summary.state !== "settled";
  // On the reader's Mac the line says where the agent is, and still opens its steps.
  const toggle = onToggle ? { onToggle, open: open === true } : null;
  if (now) return <ComputerUseLine key={now.session.sessionId} now={now} toggle={toggle} />;
  if (kept) return <KeptComputerStopLine key={kept.sessionId} stop={kept} toggle={toggle} />;
  if (summary.state === "waiting" && requestShown && !onToggle) return null;
  const head = (
    <span className="work__label">
      {summary.state === "live" && restartPending(turn.run) ? restartingLabel : summary.label}
    </span>
  );
  return (
    <div aria-label="Agent status" className={live ? "work work--live" : "work"}>
      {onToggle ? (
        <button
          aria-expanded={open}
          className={
            open ? "work__head work__toggle work__toggle--open" : "work__head work__toggle"
          }
          onClick={onToggle}
          type="button"
        >
          {head}
          <span aria-hidden className="work__chevron">
            <Icon name="chevron-right" />
          </span>
        </button>
      ) : (
        <div className="work__head">{head}</div>
      )}
    </div>
  );
}

/**
 * The reader's Mac a live turn is working on, or null. A transcript that
 * cannot confirm what is live — its Host out of reach, its environment gone —
 * says so in its own status instead.
 */
function useComputerUseNow(turn: Turn): ComputerUseNow | null {
  const connected = useContext(TranscriptLive);
  const computers = useContext(ReaderComputers);
  return useMemo(
    () => (connected && computers ? computerUseNow(turn, computers.machines) : null),
    [computers, connected, turn],
  );
}

/** A task turn's folded steps, which its status line opens and closes. */
interface StepsToggle {
  readonly onToggle: () => void;
  readonly open: boolean;
}

/** Where a turn on the reader's Mac is, and — for a task's turn — the way into its steps. */
function ComputerUseWhere({
  children,
  toggle,
}: {
  children: ReactNode;
  toggle: StepsToggle | null;
}) {
  return toggle ? (
    <button
      aria-expanded={toggle.open}
      className="computer-now__where"
      onClick={toggle.onToggle}
      type="button"
    >
      {children}
      <span aria-hidden className="work__chevron">
        <Icon name="chevron-right" />
      </span>
    </button>
  ) : (
    <span className="computer-now__where">{children}</span>
  );
}

/**
 * The turn's status while it works on the reader's Mac: what it is doing,
 * then where, and the Stop. The app's chip under the reply is the one way to
 * the app itself. Screen readers hear the Mac once, when the line arrives, not
 * every step it takes there.
 */
function ComputerUseLine({
  now,
  toggle = null,
}: {
  now: ComputerUseNow;
  toggle?: StepsToggle | null;
}) {
  const computers = useContext(ReaderComputers);
  const hostClient = computers?.hostClient ?? null;
  // The outcome belongs to the session, not to this line: the line leaves
  // with the session, which the Host forgets before the Mac has answered.
  const stop = useComputerUseStop(hostClient, now.session.sessionId);
  const stopping = stop?.phase === "stopping" || stop?.phase === "stopped";
  const failure = stop?.phase === "failed" ? stop : null;
  const sendStop = () => {
    if (!hostClient) return;
    computerUseStops(hostClient).stop({
      machineName: now.machine.name,
      runId: now.session.runId,
      sessionId: now.session.sessionId,
    });
  };
  return (
    <div className="computer-now">
      <ComputerUseWhere toggle={toggle}>
        <span aria-hidden className="computer-now__glyph">
          <Icon name={now.kind === "phone" ? "phone" : "laptop"} />
        </span>
        <span className="computer-now__text">
          <span className="computer-now__action">{now.action}</span>
          {failure ? (
            <span className="computer-now__failure" role="alert">
              {failure.message ?? computerUseStopSentence(failure)}
            </span>
          ) : (
            <span className="computer-now__place">{now.place}</span>
          )}
        </span>
      </ComputerUseWhere>
      <span className="visually-hidden" role="status">
        {computerUseNowSummary(now)}
      </span>
      <button
        aria-label={
          stopping
            ? undefined
            : now.kind === "phone"
              ? `Stop using phone, ${now.machine.name}`
              : computerUseStopLabel(now.machine.name)
        }
        className="computer-now__stop"
        disabled={stopping}
        onClick={sendStop}
        type="button"
      >
        {stopping
          ? computerUseStop.busyLabel
          : now.kind === "phone"
            ? "Stop using phone"
            : computerUseStop.label}
      </button>
    </div>
  );
}

/** How long a confirmed Stop stays on the line after its session has gone. */
const keptStoppedMs = 3_000;

/**
 * A Stop whose session has left the Mac's list before, or as, it was
 * answered. While the turn is still at work the line says so — `Stopping…`,
 * then `Stopped using Mac mini` for a moment — instead of reading as
 * ordinary work.
 */
function useKeptComputerStop(
  turn: Turn | null,
  now: ComputerUseNow | null,
  source?: TranscriptComputers | null,
  live?: boolean,
): ComputerUseStop | null {
  const connected = useContext(TranscriptLive);
  const computers = useContext(ReaderComputers);
  const stop = useComputerUseStopForRun(
    (source === undefined ? computers : source)?.hostClient ?? null,
    turn?.runId ?? null,
  );
  const settledAt = stop?.phase === "stopped" ? stop.settledAt : null;
  const [expired, setExpired] = useState<number | null>(null);
  useEffect(() => {
    if (settledAt === null) return;
    const timer = window.setTimeout(
      () => setExpired(settledAt),
      Math.max(0, keptStoppedMs - (performance.now() - settledAt)),
    );
    return () => window.clearTimeout(timer);
  }, [settledAt]);
  if (
    now !== null ||
    stop === null ||
    !(live ?? connected) ||
    turn === null ||
    turnState(turn) === "settled"
  )
    return null;
  if (stop.phase === "failed") return null;
  if (
    settledAt !== null &&
    (expired === settledAt || performance.now() - settledAt >= keptStoppedMs)
  ) {
    return null;
  }
  return stop;
}

/** The line a Stop leaves behind while its answer is on the way or just in. */
function KeptComputerStopLine({
  stop,
  toggle = null,
}: {
  stop: ComputerUseStop;
  toggle?: StepsToggle | null;
}) {
  return (
    <div className="computer-now">
      <ComputerUseWhere toggle={toggle}>
        <span aria-hidden className="computer-now__glyph">
          <Icon name="laptop" />
        </span>
        <span aria-atomic="true" className="computer-now__text" role="status">
          <span className="computer-now__action">{computerUseStopSentence(stop)}</span>
          {stop.phase === "stopping" ? (
            <span className="computer-now__place">On {stop.machineName}</span>
          ) : null}
        </span>
      </ComputerUseWhere>
    </div>
  );
}

/* ---- A turn in a conversation ---- */

/**
 * One turn of a conversation. Opensteer's reply is its message, and until
 * there is one something holds its place: Opensteer typing, or its work on the
 * reader's Mac with the Stop for it. What the turn did on the way is its
 * Activity, opened from the typing or the reply's menu, so the conversation
 * reads as what was said.
 */
function ConversationTurn({ turn, turnKey }: { turn: Turn; turnKey: string }) {
  const renderTask = useContext(TaskViews);
  const view = useMemo(() => conversationTurn(turn), [turn]);
  const now = useComputerUseNow(turn);
  const kept = useKeptComputerStop(turn, now);
  // Through an outage these stay, held still: the work is said, no longer seen happening.
  const composing = view.composing && now === null && kept === null;
  const startHold = view.startHold;
  const outcome =
    turn.run !== null &&
    (view.unprompted ? turn.run.status === "failed" : showsRunOutcome(turn.run));
  const settled = turnState(turn) === "settled";
  // A Run that ended without a reply, stopped or failed, keeps its places under how it ended.
  const placesUnderOutcome = settled && outcome && view.reply === null;
  const tasks = renderTask === undefined ? [] : turn.assignments;
  const agents = useTurnAgents(turn, false);
  const helpers = agents?.rows.filter(
    (row) => row.kind === "workflow" || (row.kind === "agents" && row.group.noun === "subagent"),
  );
  const openActivity = useContext(OpenActivity);
  // A reply arrives only if its typing was on screen: one already there when
  // the Thread opened, or that scrolling brought back, just stands there.
  const typed = useRef(false);
  if (composing) typed.current = true;
  // The conversation leaves out a turn with nothing of its own to show
  // (`conversationRows`). One can still come to nothing here for what
  // only this screen knows: a Mac session it is not shown, or tasks it has no
  // card for.
  if (
    !turn.run?.compaction &&
    turn.run?.retry?.status !== "retrying" &&
    !now &&
    !kept &&
    !composing &&
    !startHold &&
    !view.reply &&
    !outcome &&
    tasks.length === 0 &&
    !helpers?.length
  )
    return null;
  return (
    <div className="turn turn--conversation">
      {turn.run?.compaction ? <CompactionDivider run={turn.run} /> : null}
      {turn.run?.retry?.status === "retrying" ? <ProviderRetryNotice run={turn.run} /> : null}
      {now ? (
        <ComputerUseLine key={now.session.sessionId} now={now} />
      ) : kept ? (
        <KeptComputerStopLine key={kept.sessionId} stop={kept} />
      ) : null}
      {composing && restartPending(turn.run) ? <RunRestart>{restartingLabel}</RunRestart> : null}
      {turn.source ? <TurnSource source={turn.source} /> : null}
      {helpers?.length ? (
        <div className="turn__content">
          {helpers.map((row) =>
            row.kind === "workflow" ? (
              <WorkflowRow card={row.card} key={row.card.key} />
            ) : row.kind === "agents" ? (
              <AgentGroupRow group={row.group} key={row.group.key} />
            ) : null,
          )}
        </div>
      ) : null}
      {view.reply ? (
        <ReplyBubble arrived={typed.current} message={view.reply} turnKey={turnKey} />
      ) : composing ? (
        <Typing turnKey={turnKey} />
      ) : startHold !== null ? (
        <WorkingIndicator label={startHold} />
      ) : null}
      {view.reply && settled && !placesUnderOutcome ? (
        <ReplySurfaces turn={turn} turnKey={turnKey} />
      ) : null}
      {tasks.length > 0 ? renderTask?.(tasks) : null}
      {turn.run && outcome ? (
        turn.run.status === "completed" && turn.run.replyMessageId === null ? (
          <button
            type="button"
            className="run-note run-note--worked"
            onClick={(event) => openActivity?.(turnKey, event.currentTarget)}
          >
            {silentRunLabel(turn.run)}
            <Icon name="chevron-right" />
          </button>
        ) : (
          <RunOutcome conversation run={turn.run} />
        )
      ) : null}
      {placesUnderOutcome ? <ReplySurfaces turn={turn} turnKey={turnKey} /> : null}
    </div>
  );
}

/**
 * The pages and Mac apps a finished reply's Run worked in, under the reply:
 * the way back to exactly the browser or app it used. Every stretch of the Run
 * counts, so a reply that a message interrupted still lists what came before.
 */
function ReplySurfaces({ turn, turnKey }: { turn: Turn; turnKey: string }) {
  const uses = useContext(TranscriptBrowserUses);
  const whole = useContext(ActivityOfTurn).get(turnKey)?.turn ?? turn;
  const surfaces = useTabRead(
    useContext(TranscriptBrowsers),
    useCallback(
      (sessions: TranscriptTabSource) => replyPlaces(whole, uses, sessions).map(replyPlaceChip),
      [uses, whole],
    ),
    sameChips,
  );
  return <SurfaceChips label="Pages and apps this reply used" surfaces={surfaces} />;
}

/** A place a reply's Run used, as its chip. */
function replyPlaceChip(place: ReplyPlace): ChipSurface {
  return place.kind === "page"
    ? pageChip(place.page)
    : place.kind === "phone"
      ? phoneChip(place.phone)
      : appChip(place.app);
}

/**
 * The id of the Activity on screen while this turn's reply owns it, else
 * null. The typing opened it, or the reply's menu did, from this
 * turn or from an earlier stretch of the same reply: a message that joins a
 * reply renames the stretch it goes on in, and the panel stays that reply's.
 */
function useOwnedActivity(turnKey: string | null): string | null {
  const owner = useContext(ActivityOpenedFrom);
  const activities = useContext(ActivityOfTurn);
  if (owner === null || turnKey === null) return null;
  const activity = activities.get(turnKey);
  return owner.turnKey === turnKey ||
    (activity !== undefined && activity === activities.get(owner.turnKey))
    ? owner.panelId
    : null;
}

/** Hangs the owned Activity from `control` while `panelId` says this turn owns it. */
function useActivityAnchor(panelId: string | null, control: RefObject<HTMLElement | null>) {
  const setAnchor = useContext(ActivityAnchor);
  useLayoutEffect(() => {
    const element = control.current;
    if (panelId === null || setAnchor === undefined || element === null) return;
    setAnchor(element);
    return () => setAnchor((current) => (current === element ? null : current));
  }, [control, panelId, setAnchor]);
}

/**
 * Opensteer's reply, as the stack of bubbles it reads as: its words, and each
 * block of code or draft on its own. Every bubble copies what it holds; More
 * stands beside the last.
 */
function ReplyBubble({
  arrived = false,
  message: preview,
  turnKey = null,
}: {
  /** It replaced its typing on this screen, so it arrives rather than just stands there. */
  arrived?: boolean;
  message: MessageEntry;
  /** The turn it answers, whose Activity it offers; none for a reply no turn wrote. */
  turnKey?: string | null;
}) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const message = useTranscriptMessage(client, threadId, preview, true);
  const replyWith = useContext(ReplyWith);
  const openActivity = useContext(OpenActivity);
  const activity = useContext(ActivityOfTurn).get(turnKey ?? "");
  const activityPanelId = useOwnedActivity(turnKey);
  const [menuOpen, setMenuOpen] = useState(false);
  const parts = useMemo(() => replyParts(message.body), [message.body]);
  // More stays in view while what it opened is open.
  const holding = menuOpen || activityPanelId !== null;
  const className = ["reply", arrived ? "reply--arrived" : "", holding ? "reply--menu" : ""]
    .filter(Boolean)
    .join(" ");
  const more = (
    <ReplyMenu
      activityPanelId={activityPanelId}
      message={message}
      onActivity={
        openActivity && turnKey !== null && activity && activity.steps.length > 0
          ? (opener) => openActivity(turnKey, opener)
          : undefined
      }
      onOpenChange={setMenuOpen}
      onReply={replyWith}
      open={menuOpen}
      whole={parts.length > 1}
    />
  );
  return (
    <div className={className} data-message-id={message.id} data-slot="message-assistant">
      {parts.map((part, index) => (
        <ReplyBubblePart
          key={index}
          more={index === parts.length - 1 ? more : null}
          only={parts.length === 1}
          part={part}
          streaming={message.streaming === true && index === parts.length - 1}
        />
      ))}
      {parts.length === 0 ? <div className="reply__line">{more}</div> : null}
      <MessagePages pages={message.pages ?? []} />
      <MessagePlaces places={message.places ?? []} />
      <MessageAttachments attachments={message.attachments ?? []} />
    </div>
  );
}

function ReplyBubblePart({
  more,
  only,
  part,
  streaming,
}: {
  more: ReactNode;
  only: boolean;
  part: ReplyPart;
  /** The reply is still arriving and this is its last part. */
  streaming: boolean;
}) {
  const label =
    part.kind === "code" ? "Copy code" : part.kind === "draft" ? "Copy draft" : "Copy message";
  return (
    <div className="reply__line" data-kept={part.kind !== "prose" || undefined}>
      <div
        className={[
          "reply__bubble",
          part.kind === "code" ? "reply__bubble--code" : "",
          part.kind === "draft" ? "reply__bubble--draft" : "",
          part.kind === "prose" && part.wide ? "reply__bubble--wide" : "",
          more === null ? "" : "reply__bubble--tail",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        {part.kind === "draft" ? (
          part.text
        ) : (
          <Suspense
            fallback={
              <p className="md-prose md-prose--plain">
                {part.kind === "code" ? part.text : readableMarkdown(part.text)}
              </p>
            }
          >
            <Markdown
              bare={part.kind === "code"}
              streaming={streaming}
              text={part.kind === "code" ? part.source : part.text}
            />
          </Suspense>
        )}
      </div>
      <div className="reply__marks">
        <CopyMark label={only ? "Copy message" : label} text={part.text} />
        {more}
      </div>
    </div>
  );
}

interface ReplyMenuItem {
  readonly icon: IconName;
  readonly label: string;
  readonly run: () => void;
}

/**
 * More beside a reply: Reply, the whole of a reply drawn as several bubbles,
 * and Activity. The menu is the shared anchored one — arrows, Home and End move
 * through it; Escape closes it and goes back to More; Tab closes it and moves on.
 */
function ReplyMenu({
  activityPanelId,
  message,
  onActivity,
  onOpenChange,
  onReply,
  open,
  whole,
}: {
  /** The Activity this reply's menu opened, while it is open: More controls it. */
  activityPanelId: string | null;
  message: MessageEntry;
  onActivity: ((opener: HTMLElement) => void) | undefined;
  onOpenChange: (open: boolean) => void;
  onReply: ((message: MessageEntry) => void) | undefined;
  open: boolean;
  /** Its bubbles each copy their own part, so copying all of it needs saying. */
  whole: boolean;
}) {
  const toast = useToast();
  const moreRef = useRef<HTMLButtonElement | null>(null);
  useActivityAnchor(activityPanelId, moreRef);
  const menuId = useId();
  const items: ReplyMenuItem[] = [
    ...(onReply && message.body
      ? [{ icon: "reply" as const, label: "Reply", run: () => onReply(message) }]
      : []),
    ...(whole
      ? [
          {
            icon: "copy" as const,
            label: "Copy whole reply",
            run: () => {
              void copyText(message.body).then((success) =>
                success
                  ? toast.success("Reply copied")
                  : toast.error("Copy was blocked. Select the text to copy it."),
              );
            },
          },
        ]
      : []),
    ...(onActivity
      ? [
          {
            icon: "list" as const,
            label: "Run details",
            run: () => {
              if (moreRef.current) onActivity(moreRef.current);
            },
          },
        ]
      : []),
  ];
  if (items.length === 0) return null;
  const close = () => onOpenChange(false);
  return (
    <>
      <button
        aria-controls={open ? menuId : (activityPanelId ?? undefined)}
        aria-expanded={open || activityPanelId !== null}
        aria-haspopup="menu"
        aria-label="More"
        className="mark reply__more"
        onClick={() => onOpenChange(!open)}
        ref={moreRef}
        title="More"
        type="button"
      >
        <Icon name="more" />
      </button>
      {open && moreRef.current ? (
        <Popover
          anchor={moreRef.current}
          className="reply-menu"
          id={menuId}
          label="Message actions"
          onClose={close}
        >
          {items.map((item) => (
            <button
              className="picker__row"
              key={item.label}
              onClick={() => {
                close();
                item.run();
              }}
              onKeyDown={(event) => {
                if (event.key === "Tab") close();
              }}
              role="menuitem"
              type="button"
            >
              <span className="picker__glyph">
                <Icon name={item.icon} />
              </span>
              <span className="picker__label">{item.label}</span>
            </button>
          ))}
        </Popover>
      ) : null}
    </>
  );
}

/**
 * Opensteer composing, in the shape its reply will take. Once the turn it is
 * for has done anything on the way, pressing it opens that reply's Activity,
 * where the reader is already looking, and holds it as a reply's More does;
 * until then there is nothing to open.
 */
function Typing({ turnKey = null }: { turnKey?: string | null }) {
  const openActivity = useContext(OpenActivity);
  const owner = useContext(ActivityOpenedFrom);
  const activity = useContext(ActivityOfTurn).get(turnKey ?? "");
  const panelId = useOwnedActivity(turnKey);
  const controlRef = useRef<HTMLButtonElement | null>(null);
  useActivityAnchor(panelId, controlRef);
  const live = useContext(TranscriptLive);
  const dots = (
    <span aria-hidden className="typing__dots">
      <i />
      <i />
      <i />
    </span>
  );
  return (
    <div
      aria-label="Opensteer is replying"
      className={live ? "typing" : "typing typing--still"}
      role="status"
    >
      {openActivity && turnKey !== null && activity && activity.steps.length > 0 ? (
        <button
          aria-controls={panelId ?? undefined}
          aria-expanded={panelId !== null}
          aria-haspopup="dialog"
          aria-label="Show what Opensteer is doing"
          className="typing__body typing__body--opens"
          onClick={(event) =>
            panelId !== null ? owner?.onClose() : openActivity(turnKey, event.currentTarget)
          }
          ref={controlRef}
          title="Show what Opensteer is doing"
          type="button"
        >
          {dots}
        </button>
      ) : (
        <span className="typing__body">{dots}</span>
      )}
    </div>
  );
}

/* ---- Activity ---- */

/**
 * What one reply did, opened on request: from its typing or the
 * reply's menu, or by a search or a link to one of its steps. Beside the
 * conversation it is a panel hung from the control that opened it, so what
 * the reader pressed stays in view, or under the header for a link; on a
 * narrow screen it is a sheet. Its steps are drawn as the turn draws them
 * anywhere, without timings or what they consumed.
 */
export const ConversationActivity = memo(function ConversationActivity({
  anchor,
  browserSessions = noTabs,
  browserUses = noBrowserUses,
  entries,
  hostClient = null,
  id,
  inputQueuePaused = false,
  live,
  onClose,
  returnFocusTo = null,
  reveal = null,
  selection,
  subagentReader = null,
  threadId = null,
}: {
  /** What the panel hangs from beside the conversation: the control that holds it, or the header. */
  anchor: HTMLElement;
  browserSessions?: TranscriptTabSource;
  browserUses?: readonly BrowserSessionUseSummary[];
  /** The conversation as it is drawn. */
  entries: readonly TranscriptEntry[];
  hostClient?: HostClient | null;
  /** The panel's id, for the `aria-controls` of the control that opened it. */
  id?: string;
  inputQueuePaused?: boolean;
  live: boolean;
  onClose: () => void;
  /** Where closing returns the reader, when that is not `anchor`. */
  returnFocusTo?: HTMLElement | null;
  /** A message to show among the steps, for a search or a link that named it. */
  reveal?: string | null;
  selection: ConversationActivitySelection;
  /** See `AgentTranscript`'s `subagentReader`. */
  subagentReader?: SubagentReader | null;
  threadId?: string | null;
}) {
  const narrow = useMediaQuery("(max-width: 620px)");
  const agents = useAgentSource(subagentReader, entries, threadId, live);
  const speakers = useMemo(() => ({ threadId }), [threadId]);
  const titleId = useId();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const groups = useMemo(
    () => groupTranscriptEntries(entries, { inputQueuePaused }),
    [entries, inputQueuePaused],
  );
  const activity = useMemo(() => conversationActivityTurn(groups, selection), [groups, selection]);
  useEffect(() => {
    if (reveal === null) return;
    const target = bodyRef.current?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(reveal)}"]`,
    );
    if (!target) return;
    target.scrollIntoView?.({ block: "center" });
    target.classList.add("transcript__found");
    const timer = window.setTimeout(() => target.classList.remove("transcript__found"), 2400);
    return () => window.clearTimeout(timer);
  }, [activity?.key, reveal]);
  const subtitle =
    activity === null
      ? null
      : activity.live
        ? "Now"
        : activity.reply
          ? `Reply at ${formatClockTime(activity.reply.createdAt)}`
          : null;
  const body = (
    <TranscriptLive value={live}>
      <AgentsLive value={live}>
        <AgentReader value={agents}>
          <AgentFolds>
            <QuietSteps value>
              <TranscriptHostClientContext value={hostClient}>
                <Speakers value={speakers}>
                  <TranscriptBrowserUses value={browserUses}>
                    <TranscriptBrowsers value={browserSessions}>
                      <div className="activity__body" ref={bodyRef}>
                        {activity !== null &&
                        (activity.steps.length > 0 ||
                          (activity.turn.deferredWork?.length ?? 0) > 0) ? (
                          <TurnContent
                            reveal={reveal}
                            entries={activity.steps}
                            live={live}
                            status={false}
                            turn={activity.turn}
                          />
                        ) : (
                          <p className="activity__empty">
                            {activity?.live ? "Nothing to show yet." : "Nothing to show."}
                          </p>
                        )}
                      </div>
                    </TranscriptBrowsers>
                  </TranscriptBrowserUses>
                </Speakers>
              </TranscriptHostClientContext>
            </QuietSteps>
          </AgentFolds>
        </AgentReader>
      </AgentsLive>
    </TranscriptLive>
  );
  if (narrow) {
    return (
      <Dialog
        id={id}
        labelledBy={titleId}
        onClose={onClose}
        returnFocusTo={returnFocusTo}
        title="Run details"
      >
        {subtitle ? <p className="activity__subtitle">{subtitle}</p> : null}
        {body}
      </Dialog>
    );
  }
  return (
    <Popover
      anchor={anchor}
      className="activity-popover"
      id={id}
      label="Run details"
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      role="dialog"
    >
      <header className="activity__head">
        <div className="activity__titles">
          <h2 className="activity__title" id={titleId}>
            Run details
          </h2>
          {subtitle ? <p className="activity__subtitle">{subtitle}</p> : null}
        </div>
        <button aria-label="Close run details" className="icon-btn" onClick={onClose} type="button">
          <Icon name="close" />
        </button>
      </header>
      {body}
    </Popover>
  );
});

function useDeferredWorkLoading(
  hostClient: HostClient | null,
  threadId: string | null,
  deferredWork: readonly TurnDeferredWork[] | undefined,
  enabled: boolean,
) {
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [attempt, setAttempt] = useState(0);
  const anchorIds = useMemo(
    () => (deferredWork ?? []).map((entry) => entry.itemId),
    [deferredWork],
  );
  const anchorKey = anchorIds.join("\0");
  useEffect(() => {
    if (!enabled || !hostClient || !threadId || anchorIds.length === 0) {
      setState("idle");
      return;
    }
    let cancelled = false;
    setState("loading");
    void Promise.all(anchorIds.map((anchorId) => hostClient.loadDeferredWork(threadId, anchorId)))
      .then((results) => {
        if (!cancelled) setState(results.every(Boolean) ? "idle" : "error");
      })
      .catch(() => {
        if (!cancelled) setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [anchorKey, attempt, enabled, hostClient, threadId]);
  return {
    loading: state === "loading" && anchorIds.length > 0,
    error: state === "error" && anchorIds.length > 0,
    retry: () => setAttempt((count) => count + 1),
  };
}

function TurnContent({
  reveal = null,
  entries,
  fold,
  live,
  status = true,
  turn,
}: {
  reveal?: string | null;
  /** What of the turn to draw; all of its work unless a conversation keeps its reply apart. */
  entries?: readonly WorkEntry[];
  /**
   * Given, the turn's steps fold behind its status line, which opens them in
   * place. Folded, only the last word is drawn; the earlier trace is not
   * mounted at all.
   */
  fold?: { readonly open: boolean; readonly onToggle: () => void } | undefined;
  live: boolean;
  /**
   * Whether the turn leads with its status line, which stays put while the
   * turn runs and when it ends; a conversation's steps have none.
   */
  status?: boolean;
  turn: Turn;
}) {
  const [showAll, setShowAll] = useState(false);
  const hostClient = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const active = turnState(turn) !== "settled";
  const folded = fold !== undefined && !fold.open;
  const deferred = useDeferredWorkLoading(hostClient, threadId, turn.deferredWork, !folded);
  const summary = useMemo(() => (status ? workSummary(turn) : null), [status, turn]);
  // A note keeps its row's key folded or not, so opening the steps never redraws it.
  // Folded, live helpers stand under the status line instead of after the words.
  const rows = useMemo(
    () =>
      workRows(
        folded ? turnWords(turn).filter((entry) => entry.kind !== "node") : (entries ?? turn.work),
      ),
    [entries, folded, turn],
  );
  const agents = useTurnAgents(turn, folded);
  const trace = traceWindow(rows, { showAll: folded || showAll, keep: reveal });
  const groupedItems = useMemo(
    () =>
      turnTraceItems(trace.rows, {
        active,
        folded,
        hasTurnStatus: summary !== null,
      }),
    [active, folded, summary, trace.rows],
  );
  const lastWord = active ? null : trace.rows.findLast(({ kind }) => kind === "note");
  const drawn = new Set<string>();
  return (
    <div className="turn__content">
      {summary === null ? null : (
        <WorkStatus
          summary={summary}
          turn={turn}
          {...(fold ? { onToggle: fold.onToggle, open: fold.open } : {})}
        />
      )}
      {folded && agents?.keptOutside ? <AgentGroupRow group={agents.keptOutside} /> : null}
      {!folded && deferred.loading ? (
        <div className="trace__earlier" role="status">
          Loading steps…
        </div>
      ) : !folded && deferred.error ? (
        <button className="trace__earlier" type="button" onClick={deferred.retry}>
          Couldn’t load steps · Retry
        </button>
      ) : null}
      {trace.hidden > 0 ? (
        <button className="trace__earlier" type="button" onClick={() => setShowAll(true)}>
          Show {trace.hidden} earlier {trace.hidden === 1 ? "step" : "steps"}
        </button>
      ) : null}
      {groupedItems.map((item) => {
        if (item.kind === "work-group") {
          return (
            <WorkGroupSection
              active={active}
              group={item.group}
              key={item.key}
              live={live}
              reveal={reveal}
              turn={turn}
            />
          );
        }
        const { row } = item;
        if (row.kind === "subagent") {
          // A helper stands where it started, with the helpers that started beside it.
          const place = agents?.placed.get(`node:${row.entry.nodeId}`);
          if (!place || drawn.has(place.key)) return null;
          drawn.add(place.key);
          return place.kind === "group" ? (
            <AgentGroupRow group={place.group} key={place.key} />
          ) : (
            <WorkflowRow card={place.card} key={place.key} />
          );
        }
        return (
          <WorkRowView
            active={active}
            answer={row === lastWord}
            key={row.key}
            live={live}
            row={row}
            turn={turn}
          />
        );
      })}
    </div>
  );
}

/**
 * Collapsible work stretch folding interleaved reasoning, tools, and page visits
 * into one compact 24px header row with a bounded 256px scrollable detail list.
 */
function WorkGroupSection({
  active,
  group,
  live,
  reveal,
  turn,
}: {
  readonly active: boolean;
  readonly group: WorkTraceGroup;
  readonly live: boolean;
  readonly reveal: string | null;
  readonly turn: Turn;
}) {
  const revealsInner =
    reveal !== null &&
    group.rows.some((row) =>
      row.kind === "steps"
        ? row.entries.some((entry) => entry.id === reveal)
        : row.entry.id === reveal,
    );
  const [open, setOpen] = usePersistentDisclosure(`work-group:${group.key}`, revealsInner);
  useEffect(() => {
    if (revealsInner) setOpen(true);
  }, [revealsInner, setOpen]);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [fades, setFades] = useState({ bottom: false, top: false });

  const updateFades = useCallback(() => {
    const element = listRef.current;
    if (!element) return;
    const top = element.scrollTop > 1;
    const bottom = element.scrollHeight - element.clientHeight - element.scrollTop > 1;
    setFades((current) =>
      current.top === top && current.bottom === bottom ? current : { bottom, top },
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updateFades();
  }, [group.rows.length, open, updateFades]);

  const moving = live && group.live;
  const label = moving ? group.liveLabel : group.settledLabel;
  const tone = !live && group.tone === "running" ? "neutral" : group.tone;

  return (
    <div className={open ? "work-group work-group--open" : "work-group"}>
      {moving && group.liveThought && !open ? (
        <button className="work-group__thought-preview" onClick={() => setOpen(true)} type="button">
          <span aria-hidden className="trace-step__icon">
            <Icon name="asterisk" />
          </span>
          <span className="work-group__thought-text">{group.liveThought}</span>
        </button>
      ) : null}
      <div className="trace-step__row">
        <button
          aria-expanded={open}
          className="trace-step__head work-group__head"
          onClick={() => setOpen(!open)}
          type="button"
        >
          <span
            className={`trace-step__icon trace-step__icon--${tone}`}
            style={
              group.places.length > 0
                ? { display: "inline-flex", width: "auto", gap: 2 }
                : undefined
            }
          >
            {group.places.length > 0 ? (
              group.places.map((place) => (
                <TracePlace entry={place} key={place.id} markOnly turn={turn} />
              ))
            ) : (
              <Icon name={group.icon} />
            )}
          </span>
          <span
            className={moving ? "work-group__label work-group__label--live" : "work-group__label"}
          >
            {label}
          </span>
          <span className="trace-step__spacer" />
          {group.errors > 0 ? <ErrorCount count={group.errors} /> : null}
          {group.duration ? <span className="trace-step__duration">{group.duration}</span> : null}
          <span aria-hidden className="trace-step__chevron">
            <Icon name="chevron-right" />
          </span>
        </button>
      </div>
      {open ? (
        <div
          className="work-group__list"
          data-fade-bottom={fades.bottom || undefined}
          data-fade-top={fades.top || undefined}
          onScroll={updateFades}
          ref={listRef}
        >
          {group.rows.map((row) => (
            <WorkRowView active={active} key={row.key} live={live} row={row} turn={turn} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

type AgentPlace =
  | { readonly kind: "group"; readonly key: string; readonly group: AgentGroup }
  | { readonly kind: "workflow"; readonly key: string; readonly card: AgentCard };

/**
 * The turn's helpers from the shared model: where each card stands, and the
 * live ones kept under a folded turn's status line. A card kept there stays
 * for the life of the view, even once it finishes.
 */
function useTurnAgents(turn: Turn, folded: boolean) {
  const store = useContext(AgentReader);
  // A turn that started no helpers draws none, and need not redraw when the reader changes.
  const draws =
    store !== null &&
    (turn.assignments.length > 0 || turn.work.some((entry) => entry.kind === "node"));
  const source = useSyncExternalStore(
    draws ? store.subscribe : noAgentSubscription,
    draws ? store.get : noAgentSource,
    draws ? store.get : noAgentSource,
  );
  const kept = useRef<readonly string[]>([]);
  const model = useMemo(
    () =>
      source
        ? subagentTurnModel(
            turn,
            source.threadId,
            source.reader,
            { folded, keptKeys: kept.current },
            source.cache,
          )
        : null,
    [folded, source, turn],
  );
  if (model) kept.current = model.keptKeys;
  return useMemo(() => {
    if (!model) return null;
    const placed = new Map<string, AgentPlace>();
    for (const row of model.rows) {
      if (row.kind === "workflow")
        placed.set(row.card.key, { kind: "workflow", key: row.card.key, card: row.card });
      else if (row.kind === "agents" && row.group.noun === "subagent")
        for (const card of row.group.cards)
          placed.set(card.key, { kind: "group", key: row.group.key, group: row.group });
    }
    return { keptOutside: model.keptOutside, placed, rows: model.rows };
  }, [model]);
}

function WorkRowView({
  active,
  answer = false,
  live,
  row,
  turn,
}: {
  active: boolean;
  /** The turn's finished last word, which is what a person came to copy. */
  answer?: boolean;
  live: boolean;
  row: WorkRow;
  turn: Turn;
}) {
  switch (row.kind) {
    case "note":
      return (
        <Reply
          copyable={answer}
          message={row.entry}
          streaming={live && row.entry.streaming === true}
        />
      );
    case "reasoning":
      return <Reasoning entry={row.entry} active={active} />;
    case "subagent":
      // Drawn as an agent card by the turn, with the helpers beside it.
      return null;
    case "task":
      return (
        <div className="trace-step">
          <StepHead head={row.head} />
        </div>
      );
    case "steps":
      return <StepsRow row={row} turn={turn} />;
    case "place":
      return <TracePlace entry={row.entry} turn={turn} />;
  }
}

/**
 * Where the Run began acting in a browser tab: a stop on the trace's line, not
 * a step. It names the page as it was then and opens that exact tab while it
 * is open; a closed one stays, muted, and opens nothing.
 */
function TracePlace({
  entry,
  turn,
  markOnly = false,
}: {
  entry: PlaceEntry;
  turn: Turn;
  markOnly?: boolean;
}) {
  const page = useTabRead(
    useContext(TranscriptBrowsers),
    useCallback(
      (sessions: TranscriptTabSource) => replyPlaceChip(placeReply(entry, sessions)),
      [entry],
    ),
    sameChip,
  );
  // An agent is in one tab at a time: the live turn's latest stop, while its tab is listed.
  const acting =
    turnState(turn) !== "settled" &&
    !page.ended &&
    turn.work.findLast((work) => work.kind === "place") === entry;
  if (markOnly)
    return (
      <>
        {page.phone ? (
          <Icon name="phone" />
        ) : page.app ? (
          <AppMark identity={page.app} />
        ) : (
          <SiteMark favicon={page.favicon ?? null} />
        )}
        {acting ? <span aria-hidden className="live-dot" /> : null}
      </>
    );
  const site = page.site !== null && page.site !== page.title ? page.site : null;
  const label = [page.title, page.site, page.ended ? "closed" : acting ? "agent working" : null]
    .filter(Boolean)
    .join(", ");
  return (
    <SurfaceLink
      className={page.ended ? "trace-place trace-place--ended" : "trace-place"}
      destination={page.ended ? null : page.destination}
      label={label}
      title={
        page.ended ? "This page was closed" : [page.title, page.site].filter(Boolean).join(" · ")
      }
    >
      <span className="trace-place__stop">
        {page.phone ? (
          <Icon name="phone" />
        ) : page.app ? (
          <AppMark identity={page.app} />
        ) : (
          <SiteMark favicon={page.favicon ?? null} />
        )}
      </span>
      <span className="trace-place__title">{page.title}</span>
      {site ? <span className="trace-place__site">{site}</span> : null}
      {acting ? <span aria-hidden className="live-dot" /> : null}
    </SurfaceLink>
  );
}

type SubagentPart =
  | { readonly kind: "tools"; readonly key: string; readonly rows: WorkRow[]; readonly turn: Turn }
  | { readonly kind: "entry"; readonly entry: Exclude<SubagentDetailEntry, ToolEntry> };

/**
 * A subagent's own steps, read-only, drawn with the transcript's own rows:
 * what it said, what it thought, the tools it called with their live output,
 * and the subagents it started, as cards.
 */
export function SubagentSteps({
  active,
  entries,
  live,
  scope,
}: {
  /** It is still at work, so a thought arriving opens as it does in a live turn. */
  active: boolean;
  entries: readonly SubagentDetailEntry[];
  live: boolean;
  scope?: TranscriptTextScope | undefined;
}) {
  const parts = useMemo(() => {
    const drawn: SubagentPart[] = [];
    let tools: ToolEntry[] = [];
    const flush = () => {
      const [first] = tools;
      if (!first) return;
      const work = tools;
      drawn.push({
        kind: "tools",
        key: first.id,
        rows: workRows(work),
        turn: { assignments: [], reply: null, run: null, runId: null, work },
      });
      tools = [];
    };
    for (const entry of entries) {
      if (entry.kind === "tool") tools.push(entry);
      else {
        flush();
        drawn.push({ kind: "entry", entry });
      }
    }
    flush();
    return drawn;
  }, [entries]);
  return (
    <TranscriptLive value={live}>
      <AgentsLive value={live}>
        <AgentFolds>
          <div className="turn__content">
            {parts.map((part) =>
              part.kind === "tools" ? (
                <Fragment key={part.key}>
                  {part.rows.map((row) => (
                    <WorkRowView
                      active={active}
                      key={row.key}
                      live={live}
                      row={row}
                      turn={part.turn}
                    />
                  ))}
                </Fragment>
              ) : part.entry.kind === "message" ? (
                <SubagentMessage key={part.entry.id} entry={part.entry} scope={scope} />
              ) : part.entry.kind === "reasoning" ? (
                <Reasoning active={active} entry={part.entry} key={part.entry.id} scope={scope} />
              ) : (
                <AgentRow card={part.entry.card} key={part.entry.card.key} noun />
              ),
            )}
          </div>
        </AgentFolds>
      </AgentsLive>
    </TranscriptLive>
  );
}

function StepsRow({ row, turn }: { row: Extract<WorkRow, { kind: "steps" }>; turn: Turn }) {
  const [open, setOpen] = usePersistentDisclosure(`steps:${row.key}`, false);
  const [only] = row.entries;
  const single = row.entries.length === 1 ? only : undefined;
  const computer =
    row.group === "computer" && only?.kind === "tool"
      ? only.integration?.computerApp?.computer
      : null;
  // A step the Home refused because its Device sleeps says so whether or not the row is open.
  const asleep = row.entries.find(
    (entry): entry is ToolEntry => entry.kind === "tool" && isAsleepStep(entry),
  );
  return (
    <div className={open ? "trace-step trace-step--open" : "trace-step"}>
      <StepHead
        head={row.head}
        places={row.places.slice(0, 3).map((entry) => (
          <TracePlace
            entry={
              row.currentPlace && row.currentPlace.tabId === entry.tabId ? row.currentPlace : entry
            }
            turn={turn}
            markOnly
            key={entry.id}
          />
        ))}
        {...(single?.kind === "request" ? {} : { onToggle: () => setOpen(!open), open })}
      />
      {asleep ? <AsleepStepLine tool={asleep} /> : null}
      {open && computer && !single ? <p className="trace-step__place">on {computer}</p> : null}
      {open && single?.kind === "tool" ? (
        <ToolDetail tool={single} />
      ) : open && !single ? (
        row.entries.length > virtualStepsThreshold ? (
          <VirtualizedStepsList entries={row.entries} group={row.group} turn={turn} />
        ) : (
          // One app's steps are one activity in order, so they read as a
          // timeline: each step's mark says how it went, not what kind it was.
          <div
            className={
              row.group === "computer"
                ? "trace-step__lines trace-step__lines--timeline"
                : "trace-step__lines"
            }
          >
            {row.entries.map((entry) =>
              entry.kind === "place" ? (
                <TracePlace entry={entry} turn={turn} key={entry.id} />
              ) : (
                <Step
                  compact
                  entry={entry}
                  head={activityStepHead(entry)}
                  key={entry.id}
                  mark={row.group === "computer"}
                />
              ),
            )}
          </div>
        )
      ) : null}
    </div>
  );
}

const virtualStepsThreshold = 24;
const estimateStepHeight = () => 30;

function VirtualizedStepsList({
  entries,
  group,
  turn,
}: {
  readonly entries: Extract<WorkRow, { kind: "steps" }>["entries"];
  readonly group: Extract<WorkRow, { kind: "steps" }>["group"];
  readonly turn: Turn;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [openSteps, setOpenSteps] = useState<ReadonlySet<string>>(() => new Set());
  const [focusedStepId, setFocusedStepId] = useState<string | null>(null);
  const toggleStep = useCallback((id: string) => {
    setOpenSteps((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const keys = useMemo(() => entries.map((entry) => entry.id), [entries]);
  const pinned = useMemo(() => (focusedStepId === null ? [] : [focusedStepId]), [focusedStepId]);
  const plan = useWindowedRows({
    list: listRef,
    keys,
    estimate: estimateStepHeight,
    pinned,
    all: false,
  });
  return (
    <div
      className={
        group === "computer"
          ? "trace-step__lines trace-step__lines--timeline trace-step__lines--virtual"
          : "trace-step__lines trace-step__lines--virtual"
      }
      onFocusCapture={(event) => {
        const key =
          (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-motion-key]")?.dataset
            .motionKey ?? null;
        setFocusedStepId((current) => (current === key ? current : key));
      }}
      onBlurCapture={(event) => {
        const next = (event.relatedTarget as HTMLElement | null)?.closest<HTMLElement>(
          "[data-motion-key]",
        );
        const key =
          next && listRef.current?.contains(next) ? (next.dataset.motionKey ?? null) : null;
        setFocusedStepId((current) => (current === key ? current : key));
      }}
      ref={listRef}
    >
      {plan.map((item, position) => {
        if ("spacer" in item) {
          return (
            <div
              aria-hidden="true"
              className="trace-step__spacer"
              key={`spacer:${position}`}
              style={{ height: Math.max(0, item.spacer) }}
            />
          );
        }
        const entry = entries[item.index]!;
        return (
          <div data-motion-key={entry.id} key={entry.id}>
            {entry.kind === "place" ? (
              <TracePlace entry={entry} turn={turn} />
            ) : (
              <Step
                compact
                entry={entry}
                head={activityStepHead(entry)}
                mark={group === "computer"}
                open={openSteps.has(entry.id)}
                onToggle={() => toggleStep(entry.id)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export type TranscriptTextScope = {
  client: HostClient;
  threadId: string;
  nodeId: string;
  generation?: number | undefined;
};

function SubagentMessage({
  entry,
  scope,
}: {
  entry: Extract<SubagentDetailEntry, { kind: "message" }>;
  scope?: TranscriptTextScope | undefined;
}) {
  const text = useTranscriptText({
    ...scope,
    itemId: entry.id,
    revision: entry.itemRevision,
    expanded: entry.previewTruncated === true,
    preview: entry.text,
  });
  return (
    <div className="msg--assistant__body" data-message-id={entry.id}>
      <Suspense
        fallback={<p className="md-prose md-prose--plain">{readableMarkdown(text.text)}</p>}
      >
        <Markdown streaming={text.streaming} text={text.text} />
      </Suspense>
    </div>
  );
}

function Reasoning({
  entry,
  active,
  scope,
}: {
  entry: ReasoningEntry;
  active: boolean;
  scope?: TranscriptTextScope | undefined;
}) {
  // Always start collapsed so long raw CoT (Claude, Pi 250KB, OpenCode) never floods the viewport;
  // when opened, StepHead drops its preview so the first sentence is never duplicated.
  const [open, setOpen] = usePersistentDisclosure(`reasoning:${entry.id}`, false);
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const content = useTranscriptText({
    client,
    threadId,
    ...scope,
    itemId: entry.itemId,
    revision: entry.itemRevision,
    expanded: open && entry.previewTruncated === true,
    preview: entry.text,
  });
  const text = content.text;
  const streaming = active && entry.state === "streaming";
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const followingRef = useRef(true);
  const [fades, setFades] = useState({ bottom: false, top: false });

  const updateFades = useCallback(() => {
    const element = bodyRef.current;
    if (!element) return;
    const distanceFromBottom = element.scrollHeight - element.clientHeight - element.scrollTop;
    followingRef.current = distanceFromBottom <= 8;
    const top = element.scrollTop > 1;
    const bottom = distanceFromBottom > 1;
    setFades((current) =>
      current.top === top && current.bottom === bottom ? current : { bottom, top },
    );
  }, []);

  useLayoutEffect(() => {
    const element = bodyRef.current;
    if (!open || !element) return;
    if (streaming && followingRef.current) {
      element.scrollTop = element.scrollHeight;
    }
    updateFades();
  }, [open, streaming, text, updateFades]);

  return (
    <div className={open ? "trace-thought trace-thought--open" : "trace-thought"}>
      <StepHead
        head={activityStepHead(entry, { active })}
        onToggle={() => setOpen(!open)}
        open={open}
      />
      {open ? (
        <div
          className="trace-step__thought"
          data-fade-bottom={fades.bottom || undefined}
          data-fade-top={fades.top || undefined}
          onScroll={updateFades}
          ref={bodyRef}
        >
          <Suspense fallback={<p className="md-prose md-prose--plain">{readableMarkdown(text)}</p>}>
            <Markdown streaming={content.streaming} text={text} />
          </Suspense>
        </div>
      ) : null}
    </div>
  );
}

/** One step: its head, and — for anything with more to say — its detail in place. */
function Step({
  compact = false,
  entry,
  head,
  mark = false,
  open: controlledOpen,
  onToggle,
}: {
  compact?: boolean;
  entry: RequestReceiptEntry | ToolEntry;
  head: ActivityStepHead;
  mark?: boolean;
  open?: boolean;
  onToggle?: () => void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const toggle = onToggle ?? (() => setLocalOpen((current) => !current));
  const className = [
    "trace-step",
    compact ? "trace-step--compact" : "",
    open ? "trace-step--open" : "",
  ]
    .filter(Boolean)
    .join(" ");
  if (entry.kind === "request") {
    return (
      <div className={className}>
        <StepHead
          head={{ ...head, detail: pluginReceiptOutcome(entry) }}
          listed={compact}
          mark={mark}
        />
      </div>
    );
  }
  return (
    <div className={className}>
      <StepHead head={head} listed={compact} mark={mark} onToggle={toggle} open={open} />
      {open ? <ToolDetail tool={entry} /> : null}
    </div>
  );
}

function ToolDetail({ tool: preview }: { tool: ToolEntry }) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const detail = useToolOutput(client, threadId, preview);
  const tool = detail.tool;
  const body = useMemo(() => toolBody(tool), [tool]);
  const Section = body.collapsed ? DisclosedSection : OpenSection;
  return (
    <div className="trace-step__body">
      <TranscriptImageContext value={client && threadId ? { client, threadId } : null}>
        {detail.images.map((image) => (
          <RetainedToolImage key={image.id} imageId={image.id} />
        ))}
        {tool.output?.images?.map((image) => (
          <AssetImage key={image.path} path={image.path} />
        ))}
      </TranscriptImageContext>
      {body.summary ? <p className="trace-step__summary">{body.summary}</p> : null}
      {body.command ? <pre className="trace-code trace-code--command">{body.command}</pre> : null}
      {body.argumentsText ? <Section label="Input" text={body.argumentsText} /> : null}
      {detail.loading ? (
        <LoadingRows label="Loading output" rows={2} />
      ) : detail.error ? (
        <div className="run-note" role="alert">
          <Icon name="alert-circle" />
          <div>
            <strong>Couldn't load this output.</strong>
            <div>
              <button className="btn" onClick={detail.reload} type="button">
                Try again
              </button>
            </div>
          </div>
        </div>
      ) : body.output ? (
        <>
          <CopyMark label="Copy output" text={tool.output?.text ?? body.output} />
          <Section label={body.outputLabel} text={body.output} />
        </>
      ) : tool.state === "running" || body.summary ? null : (
        <span className="trace-step__empty">No output</span>
      )}
    </div>
  );
}

function OpenSection({ label, text }: { label: string; text: string }) {
  return (
    <>
      <span className="eyebrow eyebrow--micro">{label}</span>
      <pre className="trace-code">{text}</pre>
    </>
  );
}

/** Verbatim text a reader asks for: named, and closed until then. */
function DisclosedSection({ label, text }: { label: string; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={open ? "trace-disclosure trace-disclosure--open" : "trace-disclosure"}>
      <button
        aria-expanded={open}
        className="eyebrow eyebrow--micro trace-disclosure__toggle"
        onClick={() => setOpen(!open)}
        type="button"
      >
        <span aria-hidden className="trace-disclosure__chevron">
          <Icon name="chevron-right" />
        </span>
        {label}
      </button>
      {open ? <pre className="trace-code">{text}</pre> : null}
    </div>
  );
}

/**
 * The one row shape every row and step shares: what kind of step, what
 * happened, what it happened to, and what it cost. Once open, the body says
 * the target in full, so the row drops its preview.
 */
function StepHead({
  head,
  places,
  listed = false,
  mark = false,
  onToggle,
  open,
}: {
  head: ActivityStepHead;
  places?: readonly ReactNode[];
  /**
   * A step listed under a row, which already counts its errors: the step's own
   * glyph or mark says it failed, and one failure is counted once.
   */
  listed?: boolean;
  /** Draw how the step went in place of what kind it is, for a step inside a timeline. */
  mark?: boolean;
  onToggle?: () => void;
  open?: boolean;
}) {
  const live = useContext(TranscriptLive);
  const quiet = useContext(QuietSteps);
  const tone = !live && head.tone === "running" ? "neutral" : head.tone;
  const moving = live && head.tone === "running";
  const content = (
    <>
      <span
        className={`trace-step__icon trace-step__icon--${tone}${mark ? " trace-step__icon--mark" : ""}`}
        style={
          places && places.length > 0
            ? { display: "inline-flex", width: "auto", gap: 2 }
            : undefined
        }
      >
        {places && places.length > 0 ? (
          places
        ) : (
          <Icon
            name={mark ? toneMark(head.tone) : head.icon}
            title={
              head.tone === "running"
                ? live
                  ? "Running"
                  : "Last known: running"
                : head.tone === "error"
                  ? "Returned an error"
                  : head.tone === "stopped"
                    ? "Stopped"
                    : undefined
            }
          />
        )}
      </span>
      <span
        className={
          head.detail && !open ? "trace-step__label trace-step__label--beside" : "trace-step__label"
        }
      >
        {head.label}
      </span>
      {head.detail && !open ? (
        <span
          className={`trace-step__detail trace-step__detail--${head.detailKind}${moving ? " trace-step__detail--live" : ""}`}
          // While the step runs its detail is the work in progress; each new
          // value arrives as itself rather than overwriting the last in place.
          key={moving ? head.detail : undefined}
        >
          {head.detail}
        </span>
      ) : (
        <span className="trace-step__spacer" />
      )}
      {head.errors > 0 && !listed ? <ErrorCount count={head.errors} /> : null}
      {head.duration && !quiet ? (
        <span className="trace-step__duration">{head.duration}</span>
      ) : null}
      {onToggle ? (
        <span aria-hidden className="trace-step__chevron">
          <Icon name="chevron-right" />
        </span>
      ) : null}
    </>
  );

  // A step names no pages of its own: the Host records pages per Run, so the
  // reply lists them once, under the reply, rather than every browser step
  // repeating the whole Run's.
  return (
    <div className="trace-step__row">
      {onToggle ? (
        <button aria-expanded={open} className="trace-step__head" onClick={onToggle} type="button">
          {content}
        </button>
      ) : (
        <div className="trace-step__head">{content}</div>
      )}
    </div>
  );
}

function toneMark(tone: ActivityTone): "alert-circle" | "check" | "check-circle" | "dot" | "stop" {
  switch (tone) {
    case "error":
      return "alert-circle";
    case "stopped":
      return "stop";
    case "running":
      return "dot";
    case "decided":
      return "check-circle";
    case "done":
      return "check";
  }
}

function ErrorCount({ count }: { count: number }) {
  return <span className="trace-errors">{`· ${count} failed`}</span>;
}

/* ---- Messages ---- */

function Reply({
  copyable = false,
  message: preview,
  streaming: wasStreaming,
}: {
  copyable?: boolean;
  message: MessageEntry;
  streaming: boolean;
}) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const message = useTranscriptMessage(client, threadId, preview, true);
  const streaming = wasStreaming || message.streaming === true;
  return (
    <div aria-busy={streaming} className="msg--assistant__body" data-message-id={message.id}>
      {message.body ? (
        <Suspense
          fallback={<p className="md-prose md-prose--plain">{readableMarkdown(message.body)}</p>}
        >
          <Markdown streaming={streaming} text={message.body} />
        </Suspense>
      ) : null}
      {streaming ? <span aria-hidden className="stream-caret" /> : null}
      <MessagePages pages={message.pages ?? []} />
      <MessagePlaces places={message.places ?? []} />
      <MessageAttachments attachments={message.attachments ?? []} />
      {copyable && !streaming && message.body ? (
        <div className="msg--assistant__marks">
          <CopyMark label="Copy reply" text={message.body} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Message direction is a delivery contract. Conversation presentation also
 * considers authorship so another agent's update never looks like the reader's words.
 * A queued message is drawn as it will be once sent; only its edge says it waits.
 */
const callMarkTime = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });

export function TranscriptMessage({
  message,
  reveal,
  joinedRun = false,
  onOpenChange,
  queued = false,
  viewerUserId,
}: {
  message: MessageEntry;
  reveal: { readonly id: string } | null;
  /** Hears whether another's message is unfolded on screen, whole. */
  onOpenChange?: ((open: boolean) => void) | undefined;
  /** It joined the turn under way, which a task says because the person chose to. */
  joinedRun?: boolean;
  queued?: boolean;
  viewerUserId: string | null;
}) {
  const conversation = useContext(ConversationMode);
  if (message.messageKind === "assistant") {
    return conversation ? (
      <div className="turn turn--conversation">
        <ReplyBubble message={message} />
      </div>
    ) : (
      <div className="turn">
        <AgentByline author={message.author} />
        <Reply
          copyable={message.streaming !== true}
          message={message}
          streaming={message.streaming === true}
        />
      </div>
    );
  }

  if (message.author.kind === "platform" && message.author.cause === "run-recovery") {
    return <RecoveryNote author={message.author} message={message} reveal={reveal} />;
  }

  if (message.author.kind === "human" && message.body === voiceCallSeed) {
    return (
      <div className="voice-call-mark">
        Call · <time dateTime={message.createdAt}>{callMarkTime(message.createdAt)}</time>
      </div>
    );
  }

  // In a conversation every message joins the reply under way, so only a task marks it.
  const steered = joinedRun && !conversation;
  if (message.author.kind === "human" && message.author.userId === viewerUserId) {
    return (
      <OwnMessage
        message={message}
        queued={queued}
        reveal={reveal}
        steered={steered}
        viewerUserId={viewerUserId}
      />
    );
  }

  return (
    <InputMessage
      message={message}
      onOpenChange={onOpenChange}
      queued={queued}
      reveal={reveal}
      steered={steered}
      viewerUserId={viewerUserId}
    />
  );
}

/**
 * The send keys of this device's own undelivered messages that carry their
 * status line: a run of waiting messages says it once, under the last.
 */
const noLocalMessages: readonly MessageEntry[] = [];
const DeliveryFeedback = createContext<{
  readonly shown: ReadonlySet<string>;
  readonly notes: ReadonlyMap<string, string>;
  readonly note: (key: string, words: string | null) => void;
} | null>(null);

/** Above a message that joined the turn under way rather than waiting for the next. */
function SteerMark() {
  return (
    <span className="msg__steer" title="Sent into the turn while it ran">
      <Icon name="corner-down-right" />
      Steer
    </span>
  );
}

/**
 * The edit mark on a message a Run took, which still opens its versions; a
 * waiting message's row carries its own. Without a Host to ask, only the words.
 */
function TranscriptEditMark({
  label,
  message,
  viewerUserId,
}: {
  label: string;
  message: MessageEntry & { edit: NonNullable<MessageEntry["edit"]> };
  viewerUserId: string | null;
}) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  return client && threadId ? (
    <EditedMark
      client={client}
      edit={message.edit}
      label={label}
      messageId={message.id}
      threadId={threadId}
      viewerUserId={viewerUserId}
    />
  ) : (
    label
  );
}

/** The reader's own message: their words in full, folded only once they run long. */
function OwnMessage({
  message: previewMessage,
  queued,
  reveal,
  steered,
  viewerUserId,
}: {
  message: MessageEntry;
  queued: boolean;
  reveal: { readonly id: string } | null;
  steered: boolean;
  viewerUserId: string | null;
}) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  // Opened, it stays open when its row is drawn again.
  const [open, setOpen] = usePersistentDisclosure(
    `message:${previewMessage.clientSendKey ?? previewMessage.id}`,
    reveal !== null,
  );
  const message = useTranscriptMessage(client, threadId, previewMessage, open);
  const outbox = client ? hostMessageOutbox(client) : null;
  const computer = useClientConnectionName(client?.connection ?? null);
  const away = useMainComputerAway(client?.connection ?? null);
  const local = message.localDelivery;
  const sendKey = message.clientSendKey ?? message.id;
  const deliveryFeedback = useContext(DeliveryFeedback);
  const statusShown = deliveryFeedback?.shown.has(sendKey) ?? false;
  const note = deliveryFeedback?.notes.get(sendKey);
  // The quiet first second of a send counts from when this bubble appeared.
  const [since] = useState(() => Date.now());
  const labels = presentDeliveryActions();
  const unconfirmed = local?.issue?.code === "unconfirmed";
  const toast = useToast();
  // Taking a message back touches only what this device keeps. Edit moves the
  // whole message into the draft, above any words there, before the bubble goes.
  const takeBack = useAction(
    null,
    {
      label: "change this message",
      done: "changed",
      happened: "this message changed",
      execute: async (action: MessageDeliveryAction) => {
        if (!outbox) return;
        deliveryFeedback?.note(sendKey, null);
        let words: string | null;
        try {
          if (action === "remove") {
            await outbox.removeLocalCopy(sendKey);
            if (unconfirmed)
              toast.success(
                presentClientIssue({
                  code: "message-removed-locally",
                  ...(computer ? { name: computer } : {}),
                }).title,
              );
            return;
          }
          words =
            action === "edit"
              ? presentMessageTakeBack(await outbox.restoreDraft(sendKey))
              : action === "retry"
                ? (await outbox.retry(sendKey)) === "settled"
                  ? presentMessageTakeBack("sent")
                  : null
                : (await outbox.discard(sendKey), null);
        } catch (error) {
          words = presentMessageActionFailure(error);
        }
        if (deliveryFeedback) deliveryFeedback.note(sendKey, words);
        else if (words) throw new Refusal(words);
      },
    },
    `delivery:${sendKey}`,
  );
  const menu =
    local && outbox ? messageDeliveryActions(local.phase, local.attempted, unconfirmed) : [];
  useLayoutEffect(() => {
    if (reveal !== null) setOpen(true);
  }, [reveal]);
  const [arrived] = useState(() => !queued && justSent(message.createdAt, Date.now()));
  // A waiting message is taken back from these, whether it has words or files alone.
  const waitingMarks =
    local?.phase === "waiting" && !queued
      ? menu.map((action) => (
          <button
            className="mark mark--words"
            key={action}
            onClick={() => void takeBack.run(action)}
            type="button"
          >
            {action === "edit" ? labels.edit : labels.discard}
          </button>
        ))
      : [];
  return (
    <MessageDelivery
      attempted={local?.attempted ?? true}
      unconfirmed={unconfirmed}
      onAction={(action) => void takeBack.run(action)}
      phase={local?.phase ?? "delivered"}
      rejection={local?.phase === "rejected" ? presentMessageDelivery(local.issue, computer) : null}
      showStatus={statusShown}
      since={since}
      waiting={away?.waiting}
    >
      <div
        className={queued ? "msg--user-row msg--queued" : "msg--user-row"}
        data-message-id={message.id}
      >
        {steered ? <SteerMark /> : null}
        <MessagePages pages={message.pages ?? []} />
        <MessagePlaces places={message.places ?? []} />
        <MessageAttachments attachments={message.attachments ?? []} />
        {!message.body && waitingMarks.length > 0 ? (
          <div className="reply__marks">{waitingMarks}</div>
        ) : null}
        {message.body ? (
          <div
            className={arrived ? "msg--user-line msg--user-line--arrived" : "msg--user-line"}
            data-slot="message-user"
          >
            {queued ? null : (
              <div className="reply__marks">
                {waitingMarks}
                {message.edit ? (
                  <TranscriptEditMark
                    label="Edited"
                    message={{ ...message, edit: message.edit }}
                    viewerUserId={viewerUserId}
                  />
                ) : null}
                <CopyMark label="Copy message" text={message.body} />
              </div>
            )}
            <div className="msg--user" data-slot="user-bubble">
              <MessageFold
                lines={messageFoldLines(message, viewerUserId)}
                more={previewMessage.previewTruncated === true}
                onOpenChange={setOpen}
                open={open}
              >
                <PersonWords text={message.body} />
              </MessageFold>
            </div>
          </div>
        ) : null}
        {note ? (
          <ActionLine line={{ key: sendKey, tone: "danger", text: note }} />
        ) : takeBack.line ? (
          <ActionLine line={takeBack.line} />
        ) : null}
        {message.delivery ? (
          <p className="form-actions__error" role="alert">
            {message.delivery.reason}
          </p>
        ) : null}
      </div>
    </MessageDelivery>
  );
}

/**
 * A person's own words, as the Markdown they typed: a reference reads as its
 * chip. Until the renderer arrives they read as words, each link as its label.
 */
function PersonWords({ text }: { readonly text: string }) {
  return (
    <Suspense
      fallback={
        <p className="md-prose md-prose--plain md-prose--person">{readableMarkdown(text)}</p>
      }
    >
      <Markdown profile="person" text={text} />
    </Suspense>
  );
}

/** The pages a person included with their message, above its words. */
function MessagePages({ pages }: { pages: readonly BrowserPageContentPart[] }) {
  return pages.length === 0 ? null : <MessagePageChips pages={pages} />;
}

/** Each page as the message drawn names it, an opened message's whole list included. */
function MessagePageChips({ pages }: { pages: readonly BrowserPageContentPart[] }) {
  const chips = useTabRead(
    useContext(TranscriptBrowsers),
    useCallback(
      (sessions: TranscriptTabSource) => messagePages(pages, sessions).map(pageChip),
      [pages],
    ),
    sameChips,
  );
  return (
    <div aria-label="Pages included" className="msg--user__pages" role="group">
      {pages.map((part, index) => (
        <SurfaceChip key={`${part.sessionId}:${part.tabId}`} surface={chips[index]!} withSite />
      ))}
    </div>
  );
}

/** The Mac apps and phones a person included, named as they were when sent. */
function MessagePlaces({
  places,
}: {
  places: readonly NonNullable<MessageEntry["places"]>[number][];
}) {
  if (places.length === 0) return null;
  return (
    <div aria-label="Places included" className="msg--user__pages" role="group">
      {places.map((part) => (
        <SurfaceChip
          key={
            part.type === "phone"
              ? `${part.machineId}:${part.display}`
              : `${part.machineId}:${part.app.bundleId}`
          }
          surface={{
            acting: false,
            destination: null,
            ended: false,
            key:
              part.type === "phone"
                ? `phone:${part.machineId}`
                : `app:${part.machineId}:${part.app.bundleId}`,
            site: null,
            title: part.name,
            ...(part.type === "phone" ? { phone: true as const } : { app: part.app }),
          }}
        />
      ))}
    </div>
  );
}

type UpdateAuthor = Exclude<MessageEntry["author"], { kind: "human" }>;

/**
 * What Opensteer noted when it recovered a Run: one line naming it, opening in
 * place to what was said.
 */
function RecoveryNote({
  author,
  message: previewMessage,
  reveal,
}: {
  author: Extract<MessageEntry["author"], { kind: "platform" }>;
  message: MessageEntry;
  reveal: { readonly id: string } | null;
}) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  // Opened, it stays open when its row is drawn again.
  const [open, setOpen] = usePersistentDisclosure(`message:${previewMessage.id}`, reveal !== null);
  useLayoutEffect(() => {
    if (reveal !== null) setOpen(true);
  }, [reveal]);
  const message = useTranscriptMessage(client, threadId, previewMessage, open);
  const bodyId = useId();
  const name = messageAuthorName(author);
  return (
    <div className="update-line" data-message-id={message.id}>
      <div className="update-line__head">
        <Icon className="update-line__glyph" name="message" />
        <span className="update-line__source">{name}</span>
        <button
          aria-controls={open ? bodyId : undefined}
          aria-expanded={open}
          className="update-line__toggle"
          onClick={() => setOpen(!open)}
          type="button"
        >
          {incomingMessageAction(message)}
          <time dateTime={message.createdAt}>{formatClockTime(message.createdAt)}</time>
          <Icon name={open ? "chevron-down" : "chevron-right"} />
        </button>
      </div>
      {message.delivery ? (
        <p className="form-actions__error" role="alert">
          {message.delivery.reason}
        </p>
      ) : null}
      {open ? (
        <div className="update-line__body" id={bodyId}>
          <MessagePages pages={message.pages ?? []} />
          <MessagePlaces places={message.places ?? []} />
          <MessageAttachments attachments={message.attachments ?? []} />
          {message.body ? (
            <Suspense
              fallback={
                <p className="md-prose md-prose--plain">{readableMarkdown(message.body)}</p>
              }
            >
              <Markdown text={message.body} />
            </Suspense>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function TurnSource({ source }: { source: NonNullable<Turn["source"]> }) {
  if (source.author.kind === "human") return null;
  const from = source.task
    ? {
        glyph: "message" as const,
        name: source.task.workerThread.title,
        href: `/tasks/${source.task.workerThread.id}`,
      }
    : updateSource(source.author);
  const content = (
    <>
      <Icon name={from.glyph} /> {from.name} ·{" "}
      <time dateTime={source.createdAt}>{formatClockTime(source.createdAt)}</time>
      {from.href ? " ›" : null}
    </>
  );
  return (
    <div className="turn-source">
      {from.href ? <AreaLink to={from.href}>{content}</AreaLink> : content}
    </div>
  );
}

/** Who an update came from, and where the reader can follow it. */
function updateSource(author: UpdateAuthor): {
  glyph: "bolt" | "message";
  href: string | null;
  name: string;
} {
  const name = messageAuthorName(author);
  switch (author.kind) {
    case "agent":
      return { glyph: "message", href: `/tasks/${author.threadId}`, name };
    case "trigger":
    case "watch":
      return { glyph: "bolt", href: automationPath(author.triggerId), name };
    case "connection":
    case "platform":
      return { glyph: "message", href: null, name };
  }
}

/**
 * What someone or something else sent this task, as one card: one line names
 * who sent it, by the mark and name the sidebar shows, and leads to it; the
 * words fold to a few lines until opened. The card fills its column whatever
 * it holds, so a long address or a code line can never widen it.
 */
function InputMessage({
  message: previewMessage,
  onOpenChange,
  queued,
  reveal,
  steered,
  viewerUserId,
}: {
  message: MessageEntry;
  onOpenChange?: ((open: boolean) => void) | undefined;
  reveal: { readonly id: string } | null;
  queued: boolean;
  steered: boolean;
  viewerUserId: string | null;
}) {
  const conversation = useContext(ConversationMode);
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  // Opened, it stays open when its row is drawn again.
  const [open, setOpen] = usePersistentDisclosure(
    `message:${previewMessage.clientSendKey ?? previewMessage.id}`,
    reveal !== null,
  );
  useLayoutEffect(() => {
    if (reveal !== null) setOpen(true);
  }, [reveal]);
  useLayoutEffect(() => onOpenChange?.(open), [onOpenChange, open]);
  const message = useTranscriptMessage(client, threadId, previewMessage, open);
  const preview = useMemo(() => incomingMessagePreview(message), [message]);
  const body = preview.truncated && !open ? preview.text : message.body;
  const source = inputSource(message);
  const sender = (
    <>
      {source.glyph}
      <span className="input-card__name">{source.name}</span>
    </>
  );
  const action = incomingMessageAction(message);

  return (
    <div
      className={[
        "msg--input",
        conversation ? "msg--input--conversation" : "",
        queued ? "msg--queued" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-message-id={message.id}
    >
      {steered ? <SteerMark /> : null}
      <article className="input-card">
        <header
          className="input-card__from"
          title={`${source.name} · ${formatClockTime(message.createdAt)}`}
        >
          {source.href ? (
            <AreaLink className="input-card__sender" to={source.href}>
              {sender}
            </AreaLink>
          ) : (
            <span className="input-card__sender">{sender}</span>
          )}
          {action ? <span className="input-card__action">{action}</span> : null}
          {message.body && !queued ? (
            <CopyMark className="input-card__copy" label="Copy message" text={message.body} />
          ) : null}
        </header>
        <MessagePages pages={message.pages ?? []} />
        <MessagePlaces places={message.places ?? []} />
        <MessageAttachments attachments={message.attachments ?? []} />
        {message.body ? (
          <MessageFold
            lines={messageFoldLines(message, viewerUserId)}
            more={previewMessage.previewTruncated === true || (preview.truncated && !open)}
            onOpenChange={setOpen}
            open={open}
          >
            {source.markdown ? (
              <Suspense
                fallback={
                  <p
                    className={`md-prose md-prose--plain${source.markdown === "person" ? " md-prose--person" : ""}`}
                  >
                    {readableMarkdown(body)}
                  </p>
                }
              >
                <Markdown profile={source.markdown} text={body} />
              </Suspense>
            ) : (
              <p className="input-card__plain">{body}</p>
            )}
          </MessageFold>
        ) : previewMessage.previewTruncated && !open ? (
          <button className="btn" onClick={() => setOpen(true)} type="button">
            Show message
          </button>
        ) : null}
      </article>
      {message.delivery ? (
        <p className="form-actions__error" role="alert">
          {message.delivery.reason}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Who sent a message, as the reader knows them, and where they are: Chat, a
 * task or an automation by its own mark and name, a person by theirs.
 */
function inputSource(message: MessageEntry): {
  glyph: ReactNode;
  href: string | null;
  /** How its words read: an agent's or a person's Markdown, or plain words. */
  markdown: MarkdownProfile | null;
  name: string;
} {
  const { author } = message;
  const name = messageAuthorName(author);
  switch (author.kind) {
    case "agent":
      return {
        glyph: <SenderTaskMark threadId={author.threadId} />,
        href: `/tasks/${author.threadId}`,
        markdown: "assistant",
        name,
      };
    case "trigger":
    case "watch":
      return {
        glyph: (
          <span aria-hidden className="input-card__glyph">
            <Icon name="bolt" />
          </span>
        ),
        href: automationPath(author.triggerId),
        markdown: "assistant",
        name,
      };
    case "connection":
      return { glyph: null, href: null, markdown: "assistant", name };
    case "human":
      return {
        glyph: (
          <span aria-hidden className="input-card__glyph">
            <span>{folderMonogram(author.displayName)}</span>
          </span>
        ),
        href: null,
        markdown: "person",
        name,
      };
    case "platform":
      // The schema forbids platform-authored input; typed for exhaustiveness.
      return { glyph: null, href: null, markdown: null, name };
  }
}

/** The sending task's own mark, as the sidebar shows it. */
function SenderTaskMark({ threadId }: { readonly threadId: string }) {
  const reader = useContext(TranscriptHostClientContext);
  if (reader) return <BylineTaskMark reader={reader} threadId={threadId} />;
  return (
    <span aria-hidden className="input-card__glyph">
      <Icon name="workspace" />
    </span>
  );
}

/* ---- Another Thread's work ---- */

/** Work handed out before Assignments, as every task reads: one line that opens it. */
function DelegationNotice({ delegation }: { delegation: DelegationEntry }) {
  const reader = useContext(TranscriptHostClientContext);
  return reader ? (
    <HeldDelegationNotice delegation={delegation} reader={reader} />
  ) : (
    <DelegationLine delegation={delegation} snapshot={nothingHeld} />
  );
}

function HeldDelegationNotice({
  delegation,
  reader,
}: {
  delegation: DelegationEntry;
  reader: HostClient;
}) {
  return <DelegationLine delegation={delegation} snapshot={useTaskSnapshot(reader)} />;
}

const nothingHeld = { activeTasks: [], tasks: null, threads: [], workspaceTasks: {} };

function TranscriptAnsweredQuestion({ entry }: { entry: AnsweredQuestionEntry }) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  return <AnsweredQuestionRow client={client} entry={entry} threadId={threadId} />;
}

/* ---- Run outcomes ---- */

const restartingLabel = "Restarting with your message";

/** A Run whose first attempt a restart replaced, to take a message steered into it. */
function restarted(run: RunEntry): boolean {
  return (run.attempt ?? 1) > 1;
}

/** A restarted Run back in its queue, before the attempt that takes the message is under way. */
function restartPending(run: RunEntry | null): boolean {
  return run !== null && restarted(run) && (run.status === "queued" || run.status === "starting");
}

/** Whether a finished Run says anything below its turn: an outcome of its own, or that it restarted. */
function showsRunOutcome(run: RunEntry): boolean {
  return hasRunOutcome(run) || (isTerminalRunEntryStatus(run.status) && restarted(run));
}

function RunRestart({ children }: { children: ReactNode }) {
  return (
    <p className="run-restart">
      <Icon name="reload" />
      {children}
    </p>
  );
}

function RunOutcome({
  conversation = false,
  run,
}: {
  /** A conversation says what happened to the reply, not to a Run. */
  conversation?: boolean;
  run: RunEntry;
}) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const [rechecking, setRechecking] = useState(false);
  const [recheckNote, setRecheckNote] = useState<string | null>(null);
  const restart = restarted(run) ? (
    <RunRestart>Restarted to include your message</RunRestart>
  ) : null;
  if (run.status === "failed") {
    const message = runOutcomeMessage(run);
    const unproven = isRunTerminationUnproven(run);
    return (
      <>
        <div className="run-failure" role="alert">
          <span className="run-failure__title">
            <Icon name="alert-circle" />
            {runOutcomeTitle(run, { conversation })}
          </span>
          {message ? <p className="run-failure__message">{message}</p> : null}
          {unproven && client && threadId ? (
            <div className="run-failure__actions">
              <button
                className="btn btn--small btn--ghost"
                disabled={rechecking}
                type="button"
                onClick={() => {
                  setRechecking(true);
                  setRecheckNote(null);
                  void client
                    .recheckThreadStop(threadId)
                    .then(({ proven }) => {
                      setRecheckNote(
                        proven
                          ? "Confirmed stopped."
                          : "Still couldn’t confirm this stopped. Something may still be running on that device.",
                      );
                    })
                    .catch((error: unknown) => {
                      setRecheckNote(
                        failureWords(error) ?? "Couldn’t check right now. Try again in a moment.",
                      );
                    })
                    .finally(() => setRechecking(false));
                }}
              >
                {rechecking ? "Checking…" : "Check again"}
              </button>
              {recheckNote ? <p className="action-note">{recheckNote}</p> : null}
            </div>
          ) : null}
          {run.error?.retryable && !unproven ? (
            <p className="action-note">This looks temporary — sending again may work.</p>
          ) : null}
        </div>
        {restart}
      </>
    );
  }
  if (run.status === "interrupted") {
    const retired = isRunEngineRetired(run);
    const message = runInterruptedMessage(run);
    if (retired && message) {
      return (
        <>
          <div className="run-failure" role="status">
            <span className="run-failure__title">
              <Icon name="alert-circle" />
              {runInterruptedTitle(run, { conversation })}
            </span>
            <p className="run-failure__message">{message}</p>
          </div>
          {restart}
        </>
      );
    }
    const confirmedLabel = run.stopConfirmedAt
      ? ` Confirmed stopped at ${new Date(run.stopConfirmedAt).toLocaleTimeString([], {
          hour: "numeric",
          minute: "2-digit",
        })}.`
      : "";
    return (
      <>
        <p className="run-note">
          <Icon name="stop" /> {runInterruptedTitle(run, { conversation })}
          {confirmedLabel}
        </p>
        {restart}
      </>
    );
  }
  return restart;
}

/** A Thread at work before its Run has reported anything. */
function WorkingIndicator({ label }: { label: string }) {
  const live = useContext(TranscriptLive);
  return (
    <div className={live ? "working" : "working working--still"} role="status">
      <span aria-hidden className="working__orb" />
      <span className="working__label">{label}</span>
    </div>
  );
}

function CompactionDivider({ run }: { run: RunEntry }) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!run.compaction) return null;
  return (
    <div className="run-restart" role="status">
      <details>
        <summary title={compactionDisclosure}>{compactionLabel(run.compaction)}</summary>
        <p>{compactionDisclosure}</p>
      </details>
      {run.compaction.status === "running" && client && threadId ? (
        <button
          className="btn btn--small btn--ghost"
          disabled={busy}
          type="button"
          onClick={() => {
            setBusy(true);
            void act(
              client,
              { label: "stop this summary", done: "stopped", happened: "this summary stopped" },
              () => client.stopRun(threadId),
            )
              .catch((e: unknown) => setError(failureWords(e) ?? "Could not stop summary."))
              .finally(() => setBusy(false));
          }}
        >
          Stop
        </button>
      ) : null}
      {error ? <span role="alert">{error}</span> : null}
    </div>
  );
}

function ProviderRetryNotice({ run }: { run: RunEntry }) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retry = run.retry;
  if (!retry || retry.status !== "retrying") return null;
  const active = !isTerminalRunEntryStatus(run.status);
  return (
    <div className="run-restart" role="status">
      <span>
        <strong>{providerRetryLabel(retry)}</strong> — {providerRetryDetail(retry)}
      </span>
      {active && client && threadId ? (
        <button
          className="btn btn--small btn--ghost"
          disabled={busy}
          type="button"
          onClick={() => {
            setBusy(true);
            setError(null);
            void act(
              client,
              { label: "stop this run", done: "stopped", happened: "this run stopped" },
              () => client.stopRun(threadId, run.runId ?? undefined),
            )
              .catch((e: unknown) => setError(failureWords(e) ?? "Could not stop run."))
              .finally(() => setBusy(false));
          }}
        >
          Stop
        </button>
      ) : null}
      {error ? <span role="alert">{error}</span> : null}
    </div>
  );
}
