import {
  cloudComputerDiskWasFull,
  cloudComputerDiskFullCode,
  supportEmail,
} from "@opensteer/control-plane-protocol";
import { Link } from "react-router";
import { useCloudDiskSettings, useMessageHistory, useReplyHistory } from "@opensteer/client/react";
import { accessSteps } from "@opensteer/client/react";
import { AccessFailure, SettledAccess } from "./access/receipt.js";
import { TranscriptRunContext } from "@opensteer/client/react";
import { useVirtualTranscript } from "./virtual-transcript.js";
import {
  Markdown,
  Speakers,
  TranscriptBrowsers,
  TranscriptDisclosures,
  TranscriptLive,
  noTabs,
  usePersistentDisclosure,
  type TranscriptTabSource,
} from "./transcript-context.js";
import {
  Elapsed,
  TraceItemView,
  TraceLine,
  TraceRow,
  TraceTextScope,
  type TranscriptTextScope,
} from "./trace.js";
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
import {
  compactionDisclosure,
  compactionLabel,
  executionChangeLabel,
  providerRetryDetail,
  providerRetryLabel,
} from "@opensteer/client/host";
import {
  ActiveUsageLimitContext,
  useTabRead,
  useTranscriptMessage,
  useTranscriptText,
  useUsageLimitSteps,
  type ActiveUsageLimit,
} from "@opensteer/client/react";
import { copyText } from "@opensteer/shared/clipboard";
import { voiceCallSeed } from "@opensteer/core";
import { AppCard } from "./apps/app-card.js";
import { ExternalLink } from "./external-link.js";
import { EngineMark } from "./model-picker.js";
import { useTaskSnapshot } from "./task-rows.js";
import { taskMark, threadMark } from "@opensteer/client/host";
import {
  Fragment,
  createContext,
  createRef,
  memo,
  useContext,
  useCallback,
  Suspense,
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
  type BrowserSessionUseSummary,
  CHATGPT_USAGE_URL,
  assistantByline,
  incomingMessageAction,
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
  sameTranscriptGroup,
  hasRunOutcome,
  isRunEngineRetired,
  isRunRestarting,
  isRunTerminationUnproven,
  isUsageLimitRunFailure,
  runInterruptedMessage,
  runInterruptedTitle,
  runOutcomeMessage,
  runOutcomeTitle,
  silentRunLabel,
  isTerminalRunEntryStatus,
  incomingMessagePreview,
  justSent,
  messagePages,
  replyPlaces,
  sameValue,
  threadActivityIndicator,
  turnByline,
  turnComputer,
  turnState,
  turnTrace,
  workRows,
  traceWindow,
  turnReplyIds,
  workSummary,
  folderMonogram,
  messageAuthorName,
  noteAuthor,
  messageFoldLines,
  turnFolds,
  turnOpen,
  turnWords,
  subagentTurnModel,
  SubagentCache,
  isActiveSubagent,
  type AgentCard,
  type AgentGroup,
  type SubagentDetailEntry,
  type SubagentReader,
  type ConversationActivity as ReplyActivity,
  type ConversationActivitySelection,
  type AssignmentEntry,
  type AnsweredQuestionEntry,
  type DelegationEntry,
  type MessageEntry,
  type TranscriptGroup,
  type ReasoningEntry,
  type RunEntry,
  type ThreadActivity,
  type ToolEntry,
  type TranscriptEntry,
  type Turn,
  type TurnDeferredWork,
  type WorkEntry,
  type TraceItem,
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
  visualMessageTitle,
} from "./attachments/message-attachments.js";
import { CopyMark } from "./copy-mark.js";
import type { MarkdownProfile } from "./markdown.js";
import { readableMarkdown } from "./references/readable-markdown.js";
import { Dialog } from "./dialog.js";
import { Icon, type IconName } from "./icon.js";
import { Popover } from "./popover.js";
import { PlaceChip, ReplyPlaces } from "./surface-chips.js";
import { MessageFold } from "./message-fold.js";
import { AnsweredQuestionRow } from "./answered-question.js";
import { usePopUps } from "./pop-up.js";
import { desktopBridge } from "../desktop/desktop-bridge.js";
import { TaskMark } from "./workspace/task-mark.js";
import { observeOffscreenCssAnimation } from "../lib/visible-animation.js";
import { automationPath, useMediaQuery } from "../ui-utils.js";
import { LiveShade } from "./live-shade.js";
import { AreaLink } from "./workspace/area-link.js";
import { DelegationLine } from "./task-line.js";
import { EditedMark } from "./message-revisions.js";
import { AgentFolds, AgentGroupRow, AgentRow, AgentsLive, WorkflowRow } from "./subagent-rows.js";
import { act, failureWords } from "./use-action.js";
import { InlineFailure } from "./notice.js";

/**
 * The newest rows stay drawn wherever the reader is, so streaming and following the tail never
 * flicker: a screen's height of them, at most eight. A long report is a screen by itself, so a
 * research task holds only its last reply.
 */
const transcriptTail = { rows: 8, px: 900 } as const;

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
/** Draws the tasks one turn handed out, where they were handed out. */
type TaskRenderer = (entries: readonly AssignmentEntry[]) => ReactNode;
const TaskViews = createContext<TaskRenderer | undefined>(undefined);
/** Every browser this reader can see, which a Run's pages are looked up in. */
const TranscriptBrowserUses = createContext<readonly BrowserSessionUseSummary[]>([]);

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
  chat = false,
  log = false,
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
  onRestored,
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
  /** The conversation is a chat (`Thread.chat`): what its own Runs came to is not said in it. */
  chat?: boolean;
  /** The whole of a chat: what its own automations woke it with is a line, not a message to it. */
  log?: boolean;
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
  /** Edit has returned a local message to this conversation's draft. */
  onRestored?: () => void;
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
  /** Why the Thread's queued work has not started, from `threadStartWait`. */
  startHold?: string | null;
  /** The Thread this transcript is, so only other agents need attribution. */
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
    () =>
      groupTranscriptEntries(entries, {
        task: !conversation,
        chat,
        inputQueuePaused,
        startHold,
        assignments,
      }),
    [chat, conversation, entries, inputQueuePaused, startHold, assignments],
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
    () => ({
      shown: deliveryStatus,
      notes: deliveryNotes,
      note: noteDelivery,
      ...(onRestored ? { restored: onRestored } : {}),
    }),
    [deliveryStatus, deliveryNotes, noteDelivery, onRestored],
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
            chat,
          })
        : groups.map((group) => ({ group, key: group.key })),
    [chat, conversation, groups, live, waitingRequests, keptStop],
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
  const speakers = useMemo(() => ({ log, threadId }), [log, threadId]);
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
      if (group.kind === "turn") {
        const answerLines = (group.turn.answers ?? []).reduce(
          (total, answer) => total + lines(answer.body),
          0,
        );
        return 60 + Math.max(2, answerLines + lines(group.turn.reply?.body ?? "")) * 22;
      }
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
      // It went into a frame, a visual open over the window among them, or to another window:
      // the row is still the one being used.
      if (event.relatedTarget === null) return;
      const next = (event.relatedTarget as HTMLElement).closest<HTMLElement>(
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
  const { observeRow } = virtual;
  const observeSlot = useCallback(
    (key: string, element: HTMLElement | null) => {
      observeRow(key, element);
      if (element) slots.current.set(key, element);
      else slots.current.delete(key);
    },
    [observeRow],
  );
  // Paging across a steer can give the selected turn another key. A manual
  // choice belongs to this particular jump, independent of that key.
  const reveal = useMemo(
    () => revealMessage && { id: revealMessage.id, choice: createRef<boolean>() },
    [revealMessage],
  );
  const renderRowAt = (index: number) => {
    const { group, key } = rows[index]!;
    return (
      <TranscriptRow
        continued={places?.[index]?.continued === true}
        group={group}
        joined={places?.[index]?.joined === true}
        key={key}
        renderTask={taskView}
        reveal={reveal}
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
          <VirtualSlot key={row.key} rowKey={row.key} observeSlot={observeSlot}>
            {renderRowAt(item.index)}
          </VirtualSlot>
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

// A retained slot keeps its ref so changing the window never restarts its size observation.
function VirtualSlot({
  children,
  observeSlot,
  rowKey,
}: {
  readonly children: ReactNode;
  readonly observeSlot: (key: string, element: HTMLElement | null) => void;
  readonly rowKey: string;
}) {
  const ref = useCallback(
    (element: HTMLElement | null) => observeSlot(rowKey, element),
    [observeSlot, rowKey],
  );
  return (
    <div className="transcript__virtual-slot" ref={ref}>
      {children}
    </div>
  );
}

/* ---- A turn ---- */

interface TranscriptRowProps {
  readonly continued: boolean;
  readonly group: TranscriptGroup;
  readonly joined: boolean;
  readonly renderTask: TaskRenderer | undefined;
  readonly reveal: { readonly id: string; readonly choice: RefObject<boolean | null> } | null;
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
          {group.kind === "plugin" ? (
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
              answer={group.answer === true}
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
    sameTranscriptGroup(previous.group, next.group),
);

function AccessLines({ turn }: { turn: Turn }) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  return accessSteps(turn.work).map((entry) =>
    entry.kind === "tool" ? (
      <AccessFailure key={entry.id} client={client} threadId={threadId} tool={entry} />
    ) : (
      <SettledAccess
        key={entry.id}
        client={client}
        threadId={threadId}
        requestId={entry.requestId}
      />
    ),
  );
}

function TurnView({
  turn,
  turnKey,
  reveal,
}: {
  turn: Turn;
  turnKey: string;
  reveal: TranscriptRowProps["reveal"];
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
    // A later page can turn the apparent reply into a folded step. Reveal it
    // then, unless the reader has since chosen how to leave this turn.
    const kept = reveal.choice.current;
    if (!hiddenTarget && chosen === null && kept === null) return;
    handledReveal.current = reveal;
    if (kept !== null) setChosen(kept);
    else if (hiddenTarget) setChosen(true);
  }, [conversation, reveal, hiddenTarget, targetInWork, chosen]);
  if (
    turn.run?.compaction &&
    (turn.run.compaction.reason === "idle" || turn.run.compaction.reason === "before-send")
  )
    return <CompactionDivider run={turn.run} />;
  if (conversation) return <ConversationTurn turn={turn} turnKey={turnKey} />;
  const outcome = turn.run !== null && hasRunOutcome(turn.run);
  // The chips are the record of a turn that is done; while it works, its place is marked in the trace.
  const placesShown = !turn.continued && turnState(turn) === "settled";
  const placesUnderOutcome = placesShown && outcome && turn.reply === null;
  const places = placesShown ? <ReplySurfaces turn={turn} turnKey={turnKey} /> : null;
  // They lead the reply's own line of actions; without a last word they stand under the turn.
  const placesInReply = places !== null && !placesUnderOutcome && turn.answerId !== undefined;
  return (
    <div className="turn" data-run-id={turn.runId ?? undefined}>
      {!turn.continued && turn.run?.executionChange ? (
        <TraceLine
          icon={<Icon name="history" />}
          label={executionChangeLabel(turn.run.executionChange)}
          wrap
        />
      ) : null}
      {turn.run?.compaction ? <CompactionDivider run={turn.run} /> : null}
      {turn.run?.retry?.status === "retrying" ? <ProviderRetryNotice run={turn.run} /> : null}
      <ReplyUsed value={placesInReply ? places : null}>
        <TurnContent
          fold={
            turnFolds(turn)
              ? {
                  open,
                  onToggle: () => {
                    if (targetInWork) reveal.choice.current = !open;
                    setChosen(!open);
                  },
                }
              : undefined
          }
          turn={turn}
          reveal={reveal?.id ?? null}
          live={live}
        />
      </ReplyUsed>
      <AccessLines turn={turn} />
      {placesInReply || placesUnderOutcome ? null : places}
      {renderTask?.(turn.assignments)}
      {turn.run && outcome ? <RunOutcome run={turn.run} /> : null}
      {placesUnderOutcome ? places : null}
    </div>
  );
}

function AgentByline({ agent }: { agent: NonNullable<ReturnType<typeof assistantByline>> }) {
  const reader = useContext(TranscriptHostClientContext);
  return (
    <span className="msg--assistant__author">
      {reader ? (
        <BylineTaskMark reader={reader} threadId={agent.threadId} />
      ) : (
        <TaskMark size={16} mark={taskMark({ icon: null })} />
      )}
      <span>{agent.displayName}</span>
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

/**
 * The status stays above the reply and opens the steps in place.
 * On the reader's Mac the line says where the agent is instead, with the Stop.
 */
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
  // The timer stays steady. Only the current activity row animates.
  // On the reader's Mac the line says where the agent is, and still opens its steps.
  const toggle = onToggle ? { onToggle, open: open === true } : null;
  if (now) return <ComputerUseLine key={now.session.sessionId} now={now} toggle={toggle} />;
  if (kept) return <KeptComputerStopLine key={kept.sessionId} stop={kept} toggle={toggle} />;
  if (summary.state === "waiting" && requestShown && !onToggle) return null;
  const restarting = summary.state === "live" && isRunRestarting(turn.run);
  const ticking = !restarting && summary.since !== undefined && connected;
  // The line sits in the transcript's live region: the ticking words are only seen, and a screen
  // reader hears "Working" once rather than each second.
  const head = (
    <>
      <span aria-hidden={ticking || undefined} className="work__label">
        {restarting ? (
          "Restarting"
        ) : ticking ? (
          <>
            {summary.label} · <Elapsed live since={summary.since!} />
          </>
        ) : (
          summary.label
        )}
      </span>
      {ticking ? <span className="visually-hidden">{summary.label}</span> : null}
    </>
  );
  const className = onToggle && open ? "work work--open" : "work";
  return (
    <div aria-label="Agent status" className={className}>
      {onToggle ? (
        <button
          aria-expanded={open}
          className="work__head work__toggle"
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
 * One turn of a conversation. Opensteer's reply is its message, after what a
 * chat said on the way, and until there is one something holds its place:
 * Opensteer typing, or its work on the reader's Mac with the Stop for it. What
 * the turn did on the way is its Activity, opened from the typing or the
 * reply's menu, so the conversation reads as what was said.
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
    turn.run !== null && (view.unprompted ? turn.run.status === "failed" : hasRunOutcome(turn.run));
  const settled = turnState(turn) === "settled";
  // A Run that ended without a reply, stopped or failed, keeps its places under how it ended.
  const placesUnderOutcome = settled && outcome && view.reply === null;
  const tasks = renderTask === undefined ? [] : turn.assignments;
  const agents = useTurnAgents(turn, false);
  const helpers = agents?.rows.filter(
    (row) => row.kind === "workflow" || (row.kind === "agents" && row.group.noun === "subagent"),
  );
  const openActivity = useContext(OpenActivity);
  const said = view.reply ? [...view.answers, view.reply] : view.answers;
  // Words arrive only if their typing was on screen: those already there when
  // the Thread opened, or that scrolling brought back, just stand there.
  const typed = useRef(false);
  if (composing) typed.current = true;
  const [stood] = useState(() => new Set(said.map(({ id }) => id)));
  // The conversation leaves out a turn with nothing of its own to show
  // (`conversationRows`). One can still come to nothing here for what
  // only this screen knows: a Mac session it is not shown, or tasks it has no
  // card for.
  if (
    !turn.run?.compaction &&
    !turn.run?.executionChange &&
    turn.run?.retry?.status !== "retrying" &&
    !now &&
    !kept &&
    !composing &&
    !startHold &&
    said.length === 0 &&
    !outcome &&
    tasks.length === 0 &&
    !helpers?.length
  )
    return null;
  return (
    <div className="turn turn--conversation">
      {!turn.continued && turn.run?.executionChange ? (
        <TraceLine
          icon={<Icon name="history" />}
          label={executionChangeLabel(turn.run.executionChange)}
          wrap
        />
      ) : null}
      {turn.run?.compaction ? <CompactionDivider run={turn.run} /> : null}
      {turn.run?.retry?.status === "retrying" ? <ProviderRetryNotice run={turn.run} /> : null}
      {now ? (
        <ComputerUseLine key={now.session.sessionId} now={now} />
      ) : kept ? (
        <KeptComputerStopLine key={kept.sessionId} stop={kept} />
      ) : null}
      {composing && isRunRestarting(turn.run) ? (
        <TurnNotice icon="reload" title="Restarting" />
      ) : null}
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
      {said.map((message) => (
        <ReplyBubble
          arrived={typed.current && !stood.has(message.id)}
          run={settled && message === view.reply ? turn.run : null}
          key={message.id}
          message={message}
          turnKey={message === view.reply ? turnKey : null}
        />
      ))}
      {view.reply ? null : composing ? (
        <Typing turnKey={turnKey} />
      ) : startHold !== null ? (
        <WorkingIndicator label={startHold} />
      ) : null}
      <AccessLines turn={turn} />
      {view.reply && settled && !placesUnderOutcome ? (
        <ReplySurfaces turn={turn} turnKey={turnKey} />
      ) : null}
      {tasks.length > 0 ? renderTask?.(tasks) : null}
      {turn.run && outcome ? (
        turn.run.status === "completed" && turn.run.replyMessageId === null ? (
          <div className="work">
            <button
              className="work__head work__toggle"
              onClick={(event) => openActivity?.(turnKey, event.currentTarget)}
              type="button"
            >
              <span className="work__label">{silentRunLabel(turn.run)}</span>
              <span aria-hidden className="work__chevron">
                <Icon name="chevron-right" />
              </span>
            </button>
          </div>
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
  const places = useTabRead(
    useContext(TranscriptBrowsers),
    useCallback((tabs: TranscriptTabSource) => replyPlaces(whole, uses, tabs), [uses, whole]),
    sameValue,
  );
  return <ReplyPlaces places={places} />;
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
 * block of code on its own. Every bubble copies what it holds; More
 * stands beside the last.
 */
function ReplyBubble({
  arrived = false,
  run,
  message: preview,
  turnKey = null,
}: {
  /** It replaced its typing on this screen, so it arrives rather than just stands there. */
  arrived?: boolean;
  run?: RunEntry | null;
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
  const visualTitle = visualMessageTitle(client, message);
  const words = visualTitle === null ? message.body : "";
  const parts = useMemo(() => replyParts(words), [words]);
  // More stays in view while what it opened is open.
  const holding = menuOpen || activityPanelId !== null;
  const className = ["reply", arrived ? "reply--arrived" : "", holding ? "reply--menu" : ""]
    .filter(Boolean)
    .join(" ");
  const { source, onFork } = useReplyHistory(message, run);
  const more = (
    <>
      {onFork ? <ForkMark run={onFork} /> : null}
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
    </>
  );
  return (
    <TranscriptRunContext.Provider value={message.runId ?? null}>
      <div className={className} data-message-id={message.id}>
        {parts.map((part, index) => (
          <ReplyBubblePart
            key={index}
            more={index === parts.length - 1 ? more : null}
            only={parts.length === 1}
            part={part}
            streaming={message.streaming === true && index === parts.length - 1}
          />
        ))}
        <MessagePages pages={message.pages ?? []} />
        <MessagePlaces places={message.places ?? []} />
        <MessageAttachments attachments={message.attachments ?? []} visualTitle={visualTitle} />
        {parts.length === 0 ? <div className="reply__marks">{more}</div> : null}
        {source ? <ForkSource source={source} /> : null}
      </div>
    </TranscriptRunContext.Provider>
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
  const label = part.kind === "code" ? "Copy code" : "Copy message";
  return (
    <div className="reply__line" data-kept={part.kind !== "prose" || undefined}>
      <div
        className={[
          "reply__bubble",
          part.kind === "code" ? "reply__bubble--code" : "",
          part.kind === "prose" && part.wide ? "reply__bubble--wide" : "",
          more === null ? "" : "reply__bubble--tail",
        ]
          .filter(Boolean)
          .join(" ")}
      >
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
      </div>
      <div className="reply__marks">
        <CopyMark label={only ? "Copy message" : label} text={part.text} />
        {more}
      </div>
    </div>
  );
}

function ForkMark({ run }: { run: () => void }) {
  return (
    <button
      aria-label="Fork from here"
      title="Fork from here"
      className="mark"
      type="button"
      onClick={run}
    >
      <Icon name="fork" />
    </button>
  );
}
function ForkSource({ source }: { source: { title: string; open: () => void } }) {
  return (
    <button className="mark mark--words" onClick={source.open} type="button">
      Forked from {source.title}
    </button>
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
  const popUps = usePopUps();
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
                  ? popUps.done("Reply copied")
                  : popUps.failed("Copy was blocked. Select the text to copy it."),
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
    <span aria-hidden className="typing__dots" ref={observeOffscreenCssAnimation}>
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
 * anywhere.
 */
export const ConversationActivity = memo(function ConversationActivity({
  anchor,
  chat = false,
  browserSessions = noTabs,
  browserUses = noBrowserUses,
  earlier,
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
  /** See `AgentTranscript`'s `chat`. */
  chat?: boolean;
  browserSessions?: TranscriptTabSource;
  browserUses?: readonly BrowserSessionUseSummary[];
  earlier?: React.ReactNode;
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
  const speakers = useMemo(() => ({ log: false, threadId }), [threadId]);
  // Its own record of what the reader opened, so a step scrolled out of a long list stays open.
  const disclosures = useMemo(() => new Map<string, boolean>(), [threadId]);
  const titleId = useId();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const groups = useMemo(
    () => groupTranscriptEntries(entries, { chat, inputQueuePaused }),
    [chat, entries, inputQueuePaused],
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
            <TranscriptDisclosures value={disclosures}>
              <TranscriptHostClientContext value={hostClient}>
                <Speakers value={speakers}>
                  <TranscriptBrowserUses value={browserUses}>
                    <TranscriptBrowsers value={browserSessions}>
                      <div className="activity__body" ref={bodyRef}>
                        {earlier}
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
            </TranscriptDisclosures>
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
  /** Conversation activity already has its own heading. */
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
  const agent = status ? turnByline(turn, threadId) : null;
  const byline = agent ? <AgentByline agent={agent} /> : null;
  // A note keeps its row's key folded or not, so opening the steps never redraws it.
  // Folded, live helpers stand under the status line instead of after the words,
  // and the trace is the last word alone: no work under way, no tail.
  const items = useMemo(() => {
    if (folded)
      return turnTrace(
        workRows(
          turnWords(turn).filter((entry) => entry.kind !== "node"),
          { active },
        ),
        null,
      );
    return turnTrace(workRows(entries ?? turn.work, { active }), turn);
  }, [active, entries, folded, turn]);
  const agents = useTurnAgents(turn, folded);
  const replyIds = useMemo(
    () => (status && !active ? turnReplyIds(turn) : undefined),
    [active, status, turn],
  );
  const trace = traceWindow(items, {
    showAll: folded || showAll,
    keep: reveal,
    replyIds,
  });
  const line =
    summary === null ? null : (
      <WorkStatus
        summary={summary}
        turn={turn}
        {...(fold ? { onToggle: fold.onToggle, open: fold.open } : {})}
      />
    );
  const drawn = new Set<string>();
  return (
    <div className="turn__content">
      {active ? null : byline}
      {active && byline ? (
        <div className="turn__speaker">
          {byline}
          {line}
        </div>
      ) : (
        line
      )}
      {folded && agents?.keptOutside ? <AgentGroupRow group={agents.keptOutside} /> : null}
      {!folded && deferred.loading ? (
        <div className="trace__earlier" role="status">
          Loading steps…
        </div>
      ) : !folded && deferred.error ? (
        <button className="trace__earlier" type="button" onClick={deferred.retry}>
          Couldn’t load steps · Try again
        </button>
      ) : null}
      {trace.hidden > 0 ? (
        <button className="trace__earlier" type="button" onClick={() => setShowAll(true)}>
          Show earlier work
        </button>
      ) : null}
      {trace.items.map((item) => {
        if (item.kind !== "row") {
          return <TraceItemView active={active} item={item} key={item.key} reveal={reveal} />;
        }
        const { row } = item;
        if (row.kind === "note") {
          return (
            <Reply
              copyable={status && !active && row.entry.id === turn.answerId}
              run={turn.run}
              key={row.key}
              message={row.entry}
              streaming={live && row.entry.streaming === true}
            />
          );
        }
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
        return <TraceRow active={active} key={row.key} row={row} />;
      })}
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

/** A stretch of a subagent's work, or what stands between stretches: its words, or a card. */
type SubagentPart =
  | { readonly kind: "trace"; readonly items: readonly TraceItem[] }
  | {
      readonly kind: "entry";
      readonly entry: Extract<SubagentDetailEntry, { kind: "agent" | "message" }>;
    };

/**
 * A subagent's own steps, read-only, drawn as a turn draws its own: what it
 * said, its stretches of work grouped the same way, the work under way at the
 * end, and the subagents it started, as cards. Its words and its cards are
 * not a turn's, so each stretch between them is traced on its own, and only
 * the last can be live. With no steps yet it draws nothing.
 */
export function SubagentSteps({
  active,
  entries,
  live,
  scope,
}: {
  /** It is still at work, so its last stretch is the work under way. */
  active: boolean;
  entries: readonly SubagentDetailEntry[];
  live: boolean;
  scope?: TranscriptTextScope | undefined;
}) {
  // Its own record of what the reader opened, so a step scrolled out of a long list stays open.
  const disclosures = useMemo(() => new Map<string, boolean>(), [scope?.nodeId]);
  const parts = useMemo(() => {
    const drawn: SubagentPart[] = [];
    // Nothing yet: the pane's own progress line says what it is doing.
    if (entries.length === 0) return drawn;
    let stretch: (ReasoningEntry | ToolEntry)[] = [];
    const flush = (trailing: boolean) => {
      // Only the end of the trace is the work under way, or what it is waiting on: its cards still running.
      const items = turnTrace(workRows(stretch, { active }), null, {
        active: trailing && active,
        waitingOn: trailing
          ? entries.filter((entry) => entry.kind === "agent" && isActiveSubagent(entry.card)).length
          : 0,
      });
      if (items.length > 0) drawn.push({ kind: "trace", items });
      stretch = [];
    };
    for (const entry of entries) {
      if (entry.kind === "tool" || entry.kind === "reasoning") stretch.push(entry);
      else {
        flush(false);
        drawn.push({ kind: "entry", entry });
      }
    }
    flush(true);
    return drawn;
  }, [active, entries]);
  if (parts.length === 0) return null;
  return (
    <TranscriptDisclosures value={disclosures}>
      <TranscriptLive value={live}>
        <AgentsLive value={live}>
          <AgentFolds>
            <TraceTextScope value={scope}>
              <div className="turn__content">
                {parts.map((part, index) =>
                  part.kind === "trace" ? (
                    // A stretch keeps its first row's key as it grows, so its rows are never redrawn.
                    <Fragment key={`trace:${part.items[0]?.key ?? index}`}>
                      {part.items.map((item) => (
                        <TraceItemView active={active} item={item} key={item.key} reveal={null} />
                      ))}
                    </Fragment>
                  ) : part.entry.kind === "message" ? (
                    <SubagentMessage key={part.entry.id} entry={part.entry} scope={scope} />
                  ) : (
                    <AgentRow card={part.entry.card} key={part.entry.card.key} noun />
                  ),
                )}
              </div>
            </TraceTextScope>
          </AgentFolds>
        </AgentsLive>
      </TranscriptLive>
    </TranscriptDisclosures>
  );
}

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

/* ---- Messages ---- */

/** What the turn used, for its last word to lead its line of actions with. */
const ReplyUsed = createContext<ReactNode>(null);

function Reply({
  copyable = false,
  run,
  message: preview,
  streaming: wasStreaming,
}: {
  copyable?: boolean;
  run?: RunEntry | null;
  message: MessageEntry;
  streaming: boolean;
}) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const message = useTranscriptMessage(client, threadId, preview, true);
  const streaming = wasStreaming || message.streaming === true;
  const visualTitle = visualMessageTitle(client, message);
  const used = useContext(ReplyUsed);
  const { source, withFiles, onFork } = useReplyHistory(message, run);
  // The last line of a trace can be a progress note, even after the Run stops.
  const traceFork = message.runId === null || withFiles ? onFork : undefined;
  const words = visualTitle === null && message.body.trim() !== "";
  return (
    <TranscriptRunContext.Provider value={message.runId ?? null}>
      <div aria-busy={streaming} className="msg--assistant__body" data-message-id={message.id}>
        {message.body && visualTitle === null ? (
          <Suspense
            fallback={<p className="md-prose md-prose--plain">{readableMarkdown(message.body)}</p>}
          >
            <Markdown streaming={streaming} text={message.body} />
          </Suspense>
        ) : null}
        {streaming ? (
          <span aria-hidden className="stream-caret" ref={observeOffscreenCssAnimation} />
        ) : null}
        <MessagePages pages={message.pages ?? []} />
        <MessagePlaces places={message.places ?? []} />
        <MessageAttachments attachments={message.attachments ?? []} visualTitle={visualTitle} />
        {copyable && !streaming && (words || used !== null || traceFork) ? (
          <div className="msg--assistant__marks">
            {used}
            {words ? <CopyMark label="Copy reply" text={message.body} /> : null}
            {traceFork ? <ForkMark run={traceFork} /> : null}
          </div>
        ) : null}
        {source ? <ForkSource source={source} /> : null}
      </div>
    </TranscriptRunContext.Provider>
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
  answer,
  message,
  reveal,
  joinedRun = false,
  onOpenChange,
  queued = false,
  viewerUserId,
}: {
  message: MessageEntry;
  reveal: { readonly id: string } | null;
  answer?: boolean;
  /** Hears whether another's message is unfolded on screen, whole. */
  onOpenChange?: ((open: boolean) => void) | undefined;
  /** It joined the turn under way, which a task says because the person chose to. */
  joinedRun?: boolean;
  queued?: boolean;
  viewerUserId: string | null;
}) {
  const conversation = useContext(ConversationMode);
  const { log, threadId } = useContext(Speakers);
  if (message.messageKind === "assistant") {
    const agent = assistantByline(message.author, threadId);
    return conversation ? (
      <div className="turn turn--conversation">
        <ReplyBubble message={message} />
      </div>
    ) : (
      <div className="turn">
        {agent ? <AgentByline agent={agent} /> : null}
        <Reply
          copyable={answer ?? !message.direct}
          message={message}
          streaming={message.streaming === true}
        />
      </div>
    );
  }

  const noted = noteAuthor(message, log);
  if (noted) return <MessageNote author={noted} message={message} reveal={reveal} />;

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
  /** Hears that a message's words are back in the draft it was written in. */
  readonly restored?: (key: string) => void;
} | null>(null);

/** New tasks this device still holds, each drawn as the message its task will open with. */
export function HeldStarts({
  client,
  entries,
  onRestored,
  viewerUserId,
}: {
  readonly client: HostClient;
  readonly entries: readonly MessageEntry[];
  readonly onRestored: (key: string) => void;
  readonly viewerUserId: string;
}) {
  const [notes, setNotes] = useState<ReadonlyMap<string, string>>(new Map());
  const feedback = {
    note: (key: string, words: string | null) =>
      setNotes((held) => {
        const next = new Map(held);
        if (words === null) next.delete(key);
        else next.set(key, words);
        return next;
      }),
    notes,
    restored: onRestored,
    shown: new Set(entries.map((entry) => entry.id)),
  };
  if (entries.length === 0) return null;
  return (
    <DeliveryFeedback value={feedback}>
      <TranscriptHostClientContext value={client}>
        <section aria-label="Starting" className="tasks-home__starts">
          {entries.map((entry) => (
            <TranscriptMessage
              key={entry.id}
              message={entry}
              reveal={null}
              viewerUserId={viewerUserId}
            />
          ))}
        </section>
      </TranscriptHostClientContext>
    </DeliveryFeedback>
  );
}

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
  // A waiting preview has no transcript body to expand until its turn.
  const clippedQueue =
    (queued || previewMessage.queuePending) &&
    !previewMessage.itemId &&
    previewMessage.previewTruncated;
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
  const popUps = usePopUps();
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
              popUps.done(
                presentClientIssue({
                  code: "message-removed-locally",
                  ...(computer ? { name: computer } : {}),
                }).title,
              );
            return;
          }
          const takenBack = action === "edit" ? await outbox.restoreDraft(sendKey) : null;
          if (takenBack === "restored") deliveryFeedback?.restored?.(sendKey);
          words =
            takenBack !== null
              ? presentMessageTakeBack(takenBack)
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
  const history = useMessageHistory(message);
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
  if (history && !queued)
    waitingMarks.push(
      <button
        aria-label="Edit from here"
        className="mark"
        key="rewind"
        onClick={() => history.edit(message)}
        title="Edit from here"
        type="button"
      >
        <Icon name="pencil" />
      </button>,
    );
  const fork = queued ? null : history?.fork;
  if (fork)
    waitingMarks.push(
      <button
        aria-label="Fork from here"
        className="mark"
        key="fork"
        onClick={() => fork(message.id)}
        title="Fork from here"
        type="button"
      >
        <Icon name="fork" />
      </button>,
    );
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
          <div className={arrived ? "msg--user-line msg--user-line--arrived" : "msg--user-line"}>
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
                {clippedQueue ? null : <CopyMark label="Copy message" text={message.body} />}
              </div>
            )}
            <div className="msg--user">
              <MessageFold
                lines={messageFoldLines(message, viewerUserId)}
                more={!clippedQueue && previewMessage.previewTruncated === true}
                onOpenChange={setOpen}
                open={open}
              >
                <PersonWords text={clippedQueue ? `${message.body}…` : message.body} />
              </MessageFold>
            </div>
          </div>
        ) : null}
        {note ? (
          <ActionLine line={{ key: sendKey, tone: "danger", text: note }} />
        ) : takeBack.line ? (
          <ActionLine line={takeBack.line} />
        ) : null}
        {message.delivery ? <InlineFailure>{message.delivery.reason}</InlineFailure> : null}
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
  const places = useTabRead(
    useContext(TranscriptBrowsers),
    useCallback((tabs: TranscriptTabSource) => messagePages(pages, tabs), [pages]),
    sameValue,
  );
  return (
    <div aria-label="Pages included" className="msg--user__pages" role="group">
      {pages.map((part, index) => (
        <PlaceChip key={`${part.sessionId}:${part.tabId}`} place={places[index]!} />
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
      {places.map((part) => {
        const key =
          part.type === "phone"
            ? `phone:${part.machineId}:${part.display}`
            : `app:${part.machineId}:${part.app.bundleId}`;
        return (
          <PlaceChip
            key={key}
            naming
            place={{
              destination: null,
              icon:
                part.type === "phone"
                  ? { kind: "phone" }
                  : {
                      bundleId: part.app.bundleId,
                      kind: "app",
                      machineId: part.machineId,
                      name: part.name,
                    },
              key,
              site: null,
              title: part.name,
            }}
          />
        );
      })}
    </div>
  );
}

type UpdateAuthor = Exclude<MessageEntry["author"], { kind: "human" }>;

/** What has a `noteAuthor`: one line naming who it is from, opening in place to what was said. */
function MessageNote({
  author,
  message: previewMessage,
  reveal,
}: {
  author: UpdateAuthor;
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
  const { glyph, href, name } = updateSource(author);
  const action = incomingMessageAction(message);
  return (
    <div className="update-line" data-message-id={message.id}>
      <div className="update-line__head">
        <Icon className="update-line__glyph" name={glyph} />
        {href === null ? (
          <span className="update-line__source">{name}</span>
        ) : (
          <AreaLink className="update-line__source" to={href}>
            {name}
          </AreaLink>
        )}
        <button
          aria-controls={open ? bodyId : undefined}
          aria-expanded={open}
          aria-label={
            action === null
              ? `What it was sent at ${formatClockTime(message.createdAt)}`
              : undefined
          }
          className="update-line__toggle"
          onClick={() => setOpen(!open)}
          type="button"
        >
          {action}
          <time dateTime={message.createdAt}>{formatClockTime(message.createdAt)}</time>
          <Icon name={open ? "chevron-down" : "chevron-right"} />
        </button>
      </div>
      {message.delivery ? <InlineFailure>{message.delivery.reason}</InlineFailure> : null}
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
      {message.delivery ? <InlineFailure>{message.delivery.reason}</InlineFailure> : null}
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

/**
 * A line under a turn that says what happened to its Run, in one shape for
 * every outcome: a glyph in the trace's slot, what happened, then what it
 * means or what can be done. Only a failed Run is set apart.
 */
function TurnNotice({
  children,
  icon,
  role,
  title,
  tone = "quiet",
}: {
  children?: ReactNode;
  icon: IconName | ReactNode;
  role?: "alert" | "status";
  title: ReactNode;
  tone?: "failed" | "quiet";
}) {
  return (
    <div
      className={tone === "failed" ? "turn-notice turn-notice--failed" : "turn-notice"}
      role={role}
    >
      <span aria-hidden className="turn-notice__icon">
        {typeof icon === "string" ? <Icon name={icon as IconName} /> : icon}
      </span>
      <div className="turn-notice__body">
        <span className="turn-notice__title">{title}</span>
        {children}
      </div>
    </div>
  );
}

/** The limit the Thread waits on, where it stopped the work: when it resets, and what can be done. */
function UsageLimitOutcome({ limit }: { limit: ActiveUsageLimit }) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const { driverKind, timing, title } = limit.model;
  const steps = useUsageLimitSteps({ client, copy: copyText, limit, threadId });
  return (
    <TurnNotice
      icon={driverKind ? <EngineMark driverKind={driverKind} /> : "clock"}
      role="status"
      title={
        <>
          <span className="turn-notice__subject">{title}</span>
          {timing ? ` · ${timing}` : null}
        </>
      }
    >
      {steps.detail ? <p className="turn-notice__message">{steps.detail}</p> : null}
      {steps.actions.length > 0 ? (
        <div className="turn-notice__actions">
          {steps.actions.map(({ disabled, kind, label, primary }) => {
            const className = primary ? "btn btn--small" : "btn btn--small btn--ghost";
            return kind === "manage-usage" ? (
              <ExternalLink className={className} href={CHATGPT_USAGE_URL} key={kind}>
                {label}
                <Icon name="external-link" />
              </ExternalLink>
            ) : (
              <button
                aria-disabled={steps.busy || undefined}
                className={className}
                disabled={disabled}
                key={kind}
                type="button"
                onClick={() => void steps.take(kind)}
              >
                {label}
              </button>
            );
          })}
        </div>
      ) : null}
      {steps.error ? <InlineFailure>{steps.error}</InlineFailure> : null}
    </TurnNotice>
  );
}

function CloudDiskHelp({ run }: { run: RunEntry }) {
  const { threadId } = useContext(Speakers);
  const settings = useCloudDiskSettings(useContext(TranscriptHostClientContext), threadId, run);
  const popUps = usePopUps();
  return (
    <div className="turn-notice__actions">
      {settings && (
        <Link className="btn btn--small btn--ghost" to="/settings/account/cloud-computer">
          Cloud Computer settings
        </Link>
      )}
      {desktopBridge() ? (
        <button
          className="btn btn--small btn--ghost"
          type="button"
          onClick={() => {
            void copyText(supportEmail).then((copied) => {
              popUps.show(
                "copy-disk-support",
                copied
                  ? { title: "Support address copied" }
                  : {
                      tone: "failed",
                      title: "Copy was blocked. Select the address in the message to copy it.",
                    },
              );
            });
          }}
        >
          Copy support address
        </button>
      ) : (
        <a className="btn btn--small btn--ghost" href={`mailto:${supportEmail}`}>
          Email support
        </a>
      )}
    </div>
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
  const activeLimit = useContext(ActiveUsageLimitContext);
  const [rechecking, setRechecking] = useState(false);
  const [recheckNote, setRecheckNote] = useState<string | null>(null);
  if (run.status === "failed") {
    const usageLimit = isUsageLimitRunFailure(run);
    if (usageLimit && activeLimit?.model.runId === (run.runId ?? run.id))
      return <UsageLimitOutcome limit={activeLimit} />;
    const message = runOutcomeMessage(run);
    const unproven = isRunTerminationUnproven(run);
    const quiet = usageLimit || unproven;
    return (
      <TurnNotice
        icon={usageLimit ? "clock" : unproven ? "stop" : "alert-circle"}
        role={quiet ? "status" : "alert"}
        title={runOutcomeTitle(run, { conversation })}
        tone={quiet ? "quiet" : "failed"}
      >
        {message ? <p className="turn-notice__message">{message}</p> : null}
        {run.error?.code === cloudComputerDiskFullCode && message === cloudComputerDiskWasFull ? (
          <CloudDiskHelp run={run} />
        ) : null}
        {unproven && client && threadId ? (
          <div className="turn-notice__actions">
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
              {rechecking ? "Checking…" : "Try again"}
            </button>
            {recheckNote ? <p className="action-note">{recheckNote}</p> : null}
          </div>
        ) : null}
        {run.error?.retryable && !unproven && !usageLimit ? (
          <p className="action-note">This looks temporary — sending again may work.</p>
        ) : null}
      </TurnNotice>
    );
  }
  if (run.status === "interrupted") {
    const retired = isRunEngineRetired(run);
    const message = runInterruptedMessage(run);
    if (retired && message) {
      return (
        <TurnNotice icon="stop" role="status" title={runInterruptedTitle(run, { conversation })}>
          <p className="turn-notice__message">{message}</p>
        </TurnNotice>
      );
    }
    const confirmedLabel = run.stopConfirmedAt
      ? ` Confirmed stopped at ${new Date(run.stopConfirmedAt).toLocaleTimeString([], {
          hour: "numeric",
          minute: "2-digit",
        })}.`
      : "";
    return (
      <TurnNotice
        icon="stop"
        title={`${runInterruptedTitle(run, { conversation })}${confirmedLabel}`}
      />
    );
  }
  return null;
}

/** A Thread at work before its Run has reported anything, on the status line's row. */
function WorkingIndicator({ label }: { label: string }) {
  const live = useContext(TranscriptLive);
  return (
    <div className={live ? "work work--live" : "work"} role="status">
      <div className="work__head">
        <span className="work__label">
          {label}
          {live ? <LiveShade /> : null}
        </span>
      </div>
    </div>
  );
}

/**
 * Where the Run summarized the conversation so far to keep going: a line that
 * opens, as every line of the trace does, to say what that means.
 */
function CompactionDivider({ run }: { run: RunEntry }) {
  const live = useContext(TranscriptLive);
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const [open, setOpen] = usePersistentDisclosure(`compaction:${run.runId ?? run.id}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!run.compaction) return null;
  const running = run.compaction.status === "running";
  return (
    <div className="turn-compaction" role="status">
      <TraceLine
        icon={<Icon name="shrink" />}
        label={compactionLabel(run.compaction)}
        live={live && running}
        onToggle={() => setOpen(!open)}
        open={open}
      >
        {open ? (
          <p className="trace-line__body turn-notice__message">{compactionDisclosure}</p>
        ) : null}
      </TraceLine>
      {running && client && threadId ? (
        <button
          className="btn btn--small btn--ghost"
          disabled={busy}
          type="button"
          onClick={() => {
            setBusy(true);
            setError(null);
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
    <TurnNotice icon="reload" role="status" title={providerRetryLabel(retry)}>
      <p className="turn-notice__message">{providerRetryDetail(retry)}</p>
      {active && client && threadId ? (
        <div className="turn-notice__actions">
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
          {error ? <span role="alert">{error}</span> : null}
        </div>
      ) : null}
    </TurnNotice>
  );
}
