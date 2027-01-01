import { mainComputerNotice } from "@opensteer/client/computers";
import {
  TaskHistoryContext,
  forkNotice,
  useTaskHistory,
  rewindQuestion,
  rewindDescription,
} from "@opensteer/client/react";
import {
  ActiveUsageLimitContext,
  useHostSelector,
  useSyncingPlaceholder,
  useThreadHistory,
  useThreadRow,
  useThreadScope,
  useTabSource,
  useThreadTranscript,
  useUsageLimitRecovery,
  useTaskExecution,
} from "@opensteer/client/react";
import { CompanyHeldNotice } from "./company/company-lazy.js";
import { ContinueOnMainNotice } from "./continue-on-main-notice.js";
import { MainComputerHeldNotice } from "./devices/main-computer-card.js";
import { useClientConnection, useOutboxTranscript, useTaskStart } from "@opensteer/client/react";
import {
  chatRecipient,
  chatLeavesOut,
  hostMessageOutbox,
  managerWords,
  splitLocalMessages,
  startHeldBack,
  startingThread,
} from "@opensteer/client/host";
import { useThreadStartHold, useThreadVisits, useWakeForPerson } from "@opensteer/client/react";
import type { PasswordsSetupOffer } from "@opensteer/client/host";
import { readTail, type TailReading } from "@opensteer/shared/tailFollow";
import {
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { placeContentLabel, taskComputerRemovedSentence, type Request } from "@opensteer/core";
import {
  type AssignmentEntry,
  type ConversationActivitySelection,
  canRespondToRequests,
  conversationActivityTurn,
  conversationTurnRevealing,
  executionComputerForEnvironment,
  groupTranscriptEntries,
  incomingTranscriptMessages,
  observedPosition,
  placementAccountTitle,
  removedDeviceForEnvironment,
  removedDeviceLabel,
  showTaskComputerLabel,
  taskComputerRemoved,
  type ExecutionComputer,
  applyTaskExecution,
  lastOwnMessage,
  pickedOtherReadyAi,
  placementForSelection,
  quietReturn,
  readsAsConversation,
  resumeTaskExecution,
  taskWorkView,
  threadActivity,
  threadComposerPlaceholder,
  threadResume,
  sameThreadStartWait,
  threadStartWait,
  wakesForTask,
  threadStartsRunForMessage,
  threadStopTarget,
  taskOriginEndedMessage,
  taskWaitingReason,
  usageLimitAlternative,
  usageLimitRecoverySelection,
  visibleTranscript,
  withoutOwnAssignment,
  workerAssignment,
  assignmentPresentation,
  blockingDetail,
  conversationName,
  messageAuthorName,
  type EnvironmentStatus,
  type ExecutionSelection,
  type MessageEntry,
  type ThreadPlacementOption,
  type ThreadSummary,
  type HostClient,
  type HostSnapshot,
  type TranscriptEntry,
} from "@opensteer/client/host";
import { computerUseNowSummary, threadComputerUseNow } from "@opensteer/client/integrations";
import { useRunPage, useThreadInputQueue, useWaitingInputs } from "@opensteer/client/react";
import { fromLivePage, useMediaQuery, usePageVisible, useWindowInForeground } from "../ui-utils.js";
import { AgentTranscript, ConversationActivity } from "./agent-activity.js";
import { useShell, type ShellContext } from "./app-shell.js";
import { ExecutionControls, useModelPickerActions } from "./execution-controls.js";
import { RunningNow } from "./running-now.js";
import { TaskListCard } from "./task-list-card.js";
import { SubagentPane } from "./subagent-pane.js";
import {
  AgentEngine,
  AgentsLive,
  TaskRows,
  rememberAgentRow,
  returnToAgentRow,
} from "./subagent-rows.js";
import { BesideSlot } from "./workspace/workspace-layout.js";
import { UsageNotice } from "./usage-notice.js";
import { CloudFirstNotices } from "./cloud-first-notices.js";
import { PasswordsSuggestion } from "./passwords-suggestion.js";
import { EarlierMessages } from "./earlier-button.js";
import { Icon } from "./icon.js";
import type { ComposerQuote } from "./composer.js";
import {
  composerDraftKeyFor,
  composerDrafts,
  managerDraftId,
  useDraftPick,
} from "./composer-drafts.js";
import { InputSurface, RequestStack, focusOpenRequest, useRequestDock } from "./input-surface.js";
import { useVoiceOn } from "@opensteer/client/react";
import { voiceAccountEligible, voiceHistoryMode } from "@opensteer/client/voice";
import { VoiceStart } from "./voice.js";
import { WaitingInputs } from "./waiting-inputs.js";
import { setThreadReading } from "./thread-reading.js";
import { centerFindPassage, ThreadFind } from "./thread-find.js";
import {
  anchorCorrection,
  readingAnchor,
  restoreTarget,
  type ReadingAnchor,
} from "./reading-position.js";
import { BrandMark } from "./brand.js";
import { useVisualViewportKeyboardInset } from "./visual-viewport-keyboard.js";
import { ConversationHeader } from "./workspace/conversation-header.js";
import { destinationPlaceKey, focusedRequest, messageChoice } from "./workspace/navigation.js";
import { meteredConnection, RunPage, useRoom, useTypingHere } from "./workspace/run-page.js";
import { RunPlacePictureScope, useDisplayDecoding } from "./workspace/run-place-picture.js";
import { LivePlace, useRunPlaceView } from "./workspace/viewfinder.js";
import { useConversationShown, useWorkspace } from "./workspace/workspace-context.js";
import { SheetHandle } from "./workspace/sheet-handle.js";
import { ContactAvatar, TaskMark } from "./workspace/task-mark.js";
import { useTaskMark, useTaskStanding } from "./workspace/task-directory.js";
import { PersonalReferences } from "./references/reference-scope.js";
import { Unavailable } from "./references/unavailable.js";
import { useConnectionGate, useConnectionLive } from "./connection-shell.js";
import { Gated } from "./connection-gate.js";
import { notFound, useLinkedRequest } from "./references/linked-request.js";
import {
  clientIssue,
  feedbackActions,
  presentClientIssue,
  type FailureWords,
} from "@opensteer/client/feedback";
import { usePopUps } from "./pop-up.js";
import { ComposerNotice, ComposerNotices, ComposerNoticeSlot } from "./composer-notices.js";

export function ThreadRoute() {
  const { threadId } = useParams();
  return <ThreadSurface threadId={threadId ?? null} />;
}

/**
 * One task, wherever it is reached from: a row, a link, Voice. The shell here is the stable
 * projection; this task's row and lookup, which it leaves out, are read live and for this task.
 */
export function ThreadSurface({ threadId }: { readonly threadId: string | null }) {
  const {
    executionPreferences,
    executionResourcesLoaded = true,
    executionResourcesUnreadable = false,
    hostClient,
    localRunner = null,
    openHarnessAuthentication,
    placements,
    reconnecting = false,
    refreshHarnessCatalog,
    reportFailure,
    snapshot,
    startingEnvironmentIds,
  } = useShell();
  const { nav } = useWorkspace();
  const { environments, harnesses, machines } = snapshot;
  const navigate = useNavigate();
  const transcript = useThreadTranscript(hostClient, threadId);
  const row = useThreadRow(hostClient, threadId);
  // A task sent from here is open before the Home has made it, drawn from what this device holds.
  const start = useTaskStart(hostMessageOutbox(hostClient), row ? null : threadId);
  const { phase } = useClientConnection(hostClient.connection);
  const thread = useMemo(
    () => row ?? (start ? startingThread(start, { environments, harnesses }) : null),
    [environments, harnesses, row, start],
  );
  const selectLookup = useCallback(
    (snapshot: HostSnapshot) => (threadId === null ? undefined : snapshot.threadLookups[threadId]),
    [threadId],
  );
  const lookup = useHostSelector(hostClient, selectLookup);
  const voiceHistory = useHostSelector(
    hostClient,
    useCallback(
      (snapshot: HostSnapshot) => (threadId === null ? null : voiceHistoryMode(snapshot, threadId)),
      [threadId],
    ),
  );
  // Refused, or never sent, it stands on New task, set to where it was to start.
  const heldBack = start ? startHeldBack(start, phase) : false;
  const backToNewTask = useEffectEvent(() => {
    const place = new URLSearchParams({
      ...(thread?.chat ? { draft: managerDraftId } : {}),
      ...(thread?.folder && !thread.chat ? { folder: thread.folder } : {}),
      ...(thread?.groupId ? { group: thread.groupId } : {}),
    });
    nav.openConversation(`/?${place}`, { replace: true });
  });
  useEffect(() => {
    if (heldBack) backToNewTask();
  }, [heldBack]);
  // One this device still sends isn't missing, though it can't be drawn before the computers are read.
  const missing = thread === null && start === null && threadId !== null && lookup === "missing";
  useEffect(() => {
    if (!threadId) return;
    hostClient.activateThread(threadId);
    return () => hostClient.deactivateThread?.(threadId);
  }, [hostClient, threadId]);
  // Back to where the reader came from, or Home when a link opened the app here.
  const back = () => {
    const state: unknown = window.history.state;
    if (typeof state === "object" && state && "idx" in state && Number(state.idx) > 0)
      void navigate(-1);
    else nav.openConversation("/", { replace: true });
  };

  // Until the task arrives the route has nothing to show: its connection, or
  // its own read giving up, is the one thing said.
  const gate = useConnectionGate(hostClient.connection, {
    scope: "route",
    ready: thread !== null || missing || threadId === null,
    onBack: back,
    failed:
      threadId && lookup === "failed"
        ? { resource: "this task", onRetry: () => hostClient.activateThread(threadId) }
        : null,
  });
  const environmentId = thread?.environmentId ?? null;
  const environmentStatus =
    environments.find((item) => item.id === environmentId)?.status ?? "disconnected";
  const computerRemoved = taskComputerRemoved({ environmentId, environments });
  const computerHeld = mainComputerNotice(snapshot) !== null;
  const taskComputer = useMemo(() => {
    const computer = executionComputerForEnvironment({
      environmentId,
      environments,
      localRunner,
      machines,
    });
    if (computerHeld && computer?.returning) return quietReturn(computer);
    // A disconnected or stopped computer needs a name even on a single-computer setup.
    if (!computer?.online || computer.agentsStopped) return computer;
    return showTaskComputerLabel({ environmentId, environments }) ? computer : null;
  }, [computerHeld, environmentId, environments, localRunner, machines]);
  // Offer the same accounts that can actually carry a call here.
  const executionPlacements = useMemo(() => {
    const offered = placements.filter(
      (placement) =>
        placement.environmentId === environmentId &&
        (!voiceHistory ||
          voiceAccountEligible({ environments, harnesses }, placement.harnessInstanceId)),
    );
    return computerHeld ? offered.map(quietReturn) : offered;
  }, [computerHeld, environmentId, environments, harnesses, placements, voiceHistory]);
  const shell = useMemo<ThreadShell>(
    () => ({
      executionPreferences,
      executionResourcesLoaded,
      executionResourcesUnreadable,
      hostClient,
      openHarnessAuthentication,
      reconnecting,
      refreshHarnessCatalog,
      reportFailure,
      startingEnvironmentIds,
    }),
    [
      executionPreferences,
      executionResourcesLoaded,
      executionResourcesUnreadable,
      hostClient,
      openHarnessAuthentication,
      reconnecting,
      refreshHarnessCatalog,
      reportFailure,
      startingEnvironmentIds,
    ],
  );
  const deploymentId = snapshot.deploymentId;
  const userId = snapshot.user?.id ?? null;
  // A link to a task that was deleted, or that this reader may not see, says so;
  // otherwise its connection or its own read does, until the task arrives and
  // renders in the same frame under the gate as it fades.
  const restoredFrom = snapshot.mainComputer?.restoredFrom;
  const gateView = thread ? null : (
    <div className="thread">
      {missing ? <Unavailable onBack={back} restoredFrom={restoredFrom} /> : gate}
    </div>
  );
  if (heldBack) return null;
  return (
    <Gated gate={gateView}>
      {thread ? (
        <ComposerNotices>
          <ThreadView
            key={`${deploymentId ?? ""}:${userId ?? ""}:${thread.id}`}
            deploymentId={deploymentId}
            restoredFrom={restoredFrom}
            shell={shell}
            userId={userId}
            voiceHistory={voiceHistory}
            requests={transcript.requests}
            canLoadEarlier={transcript.hasMore}
            moreRequests={transcript.moreRequests}
            moreNodes={transcript.moreNodes ?? false}
            inputQueueError={transcript.inputQueueError}
            entries={transcript.entries}
            messageContext={transcript.messageContext}
            environmentStatus={environmentStatus}
            computerRemoved={computerRemoved}
            executionPlacements={executionPlacements}
            taskComputer={taskComputer}
            thread={thread}
            made={!!row}
            runQueue={transcript.runQueue}
            detailCurrent={transcript.synchronized}
            cuts={transcript.cuts ?? 0}
            generation={transcript.generation ?? 0}
          />
        </ComposerNotices>
      ) : null}
    </Gated>
  );
}

const noRuns: readonly import("@opensteer/client/host").RunQueueEntry[] = [];

const selectCanRespond = (snapshot: HostSnapshot) => canRespondToRequests(snapshot);
const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;

/** What a task's view uses of the shell, apart from the snapshot, which it reads itself. */
type ThreadShell = Pick<
  ShellContext,
  | "executionPreferences"
  | "executionResourcesLoaded"
  | "executionResourcesUnreadable"
  | "hostClient"
  | "openHarnessAuthentication"
  | "reconnecting"
  | "refreshHarnessCatalog"
  | "reportFailure"
  | "startingEnvironmentIds"
>;

interface ThreadViewProps {
  deploymentId: string | null;
  shell: ThreadShell;
  restoredFrom: string | undefined;
  userId: NonNullable<HostSnapshot["user"]>["id"] | null;
  /** A current or earlier Voice conversation belonging to this person. */
  voiceHistory: ReturnType<typeof voiceHistoryMode>;
  requests: readonly Request[];
  canLoadEarlier: boolean;
  moreRequests?: boolean;
  moreNodes?: boolean;
  inputQueueError?: unknown;
  entries: readonly TranscriptEntry[];
  messageContext?: ReturnType<typeof useThreadTranscript>["messageContext"];
  detailCurrent?: boolean;
  /** The Home has made this task; until then only this device knows it. */
  made: boolean;
  /** Counts the snapshots installed for this conversation (a subscription's or a repair's). */
  cuts?: number;
  /** The subscription the transcript was read under: a reconnect's replay is another one. */
  generation?: number;
  runQueue?: readonly import("@opensteer/client/host").RunQueueEntry[];
  environmentStatus: EnvironmentStatus;
  /** This task's computer was removed: it can never run again. */
  computerRemoved?: boolean;
  executionPlacements: ThreadPlacementOption[];
  taskComputer?: ExecutionComputer | null;
  thread: ThreadSummary;
}

/** Where each conversation was left, by deployment, user and Thread. */
const readingPositions = new Map<
  string,
  {
    readonly anchor: ReadingAnchor | null;
    readonly contextId?: string | undefined;
    readonly scrollTop: number;
    readonly seenSequence: string | null;
  }
>();

const renderPasswordsSuggestion = (offer: PasswordsSetupOffer) => (
  <PasswordsSuggestion offer={offer} />
);
const renderTaskRows = (entries: readonly AssignmentEntry[]) => <TaskRows entries={entries} />;

/**
 * The open task. It reads no shell context: what it draws of the snapshot it selects for this task
 * (its scope, its tabs, a few facts), so it redraws when this task changes and for nothing else.
 */
const ThreadView = memo(function ThreadView({
  canLoadEarlier,
  moreRequests = false,
  moreNodes = false,
  inputQueueError,
  deploymentId,
  entries,
  messageContext,
  environmentStatus,
  computerRemoved = false,
  executionPlacements,
  taskComputer = null,
  requests,
  runQueue = noRuns,
  detailCurrent = true,
  made,
  cuts = 0,
  generation = 0,
  restoredFrom,
  shell,
  thread,
  userId,
  voiceHistory,
}: ThreadViewProps) {
  const voiceThread = voiceHistory !== null;
  const readOnlyVoice = voiceThread && voiceHistory !== "current";
  const { dock: workspaceDock, nav, phone, selection, work } = useWorkspace();
  const navigate = useNavigate();
  // A subagent opened from this conversation: in its column, or beside it when it stands alone and wide.
  const [searchParams] = useSearchParams();
  const openedNode = searchParams.get("subagent");
  const besideSlot = useContext(BesideSlot);
  const wide = useMediaQuery("(min-width: 1000px)");
  const paneLayout = besideSlot && wide && !work && !phone ? "beside" : "push";
  const pushed = openedNode !== null && paneLayout === "push";
  const [nowOpen, setNowOpen] = useState(false);
  const [requestFolded, setRequestFolded] = useState(false);
  const phoneStage = phone && work;
  const [sheetOpen, setSheetOpen] = useState(false);
  // Choosing a place folds the conversation sheet under it.
  useEffect(() => setSheetOpen(false), [phoneStage, selection]);
  const keyboardInset = useVisualViewportKeyboardInset();
  const {
    executionPreferences,
    executionResourcesLoaded = true,
    executionResourcesUnreadable = false,
    hostClient,
    openHarnessAuthentication,
    reconnecting = false,
    refreshHarnessCatalog,
    reportFailure,
    startingEnvironmentIds,
  } = shell;
  const archived = thread.status === "archived";
  const {
    wakeComputer,
    waking,
    notice: wakeNotice,
  } = useWakeForPerson(hostClient, taskComputer, archived ? undefined : thread.id);
  const pickerActions = useModelPickerActions(hostClient, reportFailure);
  // This task's handed-out work, its questions and its browsers, and nothing of anyone else's.
  const scope = useThreadScope(hostClient, thread.id, entries);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // On a phone the sheet is one scrolling body, transcript and requests
  // together; elsewhere the transcript scrolls on its own above the requests.
  const phoneStageRef = useRef(phoneStage);
  phoneStageRef.current = phoneStage;
  const currentScroller = () => (phoneStageRef.current ? bodyRef.current : scrollRef.current);
  // What the transcript's rows scroll in; a new stage is a new scroller.
  const transcriptScroller = useCallback(
    () => (phoneStage ? bodyRef.current : scrollRef.current),
    [phoneStage],
  );
  const composerInputRef = useRef<HTMLElement | null>(null);
  // Whether new content keeps the reader at the foot, and where the scroller stood when last read.
  const tailRef = useRef<TailReading>({ follows: true, offset: 0 });
  const scrollGeometryRef = useRef<{
    readonly scroller: HTMLElement;
    readonly height: number;
    readonly viewport: number;
  } | null>(null);
  const [atTail, setAtTail] = useState(true);
  const seenSequenceRef = useRef<string | null>(null);
  const [pendingUpdates, setPendingUpdates] = useState(0);
  const earlierAnchor = useRef<{
    readonly scroller: HTMLElement;
    readonly key: string | null;
    readonly messageId: string | null;
    readonly top: number;
    readonly rows: ReadonlySet<string>;
  } | null>(null);
  // A reading position being restored: its row is put back as the rows around it lay out.
  const restoring = useRef<ReadingAnchor | null>(null);
  // Anchor row keys and message IDs held mounted across virtualized restores and earlier prepends.
  const [pinnedRowKeys, setPinnedRowKeys] = useState<readonly string[]>([]);
  const [pinnedMessageIds, setPinnedMessageIds] = useState<readonly string[]>([]);
  const earlierFocus = useRef<{ button: HTMLElement; scroller: HTMLElement } | null>(null);
  const earlierMotion = useRef<Animation | null>(null);
  useEffect(() => () => earlierMotion.current?.cancel(), []);
  const composerKey = `${deploymentId ?? ""}:${userId ?? ""}:${thread.id}`;
  const [revealMessage, setRevealMessage] = useState<{
    readonly id: string;
    /** The move that asked for it: a newer move's frame owns the position instead. */
    readonly move?: number;
    readonly separate?: boolean;
  } | null>(() => {
    const id = readingPositions.get(composerKey)?.contextId;
    return id ? { id, separate: true } : null;
  });
  const context =
    revealMessage?.separate && messageContext?.messageId === revealMessage.id
      ? messageContext
      : undefined;
  const readingContext = useRef<string | undefined>(undefined);
  readingContext.current = context?.messageId;
  const [jumping, setJumping] = useState<{
    readonly move: number;
    readonly chatTarget: string | null;
  } | null>(null);
  const pageRead = useRef(0);
  const [paging, setPaging] = useState<
    "earlier" | "later" | "failedEarlier" | "failedLater" | null
  >(null);
  // A message a link named that this conversation no longer holds, or could not reach.
  const [missingMessage, setMissingMessage] = useState<{
    readonly id: string;
    readonly unloaded: boolean;
  } | null>(null);
  const [updatingExecution, setUpdatingExecution] = useState(false);
  const [finding, setFinding] = useState(false);
  // A reply's Activity while it is open: which reply, the control that opened
  // it, where it hangs, and a message a search or a link asked to be shown in
  // it. What the reply under way or a reply's menu opened, that reply owns;
  // what a link opened hangs under the header.
  const [openedActivity, setActivityView] = useState<{
    readonly entryId?: string | undefined;
    readonly opener: HTMLElement;
    readonly reveal: string | null;
    readonly selection: ConversationActivitySelection;
    readonly source: "header" | "reply";
  } | null>(null);
  // The control the owned Activity hangs from now: the reply under way that
  // opened it, then the More of the reply it became.
  const [activityOwnerAnchor, setActivityOwnerAnchor] = useState<HTMLElement | null>(null);
  const activityPanelId = useId();
  const headerTitleRef = useRef<HTMLHeadingElement | null>(null);
  // Each conversation, for each signed-in user of each deployment, has its own
  // composer: its draft, files and unsent message never follow the reader to
  // another one, and nothing that finishes late lands in the wrong one.
  useEffect(() => {
    setActivityView(null);
  }, [composerKey]);
  const inputQueue = useThreadInputQueue(hostClient, thread.id);
  const waiting = useWaitingInputs(hostClient, thread.id);
  // The composer's own record: words sent as new from an open edit are kept the same way.
  const outbox = hostMessageOutbox(hostClient);
  // The Tasks count opens a task at its exact request; one already answered stays answered.
  const location = useLocation();
  const focusRequest = focusedRequest(location.state);
  const onCall = useVoiceOn();
  // On a call, this Thread's Requests ride on the call bar, on every screen.
  const dock = useRequestDock(
    hostClient,
    thread.id,
    requests,
    readOnlyVoice || (voiceThread && onCall),
  );
  const { items: dockedRequests, openId: openRequestId, setOpenId: openRequest } = dock;
  // The exact request is opened and focused once it can be: its body may load
  // after the conversation does, and it may wait behind another request. Once
  // focused, or once that request is answered, the intent is spent — a newer
  // request that takes its place is never focused instead.
  const [focusTarget, setFocusTarget] = useState<{
    readonly id: string;
    readonly linked: boolean;
  } | null>(null);
  useEffect(() => {
    setFocusTarget(focusRequest ? { id: focusRequest, linked: false } : null);
  }, [focusRequest, location.key]);
  useEffect(() => {
    if (!focusTarget) return;
    const known = requests.find((request) => request.id === focusTarget.id);
    if (known && known.status !== "pending") {
      setFocusTarget(null);
      return;
    }
    if (!known && moreRequests && detailCurrent) {
      void hostClient
        .loadMoreOverlays(thread.id, "requests")
        .catch(reportFailure("load the other questions"));
      return;
    }
    if (!dockedRequests.some((item) => item.surface.request.id === focusTarget.id)) return;
    if (openRequestId !== focusTarget.id) {
      openRequest(focusTarget.id);
      return;
    }
    const frame = requestAnimationFrame(() => {
      const panel = document.querySelector<HTMLElement>(
        `.request-card fieldset[data-request-id="${CSS.escape(focusTarget.id)}"]`,
      );
      if (!panel) return;
      setFocusTarget(null);
      if (!nav.takeQuestionFocus(focusTarget.id)) return;
      // An agent can open a link. Leave the keyboard on the question, away from its answers.
      if (focusTarget.linked) {
        panel.tabIndex = -1;
        panel.focus();
        return;
      }
      const control = panel.querySelector<HTMLElement>(
        "button:not(:disabled), input:not(:disabled), textarea:not(:disabled)",
      );
      (control ?? panel).focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [
    detailCurrent,
    dockedRequests,
    focusTarget,
    hostClient,
    moreRequests,
    nav.takeQuestionFocus,
    openRequest,
    openRequestId,
    requests,
    thread.id,
  ]);
  const history = useThreadHistory(
    hostClient,
    thread,
    {
      entries: context?.entries ?? entries,
      hasMore: !context && canLoadEarlier,
      synchronized: detailCurrent,
    },
    {
      target: revealMessage?.separate ? null : revealMessage,
      // The foot keeps itself in view.
      onFill: () => {
        if (!tailRef.current.follows) holdPlace();
      },
      // The whole transcript took the place of the one the jump was made in.
      onFound: () => {
        if (!revealMessage) return;
        const { id, move } = revealMessage;
        if (move !== moves.current) return;
        // A fresh cut may have dropped the message while the whole transcript loaded.
        const rows = hostClient.getThreadTranscript(thread.id)?.getSnapshot().entries;
        if (!rows?.some((entry) => entry.kind === "message" && entry.id === id)) {
          setMissingMessage({ id, unloaded: true });
          return;
        }
        setPendingReveal({ messageId: id, move, found: true });
      },
    },
  );
  const { chat, conversational } = history;
  const earlierState = context
    ? paging === "earlier"
      ? "loading"
      : paging === "failedEarlier"
        ? "failed"
        : "idle"
    : history.earlier;
  const loadingEarlier = earlierState === "loading";
  // In work, a message waiting behind the current turn stands unsent at the
  // conversation's foot until a Run takes it. In a conversation the reply under
  // way takes it, so the reader's own waiting words are a sent bubble there.
  const tailConversation = useMemo(
    () =>
      withoutOwnAssignment(
        visibleTranscript(entries, inputQueue, { conversation: conversational }),
        thread.id,
      ),
    [conversational, entries, inputQueue, thread.id],
  );
  const conversation = useMemo(
    () =>
      context
        ? withoutOwnAssignment(
            visibleTranscript(context.entries, null, { conversation: conversational }),
            thread.id,
          )
        : tailConversation,
    [tailConversation, context, conversational, thread.id],
  );
  // A chat has no separate queue. On reconnect a waiting message can confirm a send
  // before it has a transcript row. Put its preview in queue order before matching local sends.
  const forOutbox = useMemo(() => {
    if (!conversational) return entries;
    if (!userId || !waiting?.length) return tailConversation;
    const present = new Set(tailConversation.map((entry) => entry.id));
    const missing = waiting.flatMap(({ entry }) =>
      entry.author.kind === "human" && entry.author.userId === userId && !present.has(entry.id)
        ? [{ ...entry, queuePending: true as const }]
        : [],
    );
    return missing.length
      ? visibleTranscript([...tailConversation, ...missing], inputQueue, { conversation: true })
      : tailConversation;
  }, [conversational, entries, inputQueue, tailConversation, userId, waiting]);
  const projected = useOutboxTranscript(outbox, thread.id, forOutbox, userId);
  const withOutbox = useMemo(() => {
    if (conversational) return projected;
    // In work the local sends meet the Host's copies before the queue is taken out.
    return projected === entries
      ? tailConversation
      : withoutOwnAssignment(visibleTranscript(projected, inputQueue), thread.id);
  }, [tailConversation, conversational, entries, inputQueue, projected, thread.id]);
  // Links in the transcript name tabs; each chip reads its own from here, so only it follows them.
  const tabSource = useTabSource(hostClient);
  const hasQueuedInputs = Boolean(inputQueue?.items.length);
  // What a Stop held: Resume sends it on, as writing a new message does.
  const held = Boolean(inputQueue?.paused && hasQueuedInputs && thread.status !== "archived");
  const startsRun = threadStartsRunForMessage({ runQueue, thread });
  const local = useMemo(
    () => splitLocalMessages(withOutbox, !conversational, hasQueuedInputs, startsRun),
    [conversational, hasQueuedInputs, startsRun, withOutbox],
  );
  const incomingMessages = useMemo(
    () => incomingTranscriptMessages(tailConversation, userId, conversational, chat),
    [chat, tailConversation, conversational, userId],
  );
  const observed = useMemo(
    () => observedPosition(tailConversation, conversational, chat),
    [chat, tailConversation, conversational],
  );

  const threadRunQueue = useMemo(
    () =>
      runQueue
        .filter((run) => run.threadId === thread.id)
        .toSorted((left, right) => left.runOrdinal - right.runOrdinal),
    [runQueue, thread.id],
  );
  const activity = threadActivity({ entries, runQueue: runQueue, thread });
  const stopTarget = threadStopTarget({ runQueue: runQueue, thread });
  // Until helper cards arrive, the summary can be the only sign of them.
  const workView = taskWorkView(thread, {
    subagentsShown:
      !voiceThread &&
      thread.work.subagents > 0 &&
      entries.some(
        (entry) =>
          entry.kind === "node" && entry.nodeKind === "subagent" && entry.status === "running",
      ),
  });
  // A Voice conversation stops the reply it is giving; anything else, all it has at work.
  const stopsReply = thread.purpose === "voice";
  const stoppable = stopTarget !== null || (!stopsReply && workView.stoppable);

  const draftPick = useDraftPick(
    composerDraftKeyFor(deploymentId, userId, { kind: "thread", threadId: thread.id }),
  );
  const pickFailed = useMemo(() => reportFailure("change this task’s settings"), [reportFailure]);
  const execution = useTaskExecution({
    client: hostClient,
    draft: draftPick,
    onError: pickFailed,
    outbox,
    placements: executionPlacements,
    thread,
  });

  /** Changes the task's own AI at once, where no message carries it: Voice, and a spent account. */
  const applyExecution = async (selection: ExecutionSelection): Promise<void> => {
    setUpdatingExecution(true);
    await applyTaskExecution(hostClient, thread, selection, executionPlacements)
      .catch(reportFailure("change this task’s model"))
      .finally(() => setUpdatingExecution(false));
  };

  // Coming back to a conversation left partway through — Home, after opening
  // one of its tasks — lands where the reader left it, not at its foot. The
  // position is held for this tab's life only; a reader at the foot is at
  // the foot again, however much arrived meanwhile.
  useLayoutEffect(() => {
    const scroller = currentScroller();
    const saved = readingPositions.get(composerKey);
    if (scroller && saved !== undefined) {
      setFollows(false);
      // What had arrived by then was seen; only what came after is new.
      seenSequenceRef.current = saved.seenSequence;
      scroller.scrollTop = saved.scrollTop;
      // The row the reader stood on, not the pixel: rows above it may measure differently now.
      restoring.current = saved.anchor;
      if (saved.anchor) {
        setPinnedRowKeys([saved.anchor.key, ...(saved.anchor.neighbours ?? [])]);
      }
      restoreReading();
    }
    return () => {
      if (!scroller) return;
      if (tailRef.current.follows) readingPositions.delete(composerKey);
      else {
        const top = scroller.getBoundingClientRect().top;
        const rows = [...scroller.querySelectorAll<HTMLElement>("[data-transcript-row]")].map(
          (row) => {
            const box = row.getBoundingClientRect();
            return { key: row.dataset.transcriptRow!, top: box.top, bottom: box.bottom };
          },
        );
        readingPositions.set(composerKey, {
          contextId: readingContext.current,
          anchor: readingAnchor(rows, top),
          scrollTop: scroller.scrollTop,
          seenSequence: seenSequenceRef.current,
        });
      }
    };
  }, [composerKey]);

  /** Puts a restoring reader's anchor row back where it stood. */
  const restoreReading = () => {
    const anchor = restoring.current;
    const scroller = currentScroller();
    if (!anchor || !scroller) return;
    // The measured row; else its nearest surviving neighbour, older first; else the latest. It is
    // applied again as rows lay out, so a reread that brings the row back puts the reader on it.
    const row = restoreTarget(anchor, (key) =>
      scroller.querySelector<HTMLElement>(`[data-transcript-row="${CSS.escape(key)}"]`),
    );
    if (row === null) return;
    if (row === "latest") {
      // With virtualization, a surviving anchor row may not be mounted until its pin commits.
      const items = rowItems();
      if (items.has(anchor.key) || (anchor.neighbours ?? []).some((key) => items.has(key))) {
        return;
      }
      if (!readingContext.current) {
        setFollows(true);
        keepTailInView();
      }
      return;
    }
    const delta = anchorCorrection(
      anchor,
      row.getBoundingClientRect().top,
      scroller.getBoundingClientRect().top,
    );
    if (delta) scroller.scrollTop += delta;
  };
  useLayoutEffect(restoreReading, [conversation]);
  // The reader moving on ends the restore; until then it is re-applied as rows lay out.
  useEffect(() => {
    const scrollers = [scrollRef.current, bodyRef.current].filter(
      (element): element is HTMLDivElement => element !== null,
    );
    const stop = () => {
      moves.current += 1;
      restoring.current = null;
      setPinnedRowKeys((current) => (current.length === 0 ? current : []));
    };
    const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const scroller of scrollers)
      for (const event of events) scroller.addEventListener(event, stop, { passive: true });
    return () => {
      for (const scroller of scrollers)
        for (const event of events) scroller.removeEventListener(event, stop);
    };
  }, []);

  const setFollows = (follows: boolean) => {
    tailRef.current = { ...tailRef.current, follows };
    setAtTail(follows);
    if (!follows) return;
    restoring.current = null;
    setPinnedRowKeys((current) => (current.length === 0 ? current : []));
    seenSequenceRef.current = observed;
    setPendingUpdates(0);
  };

  // Reads where the reader stands and keeps a follower at the foot; a scroll
  // up lets go at once, so nothing pulls back against it. Only a scroll that
  // moved nothing but the position is the reader's own: layout can deliver a
  // scroll before ResizeObserver, and a changed viewport, content height or
  // scroll owner does not mean the reader moved. Requests matter too: a docked
  // request grows the input surface and would otherwise push the newest
  // activity out of view. Content that got shorter moves the position up by
  // itself, by as much as it shrank (the browser clamps it, the list keeps its
  // foot in its own commit), and the window can get shorter before this reads
  // again: only a move further up than that is the reader's.
  const readScroller = (scrolled: boolean) => {
    if (readingContext.current) return;
    const scroller = currentScroller();
    if (!scroller) return;
    const before = scrollGeometryRef.current;
    const own =
      scrolled &&
      before?.scroller === scroller &&
      before.height === scroller.scrollHeight &&
      before.viewport === scroller.clientHeight;
    const previous =
      before?.scroller === scroller
        ? {
            ...tailRef.current,
            offset: tailRef.current.offset - Math.max(0, before.height - scroller.scrollHeight),
          }
        : { ...tailRef.current, offset: scroller.scrollTop };
    const { follows } = readTail(
      previous,
      scroller.scrollTop,
      scroller.scrollHeight - scroller.clientHeight,
      own,
    );
    if (follows && !own) scroller.scrollTop = scroller.scrollHeight;
    tailRef.current = { follows, offset: scroller.scrollTop };
    scrollGeometryRef.current = {
      scroller,
      height: scroller.scrollHeight,
      viewport: scroller.clientHeight,
    };
    if (follows !== previous.follows) setFollows(follows);
  };
  const keepTailInView = () => readScroller(false);
  const handleScroll = () => readScroller(true);

  /* ---- Reading position: client-side row map and explicit moves ---- */

  const drawnRows = useRef<ReadonlyMap<string, string | undefined>>(new Map());
  const rowItems = () => drawnRows.current;
  // The reader's explicit moves (jumps, returns), numbered: a frame scheduled for one never acts
  // after a newer one.
  const moves = useRef(0);
  useLayoutEffect(() => {
    keepTailInView();
  }, [conversation, inputQueue, keyboardInset, phoneStage, requests]);

  // Sizes that settle after the messages do — the viewfinder's frame, a
  // question docking above the composer — keep a reader at the foot there.
  useEffect(() => {
    const transcript = scrollRef.current;
    const body = bodyRef.current;
    if (!transcript || !body || typeof ResizeObserver === "undefined") return;
    const elements = [transcript, body, transcript.firstElementChild, body.lastElementChild].filter(
      (element): element is Element => element !== null,
    );
    // Applied in the frame the size changed, before it is painted. Both only move the
    // scroll, so neither resizes what is observed.
    const observer = new ResizeObserver(() => {
      keepTailInView();
      restoreReading();
    });
    for (const element of elements) observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Arriving work never moves a reader who is elsewhere; it offers.
  useEffect(() => {
    if (tailRef.current.follows) {
      seenSequenceRef.current = observed;
      setPendingUpdates(0);
      return;
    }
    const seen = seenSequenceRef.current;
    setPendingUpdates(
      seen === null
        ? 0
        : incomingMessages.filter((message) => BigInt(message.position) > BigInt(seen)).length,
    );
  }, [incomingMessages, observed]);

  const abandonEarlier = () => {
    earlierAnchor.current = null;
    earlierMotion.current?.cancel();
  };

  const goToTail = () => {
    moves.current += 1;
    void hostClient.getThreadTranscript(thread.id)?.readMessageContext?.(null);
    pageRead.current++;
    setPaging(null);
    abandonEarlier();
    anchored.current = null;
    releaseAnchor();
    setPendingReveal(context ? { messageId: null, move: moves.current, found: false } : null);
    setMissingMessage(null);
    setRevealMessage(null);
    if (revealMessage?.separate) setActivityView(null);
    setFollows(true);
    keepTailInView();
  };

  // Sending a message while scrolled up returns the reader to the live tail so they see their
  // message and the reply arriving. Track every seen send key so cancelling a newer local
  // message does not treat an older remaining one as a fresh send.
  const seenLocalSendKeysRef = useRef<Set<string> | null>(null);
  const localSendKeys = useMemo(() => {
    const keys: string[] = [];
    for (const entry of withOutbox) {
      if (entry.kind === "message" && entry.localDelivery !== undefined)
        keys.push(entry.clientSendKey ?? entry.id);
    }
    return keys;
  }, [withOutbox]);
  useLayoutEffect(() => {
    const seen = seenLocalSendKeysRef.current;
    if (seen === null) {
      seenLocalSendKeysRef.current = new Set(localSendKeys);
      return;
    }
    let added = false;
    for (const key of localSendKeys) {
      if (!seen.has(key)) {
        seen.add(key);
        added = true;
      }
    }
    if (added) goToTail();
  }, [localSendKeys]);

  // Restore before paint on every page, including pages that only add Activity.
  useLayoutEffect(() => {
    const held = earlierAnchor.current;
    if (!held) return;
    const { scroller, top } = held;
    // A message keeps its id when an older page renames the turn row it sits in.
    const element =
      (held.messageId === null
        ? null
        : scroller.querySelector<HTMLElement>(
            `[data-message-id="${CSS.escape(held.messageId)}"]`,
          )) ??
      (held.key === null
        ? null
        : scroller.querySelector<HTMLElement>(
            `[data-transcript-row="${CSS.escape(held.key)}"]:not(:empty)`,
          ));
    // A retry notice changes the header height without adding any messages.
    if (element && earlierState !== "failed")
      scroller.scrollTop += element.getBoundingClientRect().top - top;
    if (loadingEarlier) return;
    earlierAnchor.current = null;
    setPinnedRowKeys((current) => (current.length === 0 ? current : []));
    setPinnedMessageIds((current) => (current.length === 0 ? current : []));
    if (!element) return;
    const rows = [...scroller.querySelectorAll<HTMLElement>("[data-transcript-row]:not(:empty)")];
    const newestEarlier = rows.findLast(
      (row) =>
        !held.rows.has(row.dataset.transcriptRow!) &&
        !row.contains(element) &&
        Boolean(row.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
    if (!newestEarlier) return;
    const from = scroller.scrollTop;
    scroller.scrollTop = Math.max(
      0,
      from -
        Math.min(scroller.clientHeight * 0.6, newestEarlier.getBoundingClientRect().height + 16),
    );
    const distance = scroller.scrollTop - from;
    if (!distance) return;
    // Compensate the scroll with a brief slide.
    earlierMotion.current = animateBriefly(scroller.querySelector<HTMLElement>(".transcript"), [
      { transform: `translateY(${distance}px)` },
      { transform: "translateY(0)" },
    ]);
  }, [conversation, earlierState, loadingEarlier]);

  useLayoutEffect(() => {
    if (loadingEarlier) return;
    const held = earlierFocus.current;
    earlierFocus.current = null;
    if (!held || document.activeElement !== document.body) return;
    // Disabling the button can drop keyboard focus even if another page remains.
    if (held.button.isConnected) held.button.focus({ preventScroll: true });
    else {
      held.scroller.tabIndex = -1;
      held.scroller.focus({ preventScroll: true });
    }
  }, [loadingEarlier]);

  /** Keeps what is on screen where it is while an earlier page lands above it. */
  const holdPlace = () => {
    const scroller = currentScroller();
    const top = scroller?.getBoundingClientRect().top ?? 0;
    const visible = (element: HTMLElement) => element.getBoundingClientRect().bottom > top;
    const anchorRow = scroller
      ? [...scroller.querySelectorAll<HTMLElement>("[data-transcript-row]:not(:empty)")].find(
          visible,
        )
      : undefined;
    const anchorMessage = anchorRow
      ? [...anchorRow.querySelectorAll<HTMLElement>("[data-message-id]")].find(visible)
      : undefined;
    const anchor = anchorMessage ?? anchorRow;
    const button = scroller?.querySelector<HTMLElement>(".transcript__load-earlier") ?? null;
    earlierMotion.current?.cancel();
    if (scroller) {
      const anchorKey = anchorRow?.dataset.transcriptRow ?? null;
      const anchorMsgId = anchorMessage?.dataset.messageId ?? null;
      earlierAnchor.current = {
        scroller,
        key: anchorKey,
        messageId: anchorMsgId,
        top: anchor?.getBoundingClientRect().top ?? top,
        rows: new Set(
          [...scroller.querySelectorAll<HTMLElement>("[data-transcript-row]:not(:empty)")].map(
            (row) => row.dataset.transcriptRow!,
          ),
        ),
      };
      if (anchorKey) setPinnedRowKeys([anchorKey]);
      if (anchorMsgId) setPinnedMessageIds([anchorMsgId]);
    }
    if (scroller && button && document.activeElement === button)
      earlierFocus.current = { button, scroller };
    setFollows(false);
  };
  const readBeside = async (side: "earlier" | "later") => {
    const page = ++pageRead.current;
    setPaging(side);
    try {
      const read = await hostClient.getThreadTranscript(thread.id)?.readMessageContext?.(side);
      if (page === pageRead.current)
        setPaging(read ? null : side === "earlier" ? "failedEarlier" : "failedLater");
    } catch {
      if (page === pageRead.current)
        setPaging(side === "earlier" ? "failedEarlier" : "failedLater");
    }
  };
  const loadEarlier = () => {
    if (loadingEarlier || paging === "later") return;
    holdPlace();
    if (context) void readBeside("earlier");
    else history.loadEarlier();
  };
  const showWhole = (next: boolean) => {
    setActivityView(null);
    history.showWhole(next);
    goToTail();
    // Other rows in the same place: they fade in, as a list's do when it turns to others.
    animateBriefly(scrollRef.current, [{ opacity: 0.2 }, { opacity: 1 }]);
  };

  /* ---- Reading position: exact jumps ---- */

  // A window behind another app, a closed dock, a collapsed phone sheet, a pushed subagent pane,
  // or Settings over the workspace shows nothing to anyone; revealing it records what it shows.
  const foreground = useWindowInForeground();
  const conversationShown = useConversationShown() && (!phoneStage || sheetOpen) && !pushed;
  useThreadVisits(hostClient, thread.id, foreground && conversationShown);

  // What a notification has to know before it decides to interrupt: one about
  // the conversation on screen, at its tail, in front of the reader, is
  // telling them what they are already watching.
  useEffect(() => {
    setThreadReading(conversationShown ? { atLatest: atTail, threadId: thread.id } : null);
    return () => setThreadReading(null);
  }, [atTail, conversationShown, thread.id]);

  // A jump's reveal, pending until its target is mounted on screen. A newer move replaces it.
  const [pendingReveal, setPendingReveal] = useState<{
    readonly messageId: string | null;
    readonly move: number;
    readonly phrase?: string;
    /** A found message is marked, as a link's target is. */
    readonly found: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    if (!pendingReveal) return;
    if (pendingReveal.move !== moves.current) return setPendingReveal(null);
    if (pendingReveal.messageId === null) {
      keepTailInView();
    } else {
      const { messageId, move, phrase } = pendingReveal;
      const scroller = currentScroller();
      if (!scroller) return;
      const selector = `[data-message-id="${CSS.escape(messageId)}"]`;
      const center = (target: HTMLElement) => {
        if (phrase && centerFindPassage(scroller, target, phrase)) return;
        target.scrollIntoView({ block: "center" });
      };
      const reveal = () => {
        if (move !== moves.current) return true;
        const target = scroller.querySelector<HTMLElement>(selector);
        if (!target) return false;
        center(target);
        if (pendingReveal.found) {
          target.classList.add("transcript__found");
          window.setTimeout(() => target.classList.remove("transcript__found"), 2400);
        }
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (move !== moves.current) return;
            const settled = scroller.querySelector<HTMLElement>(selector);
            if (settled) center(settled);
          }),
        );
        return true;
      };
      // A folded turn can disclose its row in a child commit after the parent has laid out.
      if (!reveal()) {
        const observer = new MutationObserver(() => {
          if (!reveal()) return;
          observer.disconnect();
          setPendingReveal((current) => (current === pendingReveal ? null : current));
        });
        observer.observe(scroller, { subtree: true, childList: true });
        return () => observer.disconnect();
      }
    }
    setPendingReveal(null);
  }, [pendingReveal, conversation]);

  /**
   * Reads the page around a distant message while staying attached to
   * the live tail. A message still waiting to be taken is at the foot; one the conversation no
   * longer holds says so rather than doing nothing.
   */
  const jumpToMessage = async (
    messageId: string,
    openRun = false,
    phrase = "",
  ): Promise<boolean> => {
    if (inputQueue?.items.some((item) => item.message.id === messageId)) {
      goToTail();
      setPendingReveal({ messageId, move: moves.current, found: false });
      return true;
    }
    const move = ++moves.current;
    setMissingMessage(null);
    setFollows(false);
    abandonEarlier();
    restoring.current = null;
    pageRead.current++;
    setPaging(null);
    const source = hostClient.getThreadTranscript(thread.id);
    const tail = source?.getSnapshot().entries ?? [];
    const contains = (rows: readonly TranscriptEntry[]) =>
      rows.some((entry) => entry.kind === "message" && entry.id === messageId);
    // A Run link names the entire activity through the live tail. It needs contiguous history.
    const nearby = contains(openRun ? tail : tail.slice(-100));
    const separate = !openRun && !!source?.readMessageContext && !nearby;
    setJumping({
      move,
      chatTarget: chat && !nearby && !separate && !revealMessage?.separate ? messageId : null,
    });
    const unavailable = (unloaded: boolean) => {
      if (move !== moves.current) return false;
      // A failed new search leaves the previous page where it was. A repair of
      // a vanished selection has no such page to return to.
      if (revealMessage?.separate && !source?.getSnapshot().messageContext) goToTail();
      setMissingMessage({ id: messageId, unloaded });
      return false;
    };
    try {
      if (!nearby) {
        const landed =
          separate && source?.readMessageContext
            ? await source.readMessageContext({ messageId }, () => move === moves.current)
            : await hostClient.loadEarlierTranscript(thread.id, { throughItemId: messageId });
        if (move !== moves.current) return false;
        if (!landed) return unavailable(true);
      }
      if (!separate) void source?.readMessageContext?.(null);
    } catch (error) {
      return unavailable(!notFound(error));
    } finally {
      setJumping((current) => (current?.move === move ? null : current));
    }
    const rows = separate
      ? source?.getSnapshot().messageContext?.entries
      : source?.getSnapshot().entries;
    if (!rows || !contains(rows)) return unavailable(false);
    if (separate && chat && chatLeavesOut(rows, messageId)) history.showWhole(true);
    setFollows(false);
    setActivityView(null);
    setRevealMessage({ id: messageId, move, separate });
    setPendingReveal({ messageId, move, found: true, phrase });
    return true;
  };

  // Linked work can arrive in the chat before the history read finishes. Opening
  // the whole transcript takes over that jump, so the first read cannot report
  // the message missing or move a reader who has since scrolled away.
  useEffect(() => {
    if (!chat || !jumping?.chatTarget || jumping.move !== moves.current) return;
    const id = jumping.chatTarget;
    if (!entries.some((entry) => entry.kind === "message" && entry.id === id)) return;
    if (chatLeavesOut(entries, id)) setRevealMessage({ id, move: ++moves.current });
  }, [chat, entries, jumping]);

  // A new cut replaces both windows. Read the selected message again against that cut.
  useEffect(() => {
    if (!detailCurrent || !revealMessage?.separate || jumping !== null) return;
    // The store publishes a new hit before this view commits its new selection.
    // Only a missing page calls for repair, never a different page.
    if (!messageContext) {
      void jumpToMessage(revealMessage.id);
    } else if (context) {
      if (
        !context.entries.some((entry) => entry.kind === "message" && entry.id === revealMessage.id)
      ) {
        goToTail();
        setMissingMessage(missingMessage ?? { id: revealMessage.id, unloaded: false });
      } else if (chat && chatLeavesOut(context.entries, revealMessage.id)) history.showWhole(true);
    }
  }, [cuts, detailCurrent, context, chat, jumping]);

  /**
   * Activity a search or a link opened hangs under the conversation's name, in
   * whichever header is on screen: the desktop header or the narrow top bar.
   */
  const activityAnchor = (): HTMLElement | null => headerTitleRef.current;

  /**
   * Opens a reply's Activity from the reply under way or a reply's menu, which
   * then owns it: it hangs from that control, and closing it returns the
   * reader there.
   */
  const openActivity = useCallback(
    (
      selection: ConversationActivitySelection,
      opener: HTMLElement | null,
      reveal: string | null = null,
    ) => {
      const source = opener !== null && selection.kind === "turn" && reveal === null;
      const from = source ? opener : (opener ?? headerTitleRef.current);
      if (from === null) return;
      const activity =
        context && selection.kind === "turn"
          ? conversationActivityTurn(
              groupTranscriptEntries(conversation, {
                chat,
                inputQueuePaused: thread.inputQueuePaused,
              }),
              selection,
            )
          : null;
      const entryId = reveal ?? activity?.reply?.id ?? activity?.steps[0]?.id;
      setActivityView({
        opener: from,
        reveal,
        selection,
        source: source ? "reply" : "header",
        entryId,
      });
    },
    [context, conversation, chat, thread.inputQueuePaused],
  );
  // Paging past a message that split a Run can change the key of a turn.
  // Keep the panel attached to the actual reply or step that opened it.
  const activityView = useMemo(() => {
    if (!context || !openedActivity?.entryId || openedActivity.selection.kind !== "turn")
      return openedActivity;
    const id = openedActivity.entryId;
    const group = groupTranscriptEntries(conversation, {
      chat,
      inputQueuePaused: thread.inputQueuePaused,
    }).find(
      (group) =>
        group.kind === "turn" &&
        (group.turn.reply?.id === id || group.turn.work.some((step) => step.id === id)),
    );
    return group
      ? { ...openedActivity, selection: { kind: "turn" as const, key: group.key } }
      : null;
  }, [context, openedActivity, conversation, chat, thread.inputQueuePaused]);
  const openTurnActivity = useCallback(
    (key: string, opener: HTMLElement) => openActivity({ key, kind: "turn" }, opener),
    [openActivity],
  );

  // Something said on the way to a reply is not in the conversation: a search
  // or a link that names it opens the Activity of the reply it led to, and the
  // conversation shows that reply.
  const revealedActivity = useMemo(() => {
    if (!conversational || revealMessage === null) return null;
    const groups = groupTranscriptEntries(conversation, {
      chat,
      inputQueuePaused: thread.inputQueuePaused,
    });
    const key = conversationTurnRevealing(groups, revealMessage.id);
    if (key === null) return null;
    const reply = conversationActivityTurn(groups, { key, kind: "turn" })?.reply ?? null;
    return { key, replyId: reply?.id ?? null };
  }, [chat, conversation, conversational, revealMessage, thread.inputQueuePaused]);
  const revealedRef = useRef<{ readonly id: string } | null>(null);
  useEffect(() => {
    if (revealMessage === null || revealedActivity === null) return;
    if (revealedRef.current === revealMessage) return;
    revealedRef.current = revealMessage;
    openActivity({ key: revealedActivity.key, kind: "turn" }, null, revealMessage.id);
    const { replyId } = revealedActivity;
    if (replyId === null) return;
    const { move } = revealMessage;
    requestAnimationFrame(() => {
      if (move !== undefined && move !== moves.current) return;
      currentScroller()
        ?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(replyId)}"]`)
        ?.scrollIntoView({ block: "center" });
    });
  }, [revealMessage, revealedActivity]);

  // A notification or a link can name the exact update it is about. The router
  // owns the query, so a second notification for this same conversation — which
  // pushes a new entry rather than popping one — is seen here.
  const [anchoredMessageId, releaseAnchor] = useAnchoredMessageId();
  const [linkSearch, setLinkSearch] = useSearchParams();
  const anchored = useRef<string | null>(null);
  const chosen = messageChoice(location.state);
  // Bring the words into view on this choice, before the jump measures its target.
  // The same anchor can stay in the address while the reader goes back to a tab.
  useEffect(() => {
    if (chosen === null || !anchoredMessageId) return;
    anchored.current = null;
    if (phoneStage) setSheetOpen(true);
    else workspaceDock.show();
  }, [chosen]);
  // The jump reads history, which only a synchronized detail can do: the anchor waits for it.
  useEffect(() => {
    if (!anchoredMessageId || !detailCurrent || anchored.current === anchoredMessageId) return;
    anchored.current = anchoredMessageId;
    // A Run's link names the message that started it; its Activity opens once that is loaded.
    const runId = linkSearch.get("runId");
    if (runId) releaseLinkParam("runId");
    void jumpToMessage(anchoredMessageId, !!runId)
      .then((found) => {
        if (found && runId && conversational) openActivity({ kind: "run", runId }, null);
      })
      .catch(reportFailure("open that message"));
  }, [anchoredMessageId, detailCurrent, chosen]);

  const releaseLinkParam = (name: string) =>
    setLinkSearch(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete(name);
        return next;
      },
      { replace: true },
    );
  // A Request a link named: one still waiting opens where it is answered,
  // exactly as the Tasks count opens it; a finished one is shown, never answered again.
  const linkedRequest = useLinkedRequest(hostClient, thread.id, (id) =>
    setFocusTarget({ id, linked: true }),
  );

  // ⌘F / Ctrl+F searches this conversation rather than the rendered page,
  // which only holds the window that happens to be loaded.
  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if (fromLivePage(event)) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === "f") {
        event.preventDefault();
        setFinding(true);
      }
    }
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, []);

  // Offer focus once, only in the view where the person chose Edit.
  const [editFocusKey, setEditFocusKey] = useState<string | null>(null);
  const focusEditedReply = useCallback(() => setEditFocusKey(location.key), [location.key]);
  useLayoutEffect(() => {
    if (editFocusKey !== null) setEditFocusKey(null);
  }, [editFocusKey]);

  /* ---- Quoting a reply ---- */

  /** Quotes a message into this conversation's own composer, focused and unsent. */
  const replyWith = useCallback(
    (message: MessageEntry) => {
      const quote = quoteFromMessage(message);
      const key = composerDraftKeyFor(deploymentId, userId, {
        kind: "thread",
        threadId: thread.id,
      });
      if (!key) return;
      const editId = composerDrafts.read(key)?.editId;
      void composerDrafts
        .handBack(key, { edit: (text) => text, quote }, editId)
        .catch(reportFailure("quote this message"));
      requestAnimationFrame(() => composerInputRef.current?.focus());
    },
    [deploymentId, reportFailure, thread.id, userId],
  );

  const canRespond = useHostSelector(hostClient, selectCanRespond) && detailCurrent;
  const moreSubagents = moreNodes ? (
    <button
      className="trace__earlier"
      disabled={!canRespond}
      type="button"
      onClick={() =>
        void hostClient
          .loadMoreOverlays(thread.id, "nodes")
          .catch(reportFailure("load more subagents"))
      }
    >
      Show more subagents
    </button>
  ) : null;
  const connectionLive = useConnectionLive(hostClient.connection);
  const current = detailCurrent && connectionLive;
  const live = current && environmentStatus === "connected";
  // It can be the computer that everything waits for, so it need not be connected.
  const startWait = useHostSelector(
    hostClient,
    useCallback(
      (snapshot: HostSnapshot) =>
        current ? threadStartWait({ environments: snapshot.environments, runQueue, thread }) : null,
      [current, runQueue, thread],
    ),
    sameThreadStartWait,
  );
  const startHold = useThreadStartHold(startWait, wakeNotice);
  // A task whose origin ended, or whose computer was removed, takes no more messages.
  const endedOriginMessage = thread.endedOrigin
    ? taskOriginEndedMessage(thread.endedOrigin)
    : computerRemoved
      ? taskComputerRemovedSentence
      : null;
  // The field names whom it writes to: the task by its name.
  const recipient = useMemo(
    () => (thread.chat ? chatRecipient(thread.title) : { lead: "Reply to", name: thread.title }),
    [thread.chat, thread.title],
  );
  // A fact about this task's own computer, never about this app's connection.
  const removedDevice = useHostSelector(
    hostClient,
    useCallback(
      (snapshot: HostSnapshot) =>
        computerRemoved
          ? removedDeviceForEnvironment(thread.environmentId, snapshot.removedDevices)
          : null,
      [computerRemoved, thread.environmentId],
    ),
  );
  let taskLabel: ReactNode = null;
  if (thread.status === "archived") {
    taskLabel = "Archived";
  } else if (computerRemoved) {
    taskLabel = removedDevice
      ? removedDeviceLabel(removedDevice.name)
      : thread.runnerLabel.endsWith(" (removed)")
        ? thread.runnerLabel
        : `${thread.runnerLabel} was removed`;
  } else if (taskComputer?.agentsStopped) {
    taskLabel = taskComputer.detail;
  } else if (
    !wakeNotice &&
    environmentStatus === "disconnected" &&
    taskComputer?.returning !== "" &&
    (executionResourcesLoaded || executionResourcesUnreadable)
  ) {
    // Not read yet is not an outage: a task opened from what was saved has no computer to name.
    const name = taskComputer?.name ?? thread.runnerLabel;
    taskLabel = (
      <>
        {taskComputer?.returning ??
          (taskComputer && wakesForTask(taskComputer)
            ? startHold || waking
              ? "Waking"
              : "Asleep"
            : "Offline")}
        <span className="thread__connection-name">{` · ${name}`}</span>
      </>
    );
  }
  const taskStatus =
    taskLabel !== null ? (
      <span className="thread__connection" role="status">
        <span className="thread__connection-label">{taskLabel}</span>
      </span>
    ) : null;
  const historyState = useHostSelector(
    hostClient,
    useCallback((snapshot: HostSnapshot) => snapshot.threadLookups[thread.id], [thread.id]),
  );
  // Before its first cut a task's transcript is unknown, not empty: nothing is drawn, and only a
  // slow first read says so, so a quick one never flashes a notice or the empty task's welcome.
  const transcriptUnknown = !detailCurrent && (cuts === 0 || (history.silent && history.opening));
  // A chat can hold work of its own and still have nothing to show, till this device sends to it.
  const nothingShown = chat
    ? history.silent && projected.length === tailConversation.length
    : (context?.entries ?? withOutbox).length === 0;
  const loadingTranscript = useSyncingPlaceholder(transcriptUnknown && nothingShown, 0);
  const historyStatus =
    (historyState === "loading" && live) || loadingTranscript ? (
      <span className="thread__connection" role="status">
        Loading messages…
      </span>
    ) : null;
  const threadSelection = useMemo(
    () => ({
      environmentId: thread.environmentId,
      harnessInstanceId: thread.harnessInstanceId,
      modelSelection: thread.modelSelection,
    }),
    [thread.environmentId, thread.harnessInstanceId, thread.modelSelection],
  );
  const taskChoice = useMemo(
    () => ({ ...threadSelection, accessMode: thread.accessMode }),
    [thread.accessMode, threadSelection],
  );
  const usageAlternative = useMemo(
    () => usageLimitAlternative(executionPlacements, thread),
    [executionPlacements, thread],
  );
  const usageAlternativeBlocked = updatingExecution || !canRespond || threadRunQueue.length > 0;
  const limitRecovery = useUsageLimitRecovery({
    entries,
    hasPendingRequest: dockedRequests.length > 0,
    heldCount: held ? inputQueue!.items.length : 0,
    placements: executionPlacements,
    thread,
  });
  // The limit's turn redraws for news of it, not for each render of the screen around it.
  const applyLatest = useRef(applyExecution);
  applyLatest.current = applyExecution;
  const usageLimit = useMemo(
    () =>
      limitRecovery !== null && !voiceThread && endedOriginMessage === null
        ? {
            canRespond,
            model: limitRecovery,
            signIn: () => void navigate("/settings/ai"),
            switchAccount: usageAlternative && {
              disabled: usageAlternativeBlocked,
              run: () =>
                applyLatest.current(
                  usageLimitRecoverySelection(usageAlternative, thread.modelSelection),
                ),
              title: placementAccountTitle(usageAlternative),
            },
          }
        : null,
    [
      canRespond,
      endedOriginMessage,
      limitRecovery,
      navigate,
      thread.modelSelection,
      usageAlternative,
      usageAlternativeBlocked,
      voiceThread,
    ],
  );
  const heldByLimit = usageLimit?.model.holdsMessages === true;
  // A conversation goes on with the next message. Only what a chat's queue holds needs Resume.
  const resume =
    voiceThread || (conversational && !(chat && held))
      ? null
      : threadResume({
          entries,
          heldCount: held ? inputQueue!.items.length : 0,
          limited:
            heldByLimit && (held || !pickedOtherReadyAi(thread, execution, executionPlacements)),
          pendingRequest: dockedRequests.length > 0,
          thread,
        });
  const machines = useHostSelector(hostClient, selectMachines);
  const computers = useMemo(() => ({ hostClient, machines }), [hostClient, machines]);
  // What the jump button says while the reader is away from a turn at work on
  // their Mac: that is where its Stop is. Only asked while they are away, so a
  // reader following the tail never pays for grouping the transcript twice.
  const computerNow = useMemo(
    () =>
      live && !atTail
        ? threadComputerUseNow(
            groupTranscriptEntries(tailConversation, { inputQueuePaused: thread.inputQueuePaused }),
            machines,
          )
        : null,
    [atTail, tailConversation, live, machines, thread.inputQueuePaused],
  );
  const threadPlacement =
    executionPlacements.find(
      (placement) => placement.harnessInstanceId === thread.harnessInstanceId,
    ) ?? null;
  // A message sent past an open approval declines it, and says what to do instead.
  const approvalOpen = dockedRequests.some(
    ({ source, surface }) => source === null && surface.request.kind === "harness.approval",
  );
  const composerPlaceholder = threadComposerPlaceholder(conversation.length === 0, approvalOpen);
  const latestEntries = useRef(projected);
  latestEntries.current = projected;
  const lastMessage = useCallback(() => lastOwnMessage(latestEntries.current, userId), [userId]);

  const title = conversationName(thread.title);
  // Under the name only when the task is not plainly working, and only what is known.
  const waitingReason = useHostSelector(
    hostClient,
    useCallback(
      (snapshot: HostSnapshot) =>
        thread.status === "waiting"
          ? (taskWaitingReason(snapshot, thread.id, threadRunQueue)?.label ?? null)
          : null,
      [thread.id, thread.status, threadRunQueue],
    ),
  );
  // The assignment this task works on, if any: what pauses it, and what its strip says.
  const ownAssignment = workerAssignment(scope.assignments, thread.id);
  // What the task's own strip used to say beyond its state — offline, its
  // account preparing, a result that could not be returned — is said here.
  const assignmentBlock = useMemo(
    () =>
      ownAssignment
        ? (blockingDetail(assignmentPresentation(ownAssignment, scope))?.text ?? null)
        : null,
    [ownAssignment, scope],
  );
  const cause = taskStatus ?? historyStatus ?? waitingReason ?? assignmentBlock;

  // On a phone with the conversation alone, its Run's page can stand above it.
  const threadRef = useRef<HTMLDivElement | null>(null);
  const pageHere = phone && !work;
  // Where the head has no room for the page's folded picture, folded is a row above the thread.
  const [pictureYielded, setPictureYielded] = useState(false);
  const runId = stopTarget?.id ?? null;
  const runPlace = useRunPlaceView(hostClient, runId, thread.id).place;
  // The middle showing the Run's own place shows its picture there; no form here needs one.
  const placeInMiddle =
    runPlace !== null &&
    selection.kind === "place" &&
    destinationPlaceKey(selection.destination) === runPlace.placeKey;
  const pageVisible = usePageVisible();
  const room = useRoom(threadRef, pageHere && runPlace !== null);
  const typing = useTypingHere(threadRef, keyboardInset);
  // A phone's screen is on the display socket: the owner opens its stream only once a decoder
  // here can draw it.
  const decoding = useDisplayDecoding(runPlace !== null && runPlace.kind === "phone");
  // Some form of the place is drawn: the page or its row here, or the head's
  // picture, which yields to the row where the bar has no room for it.
  const pictureShown = (!work || phone || workspaceDock.open) && !placeInMiddle;
  const runPage = useRunPage({
    hostClient,
    threadId: thread.id,
    runId,
    paneVisible: pictureShown,
    displayCapable: decoding !== null,
    // Only where a page can stand is its opening something the person sees.
    visible: pageHere && pageVisible,
    typing,
    scrolledUp: !atTail,
    cellular: meteredConnection(),
    room: pageHere ? room : null,
    headHasRoom: !pictureYielded,
  });
  // Pressing the folded picture hands focus to the page it opens.
  const focusPage = useRef(false);
  const { open: openRunPage } = runPage;
  const unfoldRunPage = useCallback(() => {
    focusPage.current = document.activeElement?.closest(".viewfinder") != null;
    openRunPage();
  }, [openRunPage]);
  // The row stands in for an open page that has no picture yet; one standing
  // in for the head's picture leaves the head as it is.
  const pageStands = runPage.shown === "page" || (runPage.shown === "row" && !pictureYielded);

  useLayoutEffect(() => {
    if (sheetOpen) keepTailInView();
  }, [sheetOpen]);

  const popUps = usePopUps();
  const historyActions = useTaskHistory(
    hostClient,
    thread.id,
    thread,
    (id, messageId) => nav.openConversation(nav.threadPath(id), messageId ? { messageId } : {}),
    popUps.failed,
    (accept) => {
      if (window.confirm(`${rewindQuestion}\n\n${rewindDescription}`)) accept();
    },
    {
      saveBeforeRewind: async (source) => {
        const key = composerDraftKeyFor(deploymentId, userId, {
          kind: "thread",
          threadId: thread.id,
        });
        if (!key || !(await composerDrafts.saveRewind(key, source))) return false;
        requestAnimationFrame(() => composerInputRef.current?.focus());
        return true;
      },
    },
  );
  const copyNotice = historyActions?.opening ?? (thread ? forkNotice(thread) : null);
  const threadPath = nav.threadPath(thread.id);
  const openSubagent = useCallback(
    (nodeId: string, replace: boolean) => {
      rememberAgentRow(nodeId);
      nav.openConversation(threadPath, { subagent: nodeId, ...(replace ? { replace } : {}) });
    },
    [nav, threadPath],
  );
  const closeSubagent = useCallback(
    () => nav.openConversation(threadPath, { replace: true }),
    [nav, threadPath],
  );
  // Back from a subagent, focus returns to the row it was opened from; the transcript never moved.
  const wasOpen = useRef(openedNode);
  useLayoutEffect(() => {
    if (wasOpen.current !== null && openedNode === null) returnToAgentRow(scrollRef.current);
    wasOpen.current = openedNode;
  }, [openedNode]);
  // In the column, the open running list and an open question are not both expanded.
  const showRunning = useCallback((open: boolean) => {
    setNowOpen(open);
    if (open) setRequestFolded(true);
  }, []);
  const unfoldRequest = useCallback(() => {
    setRequestFolded(false);
    setNowOpen(false);
  }, []);
  const engine = threadPlacement?.driverKind ?? null;
  const pane =
    openedNode === null ? null : (
      <AgentEngine value={engine}>
        <AgentsLive value={live}>
          <SubagentPane
            key={openedNode}
            layout={paneLayout}
            live={live}
            nodeId={openedNode}
            onClose={closeSubagent}
            onOpen={openSubagent}
            threadId={thread.id}
            threadTitle={title}
          />
        </AgentsLive>
      </AgentEngine>
    );
  // A question the open subagent asked is answered in its own view, not here as well.
  const dockItems = useMemo(
    () =>
      openedNode === null
        ? dockedRequests
        : dockedRequests.filter((item) => item.surface.request.originatingNodeId !== openedNode),
    [dockedRequests, openedNode],
  );
  // The composer answers the question the stack shows, never one answered elsewhere.
  const shownRequest =
    dockItems.find((item) => item.surface.request.id === openRequestId) ?? dockItems[0];
  const [stopFailure, setStopFailure] = useState<FailureWords | null>(null);
  const stop = async () => {
    setStopFailure(null);
    try {
      if (stopsReply) await hostClient.stopRun(thread.id);
      else await hostClient.stopTask(thread.id);
    } catch (error) {
      const issue = clientIssue(error, {
        operation: "action",
        label: stopsReply ? "stop this reply" : "stop this task",
      });
      setStopFailure(issue && presentClientIssue(issue));
    }
  };
  const dockQuestion = shownRequest?.surface.textRole === "answer" ? shownRequest : null;
  // The transcript's own inputs keep their identity while they say the same, so the view's own
  // state (where the reader stands, what is folded) is not news to it.
  const waitingFailed = useMemo(
    () => reportFailure("change this waiting message"),
    [reportFailure],
  );
  const showResumeHint =
    held &&
    !heldByLimit &&
    !usageLimit?.model.scheduled &&
    canRespond &&
    endedOriginMessage === null;
  const queued = useMemo(
    () =>
      !conversational && (waiting || local.afterQueue.length) ? (
        <WaitingInputs
          client={hostClient}
          disabled={!canRespond}
          inputs={waiting ?? []}
          local={local.afterQueue}
          transcript={projected}
          thread={taskChoice}
          placements={executionPlacements}
          onError={waitingFailed}
          paused={inputQueue?.paused ?? false}
          resumable={showResumeHint}
          viewerUserId={userId}
        />
      ) : null,
    [
      canRespond,
      conversational,
      executionPlacements,
      showResumeHint,
      hostClient,
      inputQueue?.paused,
      local.afterQueue,
      projected,
      waitingFailed,
      taskChoice,
      userId,
      waiting,
    ],
  );
  const closeActivity = useCallback(() => setActivityView(null), []);
  const activityOwner = useMemo(
    () =>
      activityView?.source === "reply" && activityView.selection.kind === "turn"
        ? {
            onClose: closeActivity,
            panelId: activityPanelId,
            turnKey: activityView.selection.key,
          }
        : null,
    [activityPanelId, activityView, closeActivity],
  );

  return (
    <PersonalReferences client={hostClient} threadId={thread.id}>
      <RunPlacePictureScope
        decoding={decoding}
        enabled={pictureShown}
        hostClient={hostClient}
        picture={runPage.picture}
        threadId={thread.id}
      >
        <AgentEngine value={engine}>
          <AgentsLive value={live}>
            <div
              className={[
                "thread",
                pushed ? "thread--pushed" : "",
                phoneStage
                  ? `thread--sheet ${sheetOpen ? "thread--sheet-open" : "thread--sheet-closed"}`
                  : "",
              ]
                .filter(Boolean)
                .join(" ")}
              data-task-id={thread.id}
              ref={threadRef}
            >
              {phoneStage ? (
                <ConversationSheetHandle
                  chat={thread.chat === true}
                  hostClient={hostClient}
                  onToggle={setSheetOpen}
                  open={sheetOpen}
                  runId={stopTarget?.id ?? null}
                  threadId={thread.id}
                  title={title}
                />
              ) : null}
              <ConversationHeader
                key={thread.id}
                cause={cause}
                chat={thread.chat ? { whole: history.whole, show: showWhole } : null}
                computer={voiceThread ? null : taskComputer}
                hostClient={hostClient}
                onFind={() => setFinding(true)}
                onPictureYield={setPictureYielded}
                onUnfold={runPage.page === null ? null : unfoldRunPage}
                pageOpen={pageHere && pageStands}
                threadId={thread.id}
                title={title}
                titleRef={headerTitleRef}
                voice={voiceThread}
              />

              {finding ? (
                <ThreadFind
                  client={hostClient}
                  onClose={() => setFinding(false)}
                  onJump={async (messageId, phrase) =>
                    void (await jumpToMessage(messageId, false, phrase))
                  }
                  threadId={thread.id}
                />
              ) : null}

              {/* Wider than a phone no page opens here, but the row still stands in for a yielded head. */}
              {runPage.entry === null ||
              !pictureShown ||
              !(pageHere || runPage.shown === "row") ? null : (
                <RunPage
                  focusPage={focusPage}
                  foldedHere={pictureYielded}
                  hostClient={hostClient}
                  key={`${thread.id}:${runPage.entry.runId}`}
                  onFold={runPage.fold}
                  onUnfold={runPage.page === null ? null : unfoldRunPage}
                  page={runPage.page}
                  room={room}
                  runId={runPage.entry.runId}
                  scrollRef={scrollRef}
                  shown={runPage.shown}
                  threadId={thread.id}
                  threadRef={threadRef}
                />
              )}

              <div
                className="thread__body"
                data-follow-tail={(atTail && phoneStage) || undefined}
                onScroll={handleScroll}
                onWheel={abandonEarlier}
                onTouchStart={abandonEarlier}
                onPointerDown={abandonEarlier}
                onKeyDown={(event) => {
                  if (
                    ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(
                      event.key,
                    )
                  )
                    abandonEarlier();
                }}
                ref={bodyRef}
              >
                <div className="thread__conversation">
                  <div
                    className="transcript-scroll"
                    data-follow-tail={(atTail && !phoneStage) || undefined}
                    onScroll={handleScroll}
                    ref={scrollRef}
                  >
                    <div
                      aria-live="polite"
                      className={
                        conversational ? "transcript transcript--conversation" : "transcript"
                      }
                      data-history={context ? "" : undefined}
                      role="log"
                    >
                      {(context ? context.earlier : canLoadEarlier) || loadingEarlier ? (
                        <EarlierMessages state={earlierState} onClick={loadEarlier} />
                      ) : null}
                      {/* Gone with the first message, this device's waiting ones too, so
                          their bubbles never jump when the Host takes them. */}
                      {nothingShown &&
                      historyState === undefined &&
                      !history.opening &&
                      !(chat && earlierState === "failed") &&
                      !transcriptUnknown &&
                      !waiting?.length ? (
                        chat ? (
                          <SilentChat hasMore={canLoadEarlier} />
                        ) : (
                          <EmptyThread voice={voiceThread} />
                        )
                      ) : null}
                      {thread.forkedFrom && !thread.forkedFrom.copyMessageId ? (
                        <button
                          className="mark mark--words"
                          type="button"
                          onClick={() =>
                            nav.openConversation(nav.threadPath(thread.forkedFrom!.threadId))
                          }
                        >
                          Forked from {thread.forkedFrom.title}
                        </button>
                      ) : null}
                      {/* Cutting back or copying what was said is for a transcript, as a chat's
                          whole one is. */}
                      <TaskHistoryContext value={voiceThread || chat ? null : historyActions}>
                        <ActiveUsageLimitContext value={usageLimit}>
                          <AgentTranscript
                            rowItemsRef={drawnRows}
                            followTail={atTail}
                            // Live work appends to the newest window of one cut; a page read does not.
                            liveCut={
                              !context && detailCurrent && !loadingEarlier
                                ? `${generation}:${cuts}`
                                : null
                            }
                            pinnedMessageIds={pinnedMessageIds}
                            pinnedRowKeys={pinnedRowKeys}
                            revealMessage={revealMessage}
                            scroller={transcriptScroller}
                            key={thread.id}
                            attachmentReader={hostClient}
                            activity={activity}
                            workLine={workView.line}
                            browserSessions={tabSource}
                            browserUses={scope.browserUses}
                            // A conversation (Opensteer, a direct message) reads as messages, each
                            // turn's steps behind its reply; work keeps its whole trace in view.
                            conversation={conversational}
                            chat={chat}
                            log={history.whole}
                            live={!context && live}
                            computers={computers}
                            entries={context ? conversation : local.transcript}
                            afterQueue={context ? [] : local.afterQueue}
                            waitingRequests={scope.waitingRequests}
                            assignments={scope.assignments}
                            inputQueuePaused={thread.inputQueuePaused}
                            {...(!context ? { renderPasswordsSuggestion } : {})}
                            queued={queued}
                            {...(conversational
                              ? {
                                  activityOwner,
                                  onActivityAnchor: setActivityOwnerAnchor,
                                  onOpenActivity: openTurnActivity,
                                }
                              : {})}
                            onReply={voiceThread ? undefined : replyWith}
                            onRestored={focusEditedReply}
                            renderTask={renderTaskRows}
                            requestShown={dockedRequests.length > 0}
                            startHold={startHold}
                            subagentReader={scope}
                            threadId={thread.id}
                            viewerUserId={userId}
                          />
                        </ActiveUsageLimitContext>
                      </TaskHistoryContext>
                      {context?.later ? (
                        <div className="transcript__history transcript__history--later">
                          <div className="transcript__history-divider">
                            <button
                              type="button"
                              className="btn btn--small earlier-button"
                              disabled={paging === "earlier" || paging === "later"}
                              onClick={() => void readBeside("later")}
                            >
                              {paging === "later"
                                ? "Loading messages…"
                                : paging === "failedLater"
                                  ? "Retry later messages"
                                  : "Later messages"}
                            </button>
                          </div>
                        </div>
                      ) : null}
                      {missingMessage ? (
                        <Unavailable
                          backLabel="Close"
                          inline
                          restoredFrom={restoredFrom}
                          unloaded={missingMessage.unloaded ? "this message" : null}
                          onBack={() => setMissingMessage(null)}
                          onRetry={() =>
                            void jumpToMessage(missingMessage.id).catch(
                              reportFailure("open that message"),
                            )
                          }
                        />
                      ) : null}
                    </div>
                  </div>

                  {!atTail && computerNow ? (
                    <button className="transcript__jump" onClick={goToTail} type="button">
                      <Icon name="laptop" /> {computerUseNowSummary(computerNow)}
                    </button>
                  ) : !atTail ? (
                    <button
                      aria-label={pendingUpdates > 0 ? "Jump to new messages" : "Jump to latest"}
                      className={
                        pendingUpdates > 0
                          ? "transcript__jump"
                          : "transcript__jump transcript__jump--quiet"
                      }
                      onClick={goToTail}
                      title="Jump to latest"
                      type="button"
                    >
                      <Icon name="chevron-down" />
                      {pendingUpdates > 0 ? (
                        <span>
                          {pendingUpdates === 1 ? "New message" : `${pendingUpdates} new messages`}
                        </span>
                      ) : null}
                    </button>
                  ) : null}
                </div>
                <ComposerNoticeSlot />
                {copyNotice ? <ComposerNotice about="next" icon="fork" title={copyNotice} /> : null}
                {voiceThread ? null : (
                  <div className="running-now-slot">
                    {thread.taskList ? <TaskListCard list={thread.taskList} /> : null}
                    <RunningNow
                      more={moreSubagents}
                      live={live}
                      onOpenChange={showRunning}
                      open={nowOpen}
                      scroller={scrollRef}
                      threadId={thread.id}
                    />
                  </div>
                )}
                {/* Requests stay enabled offline; an answer then says it wasn't sent. */}
                <RequestStack
                  composer={!voiceThread}
                  // The composer is drawn right below: the requests are its top drawer.
                  docked={!voiceThread && endedOriginMessage === null && !dock.composerHidden}
                  disabled={false}
                  folded={requestFolded && nowOpen}
                  items={dockItems}
                  onOpen={openRequest}
                  onUnfold={unfoldRequest}
                  openId={openRequestId}
                  scope={thread.id}
                />
                {inputQueueError !== undefined ? (
                  <ComposerNotice
                    about="waiting"
                    action={{
                      label: feedbackActions.tryAgain,
                      run: () =>
                        void hostClient
                          .loadThreadInputQueue(thread.id)
                          .catch(reportFailure("load the waiting messages")),
                    }}
                    title="Couldn’t load the waiting messages."
                    tone="failed"
                  />
                ) : null}
                {voiceThread ? moreSubagents : null}
                {moreRequests ? (
                  <button
                    className="btn"
                    disabled={!canRespond}
                    type="button"
                    onClick={() =>
                      void hostClient
                        .loadMoreOverlays(thread.id, "requests")
                        .catch(reportFailure("load the other questions"))
                    }
                  >
                    Show more requests
                  </button>
                ) : null}
              </div>

              {conversational && activityView ? (
                <ConversationActivity
                  anchor={
                    activityView.source === "reply"
                      ? (activityOwnerAnchor ?? activityView.opener)
                      : (activityAnchor() ?? activityView.opener)
                  }
                  browserSessions={tabSource}
                  browserUses={scope.browserUses}
                  chat={chat}
                  entries={conversation}
                  hostClient={hostClient}
                  id={activityPanelId}
                  inputQueuePaused={thread.inputQueuePaused}
                  live={!context && live}
                  earlier={
                    context?.earlier ? (
                      <EarlierMessages state={earlierState} onClick={loadEarlier} />
                    ) : null
                  }
                  onClose={closeActivity}
                  returnFocusTo={activityView.opener}
                  reveal={activityView.reveal}
                  selection={activityView.selection}
                  subagentReader={scope}
                  threadId={thread.id}
                />
              ) : null}

              <div className="composer-dock">
                <MainComputerHeldNotice />
                <CompanyHeldNotice />
                {!voiceThread && !archived && endedOriginMessage === null && wakeNotice ? (
                  <ComposerNotice about="computer" tone="waiting" title={wakeNotice} />
                ) : null}
                {/* Only while there is still something to stop. */}
                {stopFailure && stoppable ? (
                  <ComposerNotice
                    about="refused"
                    action={{ label: feedbackActions.tryAgain, run: () => void stop() }}
                    detail={stopFailure.detail}
                    onClose={() => setStopFailure(null)}
                    title={stopFailure.title}
                    tone="failed"
                  />
                ) : null}
                {!voiceThread &&
                endedOriginMessage === null &&
                !computerRemoved &&
                (executionResourcesLoaded || executionResourcesUnreadable) &&
                taskComputer?.temporary &&
                !taskComputer.online ? (
                  <ComposerNotice about="away" title={taskComputer.detail} tone="waiting" />
                ) : null}
                {voiceThread || endedOriginMessage !== null ? null : (
                  <ContinueOnMainNotice made={made} runQueue={runQueue} thread={thread} />
                )}
                {voiceThread ? (
                  <VoiceStart
                    dockHidden={phoneStage && !sheetOpen}
                    history={{ hostClient, threadId: thread.id, mode: voiceHistory }}
                    controls={
                      <ExecutionControls
                        disabled={!canRespond}
                        {...pickerActions}
                        onAuthenticate={openHarnessAuthentication ?? undefined}
                        onRefresh={refreshHarnessCatalog}
                        onApply={applyExecution}
                        placements={executionPlacements}
                        preferences={executionPreferences}
                        reconnecting={reconnecting}
                        resourcesLoaded={executionResourcesLoaded}
                        resourcesUnreadable={executionResourcesUnreadable}
                        selection={threadSelection}
                        startingEnvironmentIds={startingEnvironmentIds}
                      />
                    }
                  />
                ) : null}
                {voiceThread ? null : endedOriginMessage !== null ? (
                  <ComposerNotice about="ended" title={endedOriginMessage} />
                ) : (
                  <InputSurface
                    autoContext={false}
                    autoFocus={!phone && nav.shouldFocusReply(nav.threadPath(thread.id))}
                    commands={
                      placementForSelection(executionPlacements, execution.selection)?.commands
                    }
                    execution={execution}
                    files={{
                      client: hostClient,
                      computer: thread.runnerLabel,
                      place: { threadId: thread.id },
                    }}
                    lastMessage={lastMessage}
                    voice={false}
                    // One field for a chat and its log, so turning to either leaves it as it is.
                    variant={readsAsConversation(thread) ? "conversation" : "work"}
                    key={composerKey}
                    composerHidden={dock.composerHidden}
                    voiceHidden={phoneStage && !sheetOpen}
                    disabled={false}
                    focusAfterEdit={conversationShown && editFocusKey === location.key}
                    inputRef={composerInputRef}
                    onEscape={
                      dockedRequests.length > 0
                        ? () => focusOpenRequest(bodyRef.current)
                        : undefined
                    }
                    readOnly={archived}
                    onStop={stoppable ? stop : undefined}
                    onWrite={wakeComputer}
                    placeholder={composerPlaceholder}
                    question={dockQuestion}
                    recipient={approvalOpen ? null : recipient}
                    onResume={
                      resume
                        ? async () => {
                            try {
                              await resumeTaskExecution(
                                hostClient,
                                thread,
                                resume,
                                execution,
                                executionPlacements,
                              );
                            } catch (error) {
                              reportFailure("resume this task")(error);
                            }
                          }
                        : undefined
                    }
                    stopLabel={
                      stopsReply ? "Stop the reply" : thread.chat ? "Stop" : "Stop the task"
                    }
                    running={stoppable}
                    sendBlocked={updatingExecution ? "Updating task settings…" : null}
                    stopping={activity === "stopping"}
                    threadId={thread.id}
                    footerExtras={
                      <>
                        <ExecutionControls
                          access={{
                            engine: placementForSelection(executionPlacements, execution.selection),
                            kept: execution.keptAccessMode,
                            mode: execution.accessMode,
                            onApply: execution.pickAccessMode,
                            startedByOther: thread.startedByOther,
                          }}
                          disabled={thread.status === "archived" || updatingExecution}
                          markOnly={thread.chat === true}
                          {...pickerActions}
                          onAuthenticate={openHarnessAuthentication ?? undefined}
                          onRefresh={refreshHarnessCatalog}
                          onClearContext={() => execution.setFreshContext(true)}
                          onApply={execution.pick}
                          placements={executionPlacements}
                          preferences={executionPreferences}
                          reconnecting={reconnecting}
                          resourcesLoaded={executionResourcesLoaded}
                          resourcesUnreadable={executionResourcesUnreadable}
                          selection={execution.selection}
                          startingEnvironmentIds={startingEnvironmentIds}
                        />
                      </>
                    }
                  />
                )}
                {made && !voiceThread && endedOriginMessage === null && usageLimit === null ? (
                  <CloudFirstNotices
                    canRespond={canRespond}
                    hostClient={hostClient}
                    live={live}
                    phone={phone}
                    placements={executionPlacements}
                    returnFocusTo={composerInputRef}
                    thread={thread}
                  />
                ) : null}
                {readOnlyVoice ||
                dock.composerHidden ||
                endedOriginMessage !== null ||
                (usageLimit !== null &&
                  execution.selection.harnessInstanceId === thread.harnessInstanceId) ? null : (
                  <UsageNotice
                    action={
                      usageAlternative &&
                      execution.selection.harnessInstanceId === thread.harnessInstanceId
                        ? {
                            disabled: usageAlternativeBlocked,
                            label: updatingExecution ? "Switching…" : "Switch account",
                            run: () =>
                              void applyExecution(
                                usageLimitRecoverySelection(
                                  usageAlternative,
                                  thread.modelSelection,
                                ),
                              ),
                            title: `Switch to ${placementAccountTitle(usageAlternative)}`,
                          }
                        : null
                    }
                    entries={entries}
                    placements={executionPlacements}
                    returnFocusTo={composerInputRef}
                    selection={execution.selection}
                  />
                )}
              </div>
              {pushed ? pane : null}
              {paneLayout === "beside" && besideSlot && pane
                ? createPortal(pane, besideSlot)
                : null}
              {linkedRequest}
            </div>
          </AgentsLive>
        </AgentEngine>
      </RunPlacePictureScope>
    </PersonalReferences>
  );
});

/**
 * The exact update a link or notification points at, under the parameter name
 * the deep-link reader in `@opensteer/core` uses. Read from the router rather
 * than `window.location`: a second notification for this same conversation
 * navigates without a `popstate` and would otherwise go unnoticed.
 */
function useAnchoredMessageId(): [string | null, () => void] {
  const [search, setSearch] = useSearchParams();
  const release = () => {
    const next = new URLSearchParams(search);
    if (!next.has("messageId")) return;
    next.delete("messageId");
    setSearch(next, { replace: true });
  };
  return [search.get("messageId"), release];
}

/**
 * A quote built from what the reader can already see. Only the source id is
 * authorization; the excerpt and attribution are there so they know what they
 * are about to ask about.
 */
function quoteFromMessage(message: MessageEntry): ComposerQuote {
  // A message of places alone is quoted by their names.
  const text = (
    message.body ||
    [...(message.pages ?? []), ...(message.places ?? [])].map(placeContentLabel).join(", ")
  )
    .replaceAll(/\s+/gu, " ")
    .trim();
  return {
    attribution: messageAuthorName(message.author),
    excerpt: text.length > 160 ? `${text.slice(0, 159)}…` : text,
    messageId: message.id,
  };
}

/** One short move at `--duration-med` and `--ease-out`; none for someone who asked for less motion. */
function animateBriefly(element: HTMLElement | null, keyframes: Keyframe[]): Animation | null {
  if (!element?.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches)
    return null;
  return element.animate(keyframes, { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
}

/* ---- The conversation under a page, on a phone ---- */

function ConversationSheetHandle({
  chat,
  hostClient,
  onToggle,
  open,
  runId,
  threadId,
  title,
}: {
  readonly chat: boolean;
  readonly hostClient: HostClient;
  readonly onToggle: (open: boolean) => void;
  readonly open: boolean;
  /** The conversation's working Run, whose page stands beside the handle when it is not the one shown. */
  readonly runId: string | null;
  readonly threadId: string;
  readonly title: string;
}) {
  const tone = useTaskStanding(hostClient, threadId)?.tone ?? "working";
  const mark = useTaskMark(hostClient, threadId);
  return (
    <SheetHandle
      mark={
        chat ? (
          <ContactAvatar size={26} mark={mark} name={title} />
        ) : (
          <TaskMark size={20} mark={mark} />
        )
      }
      onToggle={onToggle}
      open={open}
      picture={
        runId === null ? null : (
          <LivePlace hostClient={hostClient} key={runId} runId={runId} threadId={threadId} />
        )
      }
      title={title}
      tone={tone}
    />
  );
}

/* ---- Empty state ---- */

function SilentChat({ hasMore }: { readonly hasMore: boolean }) {
  return (
    <div className="hero__inner">
      <h2 className="hero__title">{hasMore ? managerWords.silentLately : managerWords.silent}</h2>
      <p className="hero__subtitle">{managerWords.intro}</p>
    </div>
  );
}

function EmptyThread({ voice = false }: { readonly voice?: boolean }) {
  return (
    <div className="hero__inner">
      <BrandMark large />
      <h2 className="hero__title">{voice ? "Talk to Opensteer" : "What can I help you with?"}</h2>
      <p className="hero__subtitle">
        {voice
          ? "Say what you need. It gets on with it, starts tasks for bigger work, and asks you when it needs an answer."
          : "Describe the outcome you want. Your agent works in this task’s folder and asks you when it needs an answer."}
      </p>
    </div>
  );
}
