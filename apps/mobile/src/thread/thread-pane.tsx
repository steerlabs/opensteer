import { usePopUps } from "../ui/pop-up.js";
import { Alert } from "react-native";
import {
  TaskHistoryContext,
  forkNotice,
  useTaskHistory,
  rewindQuestion,
  rewindDescription,
  rewindAction,
} from "@opensteer/client/react";
import {
  useThreadTranscriptSelector,
  type ThreadTranscriptSnapshot,
} from "@opensteer/client/react";
import { draftSendKey, hostMessageOutbox, splitLocalMessages } from "@opensteer/client/host";
import { missingWorkAfterRestore } from "@opensteer/client/computers";
import {
  classifyClientFailure,
  clientScopeKey,
  isMissingClientResource,
} from "@opensteer/client/connections";
import { feedbackActions } from "@opensteer/client/feedback";
import { useOutboxTranscript } from "@opensteer/client/react";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { issueLine, useScreenAction } from "../ui/client-feedback.js";
import { useConnectionReady, useShowsLive } from "../ui/connection-live.js";
import { ConnectionGate } from "../ui/connection-gate.js";
import { ConnectionRouteGate } from "../ui/route-gate.js";
import { UnavailableState } from "../ui/unavailable-state.js";
import { MessageDeliveryContext } from "./message-delivery.js";
import { useDeliveryControls } from "./use-delivery-controls.js";
import { TranscriptImageContext } from "@opensteer/client/react";
import { followsTail } from "@opensteer/shared/tailFollow";
import { useThreadStartHold, useThreadVisits, useWakeForPerson } from "@opensteer/client/react";
import {
  messageAuthorName,
  conversationActivityTurn,
  conversationActivities,
  conversationPlaces,
  conversationRows,
  conversationTurnRevealing,
  chatRecipient,
  type ChatShown,
  executionComputerForEnvironment,
  groupTranscriptEntries,
  sameTranscriptGroup,
  continueOnMainOffer,
  passwordsSetupOffer,
  incomingTranscriptMessages,
  latestUsageLimitRun,
  managerWords,
  observedPosition,
  placementAccountTitle,
  removedDeviceForEnvironment,
  removedDeviceLabel,
  showTaskComputerLabel,
  taskComputerRemoved,
  taskWorkView,
  threadActivity,
  threadActivityIndicator,
  quietReturn,
  threadPlacementOptions,
  threadComposerPlaceholder,
  threadStartWait,
  wakesForTask,
  threadRequester,
  applyTaskExecution,
  threadResume,
  threadStartsRunForMessage,
  threadStopTarget,
  taskOriginEndedMessage,
  transcriptVoice,
  turnFolds,
  turnWords,
  usageLimitAlternative,
  usageLimitNotice,
  usageLimitRecoverySelection,
  visibleTranscript,
  withoutOwnAssignment,
  type HostClient,
  type HostSnapshot,
  type ConversationRow,
  type EarlierPageState,
  type MessageEntry,
  type RequesterLink,
  type NamedPlace,
  type TabDestination,
  type ThreadActivityIndicator,
  type TranscriptGroup,
  type TranscriptVoice,
  type ThreadSummary,
  type WaitingInput,
} from "@opensteer/client/host";
import { computerUseNowSummary, threadComputerUseNow } from "@opensteer/client/integrations";
import { withPlace } from "@opensteer/client/composer-shelf";
import {
  isPlaceContentPart,
  taskComputerRemovedSentence,
  type BrowserPageContentPart,
  type PlaceContentPart,
  type TabId,
} from "@opensteer/core";
import {
  ActiveUsageLimitContext,
  useClientConnection,
  useHostSelector,
  useThreadHistory,
  useUsageLimitRecovery,
  useWaitingInputs,
} from "@opensteer/client/react";
import { useHeaderHeight } from "@react-navigation/elements";
import {
  StackActions,
  useFocusEffect,
  useIsFocused,
  useNavigation,
} from "@react-navigation/native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type FlatListProps,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
} from "react-native";
import { canRespondToRequests } from "@opensteer/client/host";
import { maxDraftPlaces, type ThreadDraftQuote } from "../client/thread-drafts.js";
import type { ArtifactContentPart, ContentPart, MessageView } from "@opensteer/core";
import { useOpenPlace, useShowTab } from "../tabs/viewer-open.js";
import { color, material, radius, space, touchTarget } from "../theme.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import { useAppForeground } from "../ui/foreground.js";
import { useMobileNotifications } from "../ui/notifications-context.js";
import { AppText, DisplayTitle } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { useInFront } from "../ui/in-front.js";
import { usePaneInView } from "../ui/pane.js";
import { useCenteredContentInsets } from "../ui/screen.js";
import { TaskScopeContext, ThreadMark, type TaskScope } from "./task-line.js";
import {
  sameTaskHeading,
  sameTaskOutcomes,
  TaskOutcomeLine,
  taskHeading,
  taskOutcomes,
  type TaskHeading,
  type TaskOutcome,
} from "./task-status.js";
import { WaitingQuestions } from "./waiting-questions.js";
import {
  TranscriptAppTabsContext,
  TranscriptSurfacesContext,
  type TranscriptAppTabs,
  type TranscriptSurfaces,
} from "./surface-chips.js";
import { TranscriptHostClientContext } from "./attachment-views.js";
import { Composer } from "./composer.js";
import { ConversationLinksProvider } from "./conversation-links.js";
import { PersonalReferenceProvider } from "../markdown/reference-navigation.js";
import { useTabDockYield } from "../shell/tab-dock-room.js";
import {
  ComposerDockLayout,
  ComposerDockRow,
  DockScrollView,
  OverDock,
  useComposerMenu,
} from "./composer-dock.js";
import { AgentEngine } from "./agent-mark.js";
import { AgentListNestedContext, AgentMemoryContext } from "./subagent-rows.js";
import { RunningNowCapsule, useDockCrowded } from "./running-now.js";
import { TaskListCard } from "./task-list-card.js";
import { DockStatusRow, FloatingJumpControl } from "./floating-working-control.js";
import { RunPageSlot } from "./run-page.js";
import { ScrollEdgeSurface } from "../ui/scroll-edge.js";
import { PasswordsSuggestion } from "./passwords-suggestion.js";
import { useWaitingEdit } from "./waiting-edit.js";
import { WaitingEditBar } from "./waiting-dock.js";
import { EarlierMessages } from "./earlier-button.js";
import { AnswerPill } from "./answer-pill.js";
import { WaitingInputs } from "./waiting-inputs.js";
import { duration, enter, exit } from "../ui/motion.js";
import { pillRowClearance } from "../ui/pill-metrics.js";
import {
  TranscriptComputersContext,
  computerLine,
  useKeptComputerStop,
  type TranscriptComputers,
} from "./computer-use-line.js";
import { VoiceDock } from "../voice/controls.js";
import { transcriptReferences, useWorkspaceItems } from "../voice/workspace-items.js";
import { VoiceStartBar } from "../voice/start-bar.js";
import { earlierCallsLabel, voiceHistoryMode } from "@opensteer/client/voice";
import { useVoiceAskedRequest, useVoiceOn } from "../voice/use-voice-value.js";
import { settingsDisabledReason } from "./settings/settings-controller.js";
import {
  TranscriptGroupRow,
  WorkingIndicator,
  replyActivityKeys,
  transcriptSpacing,
} from "./transcript.js";
import { useListScrolling } from "../lib/use-list-scrolling.js";
import { bubble } from "./bubble.js";
import type { ThreadMutationOwner } from "./thread-mutation-gate.js";
import { useThreadMutation } from "./thread-mutation-registry.js";
import { CompanyHeldNotice } from "../company/company-lazy.js";
import { UsageNotice } from "./usage-notice.js";
import { ComposerNotice, ComposerOutcome, useMainComputerNotice } from "./composer-notice.js";

/**
 * One Thread: its transcript, and the surface that answers it.
 *
 * The list stays pinned to the newest entry only while the reader is already
 * there. Scrolling up during a run is a decision, and nothing yanks it back —
 * a pill appears instead, and the reader returns when they choose to.
 */

type TranscriptItem =
  | {
      /** In a conversation, the Activity this row's reply opens, or null. */
      readonly activityKey: string | null;
      /** The next row carries on from this one, so the tail belongs to that row. */
      readonly continued: boolean;
      readonly group: TranscriptGroup;
      readonly key: string;
      readonly kind: "group";
      /** A task this Thread was doing that ended with this turn, said under it. */
      readonly outcome: TaskOutcome | null;
      /** The air above this row, decided from what spoke before it. */
      readonly spacingTop: number;
      /** When this row was said, where a pause has passed in a conversation. */
      readonly time: string | null;
    }
  | { readonly indicator: ThreadActivityIndicator; readonly key: string; readonly kind: "working" };

const transcriptPosition = { minIndexForVisible: 1 };
const noRequests = [] as const;

function transcriptItemKey(item: TranscriptItem): string {
  return item.key;
}

function drawnAs(row: TranscriptItem) {
  return row.kind === "group" ? row.group : row.key;
}

function selectThreadStructure(view: ThreadTranscriptSnapshot) {
  return {
    entries: view.entries,
    inputQueue: view.inputQueue,
    inputQueueError: view.inputQueueError,
    runQueue: view.runQueue,
    requests: view.requests,
    synchronized: view.synchronized,
    hasMore: view.hasMore,
    moreNodes: view.moreNodes,
    moreRequests: view.moreRequests,
    // No transcript has been installed, saved or live: an empty list says nothing of the task yet.
    opening: !view.synchronized && (view.cuts ?? 0) === 0,
    savedStateRead: view.savedStateRead === true,
  };
}

function sameThreadStructure(
  left: ReturnType<typeof selectThreadStructure>,
  right: ReturnType<typeof selectThreadStructure>,
): boolean {
  return (
    left.entries === right.entries &&
    left.inputQueue === right.inputQueue &&
    left.inputQueueError === right.inputQueueError &&
    left.runQueue === right.runQueue &&
    left.requests === right.requests &&
    left.synchronized === right.synchronized &&
    left.hasMore === right.hasMore &&
    left.moreNodes === right.moreNodes &&
    left.moreRequests === right.moreRequests &&
    left.opening === right.opening &&
    left.savedStateRead === right.savedStateRead
  );
}

/**
 * What the navigation bar says about this Thread: primitives only, so a header
 * that has not changed does not rebuild, and a streamed token never reaches the
 * bar at all.
 */
export interface ThreadHeaderState {
  /** A task stays on its original computer. Its name belongs in the title menu. */
  readonly computerName?: string | undefined;
  readonly connectionLabel: string | null;
  /**
   * The label ends in a host (a connected agent's): one line that gives up its start, keeping the
   * end that says whose it is, as a browser's address bar does. A host is never wrapped.
   */
  readonly connectionKeepsEnd?: boolean;
  readonly title: string;
  readonly icon: ThreadSummary["icon"];
  readonly color: ThreadSummary["color"];
  readonly isVoice: boolean;
  /** The work this Thread is doing for another conversation, or null. */
  readonly task: TaskHeading | null;
  /** What a chat shows here, and the way to the other; absent for any other task. */
  readonly chat?: ChatShown | undefined;
}

export function sameThreadHeader(
  left: ThreadHeaderState | null,
  right: ThreadHeaderState,
): boolean {
  return (
    left !== null &&
    left.computerName === right.computerName &&
    left.connectionLabel === right.connectionLabel &&
    left.connectionKeepsEnd === right.connectionKeepsEnd &&
    left.title === right.title &&
    left.icon === right.icon &&
    left.color === right.color &&
    left.isVoice === right.isVoice &&
    left.chat?.whole === right.chat?.whole &&
    left.chat?.show === right.chat?.show &&
    sameTaskHeading(left.task, right.task)
  );
}

interface ThreadPaneProps {
  readonly deploymentId: string;
  /**
   * Points at the top of the pane covered by a floating header, such as the
   * title over a conversation beside a page. The transcript starts below it
   * and scrolls under it. Left out, the screen's own navigation bar decides.
   */
  readonly headerClearance?: number;
  readonly hostClient: HostClient;
  /**
   * The exact update this screen was opened for, when a notification or link
   * named one. The transcript is loaded around it and the reader is left
   * there, rather than at whatever happens to be newest.
   */
  readonly messageId?: string | null;
  /**
   * Clears the anchor the screen was opened with, once the reader has left the
   * window it loaded. Without it the same id would be read as a fresh jump and
   * pull them straight back out of the live conversation.
   */
  readonly onAnchorReleased?: (() => void) | undefined;
  /** Opens another Thread on this deployment: a delegation, or a sender. */
  readonly onOpenThread: (threadId: string, messageId?: string) => void;
  /**
   * Takes the reader away from a task that isn't on its Host, removed here or
   * on another device or never there, once the pane is in front of them.
   */
  readonly onGone: () => void;
  /** What the navigation bar should say, when there is one to say it. */
  readonly onHeader?: (header: ThreadHeaderState) => void;
  readonly requestId: string | null;
  /**
   * Drawn in a column beside a page, Mac app or phone rather than as its own
   * screen. The page is what the composer includes with the next message.
   */
  readonly withPage?: PageCompanion | undefined;
  /** Only a full-screen Thread shares its bottom row with the shell. */
  readonly tabDock?: boolean;
  readonly threadId: string;
}

/** The page in front of a conversation drawn beside it, or null for one with no web address. */
export interface PageCompanion {
  readonly page: BrowserPageContentPart | null;
  /**
   * Shows another browser tab in that page, in place, while it is a browser
   * tab: the conversation stays where it is.
   */
  readonly showTab: ((tabId: TabId) => void) | null;
}

function failedRead(resource: string, retry: () => void): ActionLineValue {
  return issueLine({ code: "read-failed", resource }, String(Date.now()), {
    label: feedbackActions.tryAgain,
    onPress: retry,
  });
}

type AnchorAttempt = { readonly id: string; readonly retryOn?: number };

/** True once an anchored history read is in flight, landed, missing, or waiting on a newer connection. */
const anchorSettled = (held: AnchorAttempt | null, id: string, revision: number): boolean =>
  held?.id === id && (held.retryOn === undefined || held.retryOn === revision);

/** The pane's complete read set; maps and run entries are scoped to this Thread. */
function selectThreadPane(snapshot: HostSnapshot, threadId: string) {
  const voiceHistory = voiceHistoryMode(snapshot, threadId);
  return {
    assignments: snapshot.assignments,
    browserSessions: snapshot.browserSessions,
    browserProfiles: snapshot.browserProfiles,
    connection: snapshot.connection,
    connectionInterrupted: snapshot.connectionInterrupted,
    network: snapshot.network,
    session: snapshot.session,
    user: snapshot.user,
    voiceHistory,
    currentCalls: voiceHistory === "previous" ? snapshot.voiceThreadId : null,
    earlierCalls:
      voiceHistory === "previous"
        ? snapshot.personalSettings?.voiceHistories?.find(({ id }) => id === threadId)?.createdAt
        : undefined,
    environments: snapshot.environments,
    automations: snapshot.threadAutomations[threadId],
    executionResourcesLoaded:
      snapshot.loadedResources.includes("environment") &&
      snapshot.loadedResources.includes("harness") &&
      snapshot.loadedResources.includes("harness-catalog"),
    executionResourcesUnreadable:
      snapshot.unreadableResources?.some(
        (kind) => kind === "environment" || kind === "harness" || kind === "harness-catalog",
      ) === true,
    harnesses: snapshot.harnesses,
    machines: snapshot.machines,
    removedDevices: snapshot.removedDevices,
    waitingRequests: snapshot.waitingRequests,
    thread: snapshot.threads.find(({ id }) => id === threadId) ?? null,
    lookup: snapshot.threadLookups[threadId],
    restoredFrom: snapshot.mainComputer?.restoredFrom,
    // These helpers read requester/worker Threads and delegated work. Select their
    // answers against the full store so unrelated transcript maps cannot go stale.
    task: taskHeading(snapshot, threadId),
    outcomes: taskOutcomes(snapshot, threadId),
    requester: threadRequester(snapshot, threadId),
  };
}

type ThreadPaneSelection = ReturnType<typeof selectThreadPane>;

function sameThreadPaneSelection(left: ThreadPaneSelection, right: ThreadPaneSelection): boolean {
  return (Object.keys(left) as (keyof ThreadPaneSelection)[]).every((key) => {
    switch (key) {
      case "task":
        return sameTaskHeading(left.task, right.task);
      case "outcomes":
        return sameTaskOutcomes(left.outcomes, right.outcomes);
      case "requester":
        return (
          left.requester?.threadId === right.requester?.threadId &&
          left.requester?.title === right.requester?.title
        );
      default:
        return left[key] === right[key];
    }
  });
}

export function ThreadPane(props: ThreadPaneProps): ReactNode {
  const threadId = props.threadId;
  const select = useCallback(
    (snapshot: HostSnapshot) => selectThreadPane(snapshot, threadId),
    [threadId],
  );
  const selection = useHostSelector(props.hostClient, select, sameThreadPaneSelection);
  return (
    <ThreadPaneForUser
      {...props}
      key={`${props.deploymentId}:${selection.user?.id ?? "signed-out"}:${props.threadId}`}
      snapshot={selection}
    />
  );
}

const ThreadPaneForUser = memo(function ThreadPaneForUser(
  props: ThreadPaneProps & { readonly snapshot: ThreadPaneSelection },
): ReactNode {
  const client = useMobileClient();
  const navigation = useNavigation();
  const notifications = useMobileNotifications();
  // Centred horizontal padding for the transcript: gutter + wide-pane centring
  // margin + each side's own safe-area/clearance inset. Keeping centring as
  // padding lets the list stay full-width instead of shrinking contentContainerStyle.
  const sides = useCenteredContentInsets();
  // The transcript scrolls under a transparent bar, so its own content needs
  // the bar's height at the top. It is stated as padding on every platform:
  // iOS's automatic inset adjustment does not reach a list whose screen has
  // native bar items and a transparent bar, and left the first message under
  // the bar.
  const headerHeight = useHeaderHeight();
  const { snapshot } = props;
  const connectionState = useClientConnection(props.hostClient.connection ?? null);
  const reconnecting =
    connectionState?.phase === "connecting" || connectionState?.phase === "recovering";
  const viewerUserId = snapshot.user?.id ?? null;
  const listRef = useRef<FlatList<TranscriptItem>>(null);
  // Whether the list follows the newest entry, and where it stood when last read or moved.
  const tail = useRef<{ follows: boolean; offset: number }>({ follows: true, offset: 0 });
  const seenSequence = useRef<string | null>(null);
  const [pendingMessages, setPendingMessages] = useState(0);
  // The reader's own scrolling: a finger on the list, and the fling it
  // releases. Only these decide whether they are reading back. They are kept
  // apart because iOS reports the end of a jump the app made itself as the end
  // of a fling, which must not end a drag still under the finger.
  const scrolling = useListScrolling();
  const { dragging } = scrolling;
  const flinging = useRef(false);
  const gesture = useRef<"older" | "newer" | null>(null);
  // The prefix above the last scroll sample, and the prefix to sample next.
  const above = useRef({
    first: undefined as string | undefined,
    count: 0,
    rows: [] as readonly TranscriptItem[],
    sampledRows: [] as readonly TranscriptItem[],
    sampledCount: 0,
    revision: 0,
    sampledRevision: -1,
    viewport: 0,
  });
  // The list's real extent, as the native scroll view reports it. FlatList's
  // own `scrollToEnd` aims at the last row's estimated place and leaves out
  // the content's padding and the keyboard's inset, so until every row above
  // has been measured it stops short of the newest entry; these never do.
  const extent = useRef({ content: 0, inset: 0, viewport: 0 });
  const scrollToLatest = useCallback((animated: boolean): void => {
    const { content, inset, viewport } = extent.current;
    const offset = Math.max(0, content - viewport + inset);
    tail.current.offset = offset;
    listRef.current?.scrollToOffset({ animated, offset });
  }, []);
  const renderScroll = useCallback(
    (scrollProps: ScrollViewProps) => (
      <DockScrollView
        {...scrollProps}
        onContentInsetChange={({ bottom }) => {
          extent.current.inset = bottom;
        }}
      />
    ),
    [],
  );
  const [atTail, setAtTail] = useState(true);
  // Whether the list follows the newest entry, and what the pill and reading state show of it.
  const follow = useCallback((follows: boolean): void => {
    if (follows) gesture.current = null;
    tail.current.follows = follows;
    setAtTail(follows);
  }, []);
  // How far below the bar the transcript starts: under the Run's page, or its row
  // beside a page, while either shows. Nothing else stands between the bar and the words.
  const [pageInset, setPageInset] = useState(0);
  // A read the reader asked for that didn't come, with its own way to ask again.
  // Said only while the connection is fine: otherwise the pill says why.
  const [failure, setFailure] = useState<ActionLineValue | null>(null);
  const pendingMutationOwner = (): ThreadMutationOwner | null => null;
  // One gate per Thread, shared with the settings sheet: it is a sibling route
  // in the native stack, so no context of this pane's can reach it, and an
  // execution change still in flight has to keep Send blocked all the same.
  const { gate: mutationGate, owner: mutationOwner } = useThreadMutation(
    { deploymentId: props.deploymentId, threadId: props.threadId, userId: viewerUserId },
    pendingMutationOwner(),
  );
  const scrollRetry = useRef<ReturnType<typeof setTimeout> | null>(null);
  const releasePlace = useCallback(() => {
    if (scrollRetry.current !== null) clearTimeout(scrollRetry.current);
    scrollRetry.current = null;
  }, []);
  const scrollAttempts = useRef(0);

  useEffect(
    () => () => {
      if (scrollRetry.current !== null) clearTimeout(scrollRetry.current);
    },
    [],
  );
  const deploymentId = props.deploymentId;
  const { hostClient, onHeader, threadId } = props;
  const inView = usePaneInView();
  const navigationFocused = useIsFocused();
  const appForeground = useAppForeground();
  const onScreen = inView && navigationFocused;
  const showing = onScreen && appForeground;
  const tabDock = props.tabDock === true && props.withPage === undefined;
  const threadDetail = useThreadTranscriptSelector(
    hostClient,
    threadId,
    selectThreadStructure,
    sameThreadStructure,
    showing,
  );
  const transcriptImages = useMemo(
    () => ({ client: hostClient, threadId }),
    [hostClient, threadId],
  );
  useFocusEffect(
    useCallback(() => {
      // The Host holds one active Thread. A task stays mounted under the one
      // over it, a tablet shows a task beside the list and a narrow window keeps a
      // page's companion out of view, so the pane in front of the reader claims
      // it as it comes into view, not merely as it mounts.
      if (!inView) return;
      hostClient.activateThread(threadId);
      return () => hostClient.deactivateThread?.(threadId);
    }, [hostClient, inView, threadId]),
  );
  // Whether this conversation is the screen in front of the reader. Read
  // markers and alert suppression both depend on it: a pane under another
  // screen, or kept out of view in its own, sees nothing, including on the
  // render it first mounts on. The sidebar covers the screen without blurring
  // the route under it, so it counts as looking away too.
  const focused = useInFront();
  const composerMenu = useComposerMenu(focused && appForeground);
  // Opening the sidebar keeps the task active, but its questions need pop-ups while covered.
  useFocusEffect(
    useCallback(() => {
      if (!focused) return;
      return notifications.enterView({ kind: "task", deploymentId, threadId });
    }, [deploymentId, focused, notifications, threadId]),
  );
  // What an arriving alert has to know before it interrupts: an alert about
  // the conversation in front of the reader, at its latest activity, is telling
  // them what they are already watching.
  useEffect(() => {
    notifications.readingLatest(
      { kind: "task", deploymentId, threadId: props.threadId },
      focused && appForeground && atTail,
    );
  }, [appForeground, atTail, deploymentId, focused, notifications, props.threadId]);

  const inputQueue = threadDetail.inputQueue;
  const waiting = useWaitingInputs(hostClient, threadId, false);
  // A waiting message is held for editing only while its task is in front of
  // the reader: under another screen, out of view or in the background, it goes on.
  const editing = useWaitingEdit(
    hostClient,
    threadId,
    waiting,
    navigationFocused && inView && appForeground,
  );
  const [focusDraft, setFocusDraft] = useState(0);
  const [replyEditMessage, setReplyEditMessage] = useState<string | null>(null);
  const waitingEdit = editing.edit;
  useTabDockYield(tabDock && showing && waitingEdit !== null);
  const editingReply = waitingEdit !== null && waitingEdit.messageId === replyEditMessage;
  const drafts = client.drafts;
  const sendAsNew = useCallback(
    async (
      words: { readonly parts: readonly ContentPart[]; readonly text: string },
      keepPlaces = false,
    ) => {
      if (viewerUserId === null) return false;
      // Files go with it by reference; for a waiting edit, a page or app it named was that edit's alone.
      const attachments = words.parts.filter(
        (part): part is ArtifactContentPart => part.type === "artifact",
      );
      const places = keepPlaces ? words.parts.filter(isPlaceContentPart) : [];
      const complete = drafts.reserveEdit(deploymentId, viewerUserId, threadId);
      const kept = await complete((draft) => {
        const held = draft?.attachments ?? [];
        const combinedPlaces =
          places.length > 0
            ? places
                .reduce<readonly PlaceContentPart[]>(withPlace, draft?.places ?? [])
                .slice(0, maxDraftPlaces)
            : undefined;
        return {
          ...(words.text
            ? { text: draft?.text.trim() ? `${words.text}\n${draft.text}` : words.text }
            : {}),
          attachments: [
            ...attachments
              .filter((part) => !held.some((file) => file.attachmentId === part.artifactId))
              .map((part) => ({
                attachmentId: part.artifactId,
                localUri: null,
                mediaType: part.mediaType,
                name: part.name,
                sizeBytes: part.sizeBytes ?? 0,
                status: "staged" as const,
              })),
            ...held,
          ],
          ...(combinedPlaces ? { places: combinedPlaces } : {}),
        };
      });
      if (kept) setFocusDraft((value) => value + 1);
      return kept;
    },
    [deploymentId, drafts, threadId, viewerUserId],
  );

  const thread = snapshot.thread;
  const canRespond = threadDetail.synchronized && canRespondToRequests(snapshot);
  const environment = snapshot.environments.find(({ id }) => id === thread?.environmentId);
  const connectionLive = useShowsLive(props.hostClient.connection);
  const live = threadDetail.synchronized && connectionLive && environment?.status === "connected";
  const connectionReady = useConnectionReady(props.hostClient.connection);
  const anchorMessageId = props.messageId ?? null;
  // A voice conversation or a chat reads as messages, each reply's steps in its
  // Activity; a task keeps its whole trace in view, as a chat does while the
  // reader asks this screen for all of it.
  const history = useThreadHistory(
    hostClient,
    thread,
    { ...threadDetail, synchronized: showing && threadDetail.synchronized },
    {
      target: useMemo(
        () => (anchorMessageId === null ? null : { id: anchorMessageId }),
        [anchorMessageId],
      ),
    },
  );
  const { chat, conversational, earlier: earlierState, loadEarlier } = history;
  const opening = threadDetail.opening || (history.silent && history.opening);
  // Nothing of this task is on this phone, and nothing can be read until there is a connection.
  const unsaved = opening && threadDetail.savedStateRead && !connectionReady;
  // A failed read is asked again once the connection is back; it says nothing until then.
  const subscribeConnection = useCallback(
    (listener: () => void) => hostClient.connection.subscribe(listener),
    [hostClient],
  );
  const readyRevision = useSyncExternalStore(
    subscribeConnection,
    () => hostClient.connection.getSnapshot().readyRevision,
  );
  useEffect(() => setFailure(null), [readyRevision]);
  const latestRevision = useRef(readyRevision);
  latestRevision.current = readyRevision;
  const [anchorRetry, setAnchorRetry] = useState(0);
  const loadThrough = useCallback(
    (
      ref: { current: AnchorAttempt | null },
      id: string,
      throughItemId: string,
      onMissing: (retry: () => void) => void,
    ): void => {
      const run = (): void => {
        const startedAt = latestRevision.current;
        ref.current = { id };
        setFailure(null);
        const retryLater = () => {
          ref.current = { id, retryOn: startedAt };
          if (latestRevision.current !== startedAt) setAnchorRetry((count) => count + 1);
        };
        void hostClient
          .loadEarlierTranscript(threadId, { throughItemId })
          .then((landed) => {
            if (!landed && ref.current?.id === id) retryLater();
          })
          .catch((error) => {
            if (ref.current?.id !== id) return;
            if (
              (error as { code?: unknown } | null)?.code === "not_found" ||
              isMissingClientResource(classifyClientFailure(error))
            )
              onMissing(run);
            else {
              retryLater();
              setFailure(failedRead("that update", run));
            }
          });
      };
      run();
    },
    [hostClient, threadId],
  );
  // A task whose computer was removed can never run again; one whose origin ended takes no more
  // messages either. Either says so where the composer was.
  const computerRemoved = taskComputerRemoved({
    environmentId: thread?.environmentId,
    environments: snapshot.environments,
  });
  const endedMessage = thread?.endedOrigin
    ? taskOriginEndedMessage(thread.endedOrigin)
    : computerRemoved
      ? taskComputerRemovedSentence
      : null;
  const removedDevice =
    computerRemoved && thread
      ? removedDeviceForEnvironment(thread.environmentId, snapshot.removedDevices)
      : null;
  const taskComputer = useMemo(
    () =>
      environment && snapshot.voiceHistory === null
        ? executionComputerForEnvironment({
            environmentId: environment.id,
            environments: snapshot.environments,
            machines: snapshot.machines,
          })
        : null,
    [environment, snapshot.environments, snapshot.machines, snapshot.voiceHistory],
  );
  const {
    wakeComputer,
    waking,
    notice: wakeNotice,
  } = useWakeForPerson(props.hostClient, taskComputer);
  // A notification can open this pane before the task or its computer arrives.
  // This pane is keyed by task, so revealing it again is not another opening.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || !showing || !thread || !taskComputer) return;
    opened.current = true;
    if (thread.status !== "archived") wakeComputer();
  }, [showing, taskComputer, thread, wakeComputer]);
  const computerName = useMemo(
    () =>
      taskComputer &&
      showTaskComputerLabel({
        environmentId: taskComputer.environmentId,
        environments: snapshot.environments,
      })
        ? taskComputer.name
        : undefined,
    [snapshot.environments, taskComputer],
  );
  // Keep problems visible even with the title menu closed. Loading is not an outage.
  const computerPending =
    !snapshot.executionResourcesLoaded && !snapshot.executionResourcesUnreadable;
  // It can be the computer that everything waits for, so it need not be connected.
  const startHold = useThreadStartHold(
    threadDetail.synchronized && connectionLive && thread !== null
      ? threadStartWait({
          environments: snapshot.environments,
          runQueue: threadDetail.runQueue,
          thread,
        })
      : null,
    wakeNotice,
  );
  const mainComputerLine = useMainComputerNotice(hostClient);
  const computerHeld = mainComputerLine !== null;
  const connectionLabel =
    canRespond && computerRemoved && thread
      ? removedDevice
        ? removedDeviceLabel(removedDevice.name)
        : thread.runnerLabel.endsWith(" (removed)")
          ? thread.runnerLabel
          : `${thread.runnerLabel} was removed`
      : canRespond && taskComputer?.agentsStopped
        ? taskComputer.detail
        : canRespond &&
            !wakeNotice &&
            environment?.status === "disconnected" &&
            !computerPending &&
            !(computerHeld && taskComputer?.returning)
          ? (taskComputer?.returning ??
            `${taskComputer?.name ?? environment.name} ${taskComputer && wakesForTask(taskComputer) ? (startHold || waking ? "waking" : "asleep") : "offline"}`)
          : null;

  const continueOffer =
    thread && canRespond && snapshot.voiceHistory === null
      ? continueOnMainOffer({
          made: true,
          environments: snapshot.environments,
          automations: snapshot.automations,
          runQueue: threadDetail.runQueue,
          thread,
        })
      : null;
  const continueOnMain = useScreenAction(hostClient, "continue-on-main", {
    label: "continue this task there",
    done: "moved",
    happened: "the task moved",
    execute: (threadId: string) => hostClient.continueOnMainComputer(threadId),
  });

  const entries = threadDetail.entries;
  const isChat = thread?.chat === true;
  const recipient = isChat ? chatRecipient(thread.title) : null;
  const voiceThread = snapshot.voiceHistory !== null;
  const previousVoice = snapshot.voiceHistory === "previous";
  const currentCalls = snapshot.currentCalls;
  const onCall = useVoiceOn();
  // On a call the bar carries what needs the person, so the pane docks it nowhere else.
  const askedRequestId = useVoiceAskedRequest();
  // The same answer every surface gives: what this Thread is doing, and
  // which Run, if any, a Stop would reach.
  const activity =
    thread === null ? "idle" : threadActivity({ entries, runQueue: threadDetail.runQueue, thread });
  const outbox = hostMessageOutbox(hostClient);
  const withOutbox = useOutboxTranscript(outbox, threadId, entries, viewerUserId);
  const visible = useMemo(
    () =>
      withoutOwnAssignment(
        visibleTranscript(withOutbox, inputQueue, { conversation: conversational }),
        threadId,
      ),
    [conversational, inputQueue, threadId, withOutbox],
  );
  const hasQueuedInputs = Boolean(inputQueue?.items.length);
  // What a Stop held: Resume sends it on, as writing a new message does.
  const held = Boolean(
    inputQueue?.paused && hasQueuedInputs && thread !== null && thread.status !== "archived",
  );
  const startsRun =
    thread !== null && threadStartsRunForMessage({ runQueue: threadDetail.runQueue, thread });
  const local = useMemo(
    () => splitLocalMessages(visible, !conversational, hasQueuedInputs, startsRun),
    [conversational, hasQueuedInputs, startsRun, visible],
  );
  const conversation = local.transcript;
  const [deliveryNotice, setDeliveryNotice] = useState<ActionLineValue | null>(null);
  const deliveryControls = useDeliveryControls({
    entries: visible,
    hostClient,
    onNotice: setDeliveryNotice,
  });
  const inputQueuePaused = thread?.inputQueuePaused ?? false;
  const grouped = useMemo(
    () =>
      groupTranscriptEntries(conversation, {
        task: !conversational,
        chat,
        inputQueuePaused,
        startHold,
        assignments: snapshot.assignments,
      }),
    [chat, conversation, conversational, inputQueuePaused, startHold, snapshot.assignments],
  );
  // `groupTranscriptEntries` builds every group afresh, so one streamed delta
  // hands back a hundred new objects for a hundred rows that did not change. An
  // entry is only ever replaced when it changes, so a group standing on the same
  // entries is the same group — and handing the previous object back is the
  // whole of what lets a row decline to draw itself again.
  const heldGroups = useRef<readonly TranscriptGroup[]>(grouped);
  const groups = useMemo(() => {
    heldGroups.current = reuseUnchangedGroups(heldGroups.current, grouped);
    return heldGroups.current;
  }, [grouped]);
  const stopTarget =
    thread === null ? null : threadStopTarget({ runQueue: threadDetail.runQueue, thread });
  const workView = thread === null ? null : taskWorkView(thread);
  // A Voice conversation stops the reply it is giving; anything else, all it has at work.
  const stopsReply = thread?.purpose === "voice";
  const stoppable = stopTarget !== null || (!stopsReply && workView?.stoppable === true);
  const keptStop = useKeptComputerStop(hostClient, stopTarget?.id ?? null);
  const computers = useMemo<TranscriptComputers>(
    () => ({ hostClient, kept: keptStop, machines: snapshot.machines }),
    [hostClient, keptStop, snapshot.machines],
  );
  // The rows the list draws, under the keys it draws them by. A conversation
  // leaves out a turn with nothing of its own to show before the air between
  // rows is measured, so the person's messages on either side of it sit together.
  // A turn kept only for its work on a Mac is drawn while its line is: a Mac this
  // reader is not shown, or a session gone with no Stop of theirs to keep, has none.
  const drawn = useMemo(
    () =>
      conversational
        ? conversationRows(groups, {
            atComputer: (turn) => computerLine(turn, computers, live) !== null,
            live,
            waitingRequests: snapshot.waitingRequests,
            chat,
          })
        : groups.map((group) => ({ group, key: group.key })),
    [chat, computers, conversational, groups, live, snapshot.waitingRequests],
  );
  const canLoadEarlier = threadDetail.hasMore;

  // A link may name the Request it is about. A Request still pending is docked
  // in the composer, which is already on screen; one already answered left its
  // record, an answered question as its own row and any other among the steps
  // of the turn that asked it, and the link goes there.
  const { onOpenThread, requestId } = props;
  const receiptId = useMemo(() => {
    if (requestId === null) return null;
    for (const group of groups) {
      if (group.kind === "question" && group.entry.requestId === requestId) return group.entry.id;
      if (group.kind !== "turn") continue;
      const receipt = group.turn.work.find(
        (entry) => entry.kind === "request" && entry.requestId === requestId,
      );
      if (receipt !== undefined) return receipt.id;
    }
    return null;
  }, [groups, requestId]);
  const revealed = useRef<string | null>(null);

  /**
   * The exact update a notification or link named.
   *
   * Extends history backward while staying attached to the live tail, then puts
   * the reader on that message with tail-follow off so arriving work does not
   * pull them away from what they came to read.
   */
  const anchored = useRef<AnchorAttempt | null>(null);
  useEffect(() => {
    if (
      !threadDetail.synchronized ||
      anchorMessageId === null ||
      anchorSettled(anchored.current, anchorMessageId, readyRevision)
    )
      return;
    follow(false);
    loadThrough(anchored, anchorMessageId, anchorMessageId, (retry) => {
      const gap = missingWorkAfterRestore(snapshot.restoredFrom);
      setFailure(
        gap ? { key: anchorMessageId, text: gap, tone: "muted" } : failedRead("that update", retry),
      );
    });
  }, [
    anchorMessageId,
    anchorRetry,
    follow,
    loadThrough,
    readyRevision,
    snapshot.restoredFrom,
    threadDetail.synchronized,
  ]);
  const anchor = useMemo(
    () =>
      anchorMessageId === null
        ? null
        : linkedPlace(anchorMessageId, { conversational, drawn, groups }),
    [anchorMessageId, conversational, drawn, groups],
  );
  const anchorShown = useRef<string | null>(null);
  const receipt = useMemo(
    () => (receiptId === null ? null : linkedPlace(receiptId, { conversational, drawn, groups })),
    [conversational, drawn, groups, receiptId],
  );
  // The oldest turn loaded may still be missing its start, on the page before
  // it. Drawn now, that page would grow it in place under a reader near the
  // top, which no scroll anchor can hold still, so it waits for that page.
  // A link into it, or a list with nothing else to show, draws it, and a turn
  // once drawn stays drawn: the Run it belongs to names it across pages.
  const shownHead = useRef<{ readonly key: string; readonly runId: string | null } | null>(null);
  const head = drawn[0]?.group;
  const heldHead =
    canLoadEarlier &&
    drawn.length > 1 &&
    head?.kind === "turn" &&
    anchor?.index !== 0 &&
    receipt?.index !== 0 &&
    !(
      shownHead.current !== null &&
      (head.key === shownHead.current.key ||
        (head.turn.runId !== null && head.turn.runId === shownHead.current.runId))
    )
      ? 1
      : 0;
  if (heldHead === 0 && head?.kind === "turn") {
    shownHead.current = { key: head.key, runId: head.turn.runId };
  }

  const publishRows = useWorkspaceItems(threadId, inView && !voiceThread);
  const onCallRef = useRef(onCall);
  onCallRef.current = onCall;
  const lastViewable = useRef<readonly { item: TranscriptItem }[]>([]);
  const publishViewable = useCallback(
    (viewableItems: readonly { item: TranscriptItem }[]) => {
      publishRows(
        viewableItems.flatMap(({ item }) =>
          item.kind === "group" ? transcriptReferences(item.group) : [],
        ),
      );
    },
    [publishRows],
  );
  useEffect(() => {
    if (onCall) publishViewable(lastViewable.current);
  }, [onCall, publishViewable]);
  const onVisibleItems = useCallback(
    ({ viewableItems }: { viewableItems: readonly { item: TranscriptItem }[] }) => {
      lastViewable.current = viewableItems;
      if (onCallRef.current) publishViewable(viewableItems);
      const first = viewableItems[0]?.item.key;
      const position = above.current;
      if (position.first === first) return;
      position.first = first;
      position.count = rowsAbove(position.rows, first);
    },
    [publishViewable],
  );
  const pendingRequest =
    requestId !== null && (threadDetail.requests ?? []).some((request) => request.id === requestId);
  // An answer not loaded yet is loaded by extending history backward while staying tail-anchored.
  // One the Host no longer holds ends the link; nothing is paged through.
  const soughtReceipt = useRef<AnchorAttempt | null>(null);
  useEffect(() => {
    if (
      requestId === null ||
      revealed.current === requestId ||
      receiptId !== null ||
      pendingRequest ||
      !threadDetail.synchronized ||
      anchorSettled(soughtReceipt.current, requestId, readyRevision)
    )
      return;
    loadThrough(soughtReceipt, requestId, `request:${requestId}`, () => {
      revealed.current = requestId;
    });
  }, [
    anchorRetry,
    loadThrough,
    pendingRequest,
    readyRevision,
    receiptId,
    requestId,
    threadDetail.synchronized,
  ]);

  // The navigation bar carries the task's name, where it works and its state,
  // and it is fed primitives rather than the Thread: a title that has not
  // changed must not rebuild a header while the transcript streams under it.
  const headerTitle = snapshot.earlierCalls
    ? earlierCallsLabel(snapshot.earlierCalls)
    : (thread?.title ?? null);
  const icon = thread?.icon ?? null;
  const markColor = thread?.color ?? null;
  // The split heading's own width, which the title's menu is sized to.
  // Held while it reads the same, so the bar rebuilds only when the task moves.
  const heldTask = useRef<TaskHeading | null>(null);
  const task = useMemo(() => {
    const next = snapshot.task;
    if (!sameTaskHeading(heldTask.current, next)) heldTask.current = next;
    return heldTask.current;
  }, [snapshot, threadId]);
  // Held while it names the same conversation, so the list's header is not rebuilt as it streams.
  const found = snapshot.requester;
  const requesterThreadId = found?.threadId ?? null;
  const requesterTitle = found?.title ?? null;
  const requester = useMemo(
    () =>
      requesterThreadId === null || requesterTitle === null
        ? null
        : { threadId: requesterThreadId, title: requesterTitle },
    [requesterThreadId, requesterTitle],
  );
  const { showWhole: setWhole } = history;
  const whole = isChat && history.whole;
  const showWhole = useCallback(
    (next: boolean): void => {
      setWhole(next);
      follow(true);
    },
    [follow, setWhole],
  );
  const backToChat = useCallback(() => showWhole(false), [showWhole]);
  const turning = useFadeOnTurn(whole);
  useEffect(() => {
    onHeader?.({
      computerName,
      connectionLabel,
      task,
      title: headerTitle ?? "Thread",
      icon,
      color: markColor,
      isVoice: voiceThread,
      ...(isChat ? { chat: { whole, show: showWhole } } : {}),
    });
  }, [
    computerName,
    connectionLabel,
    headerTitle,
    onHeader,
    task,
    icon,
    markColor,
    voiceThread,
    isChat,
    whole,
    showWhole,
  ]);

  // The reader's choices survive rows leaving the list's mounted window, and
  // subscribing per row means toggling one redraws only that row.
  const [openRows] = useState(() => new OpenRowsStore());
  const inPlaceResize = useRef<"opening" | "closing" | null>(null);
  const toggleRow = useCallback(
    (rowKey: string, open: boolean, inPlace?: boolean) => {
      inPlaceResize.current = inPlace ? (open ? "closing" : "opening") : null;
      openRows.toggle(rowKey, open);
    },
    [openRows],
  );
  const openStep = useCallback(
    (entryId: string) => navigation.navigate("ThreadStep", { deploymentId, entryId, threadId }),
    [deploymentId, navigation, threadId],
  );
  const openActivity = useCallback(
    (turnKey: string, messageId?: string) =>
      navigation.navigate("ConversationActivity", {
        deploymentId,
        threadId,
        turnKey,
        ...(messageId === undefined ? {} : { messageId }),
      }),
    [deploymentId, navigation, threadId],
  );
  // The reply under way opens the latest Activity: that reply's, and still
  // that reply's once it has landed.
  const openLatestActivity = useCallback(
    () => navigation.navigate("ConversationActivity", { deploymentId, threadId }),
    [deploymentId, navigation, threadId],
  );
  // Puts the reader where a link points, and opens the Activity holding it.
  const reveal = useCallback(
    (place: LinkedPlace, entryId: string): void => {
      if (place.index >= 0) {
        scrollAttempts.current = 0;
        follow(false);
        listRef.current?.scrollToIndex({
          animated: false,
          index: place.index - heldHead,
          viewPosition: 0.5,
        });
      }
      const { openKey } = place;
      if (openKey !== null) openRows.set(openKey, true);
      if (place.activityKey !== null) openActivity(place.activityKey, entryId);
    },
    [follow, heldHead, openActivity, openRows],
  );
  useEffect(() => {
    if (anchorMessageId === null || anchor === null || anchorShown.current === anchorMessageId) {
      return;
    }
    // A sheet opens over the screen in front of the reader, never under it.
    if (anchor.activityKey !== null && !focused) return;
    anchorShown.current = anchorMessageId;
    reveal(anchor, anchorMessageId);
  }, [anchor, anchorMessageId, focused, reveal]);
  const transcriptMounted = thread !== null;
  const revealReceipt = useCallback(() => {
    if (requestId === null || revealed.current === requestId) return;
    // A Request still waiting is shown in the composer, and that spends the
    // link: its answer landing later, given here or anywhere, moves nothing.
    if (pendingRequest) {
      revealed.current = requestId;
      return;
    }
    if (
      !transcriptMounted ||
      dragging.current ||
      receipt === null ||
      receiptId === null ||
      (receipt.index >= 0 && listRef.current === null) ||
      (receipt.activityKey !== null && !focused)
    )
      return;
    reveal(receipt, receiptId);
    revealed.current = requestId;
  }, [dragging, focused, pendingRequest, receipt, receiptId, requestId, reveal, transcriptMounted]);
  useEffect(revealReceipt, [revealReceipt]);
  // A chip opens exactly the page or app it names, pushed so Back returns to
  // where it was opened; one already in front is left as it is.
  const surfaceTurns = useMemo(
    () =>
      new Map(
        conversationActivities(groups).flatMap(({ keys, turn }) =>
          keys.map((key) => [key, turn] as const),
        ),
      ),
    [groups],
  );
  const showTab = props.withPage?.showTab ?? null;
  const showTabHere = useShowTab(deploymentId, threadId);
  const openPlace = useOpenPlace(deploymentId, threadId);
  // Beside a page, a page chip turns that page rather than stacking another.
  const openSurface = useCallback(
    (destination: TabDestination) => {
      const page = hostClient.getSnapshot().tabs.get(destination.tabId)?.kind === "page";
      if (page && showTab !== null) showTab(destination.tabId);
      else openPlace(destination);
    },
    [hostClient, openPlace, showTab],
  );
  const appTabs = useMemo<TranscriptAppTabs>(() => ({ show: showTabHere }), [showTabHere]);
  const listPlaces = useCallback(
    (places: readonly NamedPlace[]) =>
      navigation.navigate("ReplyPlaces", { deploymentId, places, threadId }),
    [deploymentId, navigation, threadId],
  );
  const surfaces = useMemo<TranscriptSurfaces>(
    () => ({ hostClient, list: listPlaces, open: openSurface, threadId, turns: surfaceTurns }),
    [hostClient, listPlaces, openSurface, surfaceTurns, threadId],
  );
  /** Quotes a reply into this conversation's own composer, unsent. */
  const replyWith = useCallback(
    (message: MessageEntry): void => {
      if (viewerUserId === null) return;
      void drafts
        .writeDraftQuote(deploymentId, viewerUserId, threadId, draftQuoteFrom(message))
        .then(
          () => setFocusDraft((value) => value + 1),
          () => setDeliveryNotice(issueLine({ code: "draft-unsaved" }, `quote:${Date.now()}`)),
        );
    },
    [deploymentId, drafts, threadId, viewerUserId],
  );

  const incomingMessages = useMemo(
    () => incomingTranscriptMessages(conversation, viewerUserId, conversational, chat),
    [chat, conversation, conversational, viewerUserId],
  );
  const observed = useMemo(
    () => observedPosition(conversation, conversational, chat),
    [chat, conversation, conversational],
  );
  useEffect(() => {
    if (tail.current.follows) {
      seenSequence.current = observed;
      setPendingMessages(0);
      return;
    }
    const seen = seenSequence.current;
    setPendingMessages(
      seen === null
        ? 0
        : incomingMessages.filter((message) => BigInt(message.position) > BigInt(seen)).length,
    );
  }, [atTail, incomingMessages, observed]);
  const dockableWaiting = useMemo(
    () =>
      askedRequestId === null
        ? snapshot.waitingRequests
        : snapshot.waitingRequests.filter(({ request }) => request.id !== askedRequestId),
    [askedRequestId, snapshot.waitingRequests],
  );
  const dockableRequests = useMemo(
    () =>
      askedRequestId === null
        ? threadDetail.requests
        : threadDetail.requests.filter(({ id }) => id !== askedRequestId),
    [askedRequestId, threadDetail.requests],
  );
  const taskScope = useMemo<TaskScope>(
    () => ({
      focused,
      hostClient,
      log: whole,
      threadId,
      // Pushed, not navigated: navigating to the Thread route from a Thread
      // replaces this one's params, and back would skip past the conversation.
      onViewWork: (workerThreadId: string) =>
        navigation.dispatch(
          StackActions.push("Thread", { deploymentId, threadId: workerThreadId }),
        ),
      onOpenSubagent: (parentThreadId: string, nodeId: string) =>
        navigation.dispatch(
          StackActions.push("Subagent", { deploymentId, nodeId, threadId: parentThreadId }),
        ),
    }),
    [deploymentId, focused, hostClient, navigation, threadId, whole],
  );
  // Which helper groups and phases the reader opened or closed, and which
  // cards stood outside a fold, for as long as this pane lives.
  const agentMemory = useRef(new Map<string, boolean>()).current;
  const openRunningNow = useCallback(
    () => navigation.navigate("RunningNow", { deploymentId, threadId }),
    [deploymentId, navigation, threadId],
  );
  // What the jump pill says while the reader is away from a turn at work on
  // their Mac: that is where its Stop is.
  const computerNow = useMemo(
    () => (live ? threadComputerUseNow(groups, snapshot.machines) : null),
    [groups, live, snapshot.machines],
  );
  const jumpToMac = computerNow !== null ? computerUseNowSummary(computerNow) : null;
  const openSource = useCallback(
    (sourceThreadId: string) => {
      if (sourceThreadId === threadId) return;
      onOpenThread(sourceThreadId);
    },
    [onOpenThread, threadId],
  );
  // Access capabilities follow the engine that will enforce them.
  const placements = useMemo(() => {
    const offered = threadPlacementOptions(snapshot.environments, snapshot.harnesses);
    return computerHeld ? offered.map(quietReturn) : offered;
  }, [computerHeld, snapshot.environments, snapshot.harnesses]);
  const placement =
    placements.find((option) => option.harnessInstanceId === thread?.harnessInstanceId) ?? null;
  const limitRecovery = useUsageLimitRecovery({
    entries,
    hasPendingRequest: dockableRequests.some(({ status }) => status === "pending"),
    heldCount: held ? inputQueue!.items.length : 0,
    placements,
    thread,
  });
  const usageAlternative = useMemo(
    () => (thread === null ? null : usageLimitAlternative(placements, thread)),
    [placements, thread],
  );
  const threadRuns = useMemo(
    () => threadDetail.runQueue.filter((run) => run.threadId === threadId),
    [threadDetail.runQueue, threadId],
  );
  const usageAlternativeBlocked = !canRespond || mutationOwner !== null || threadRuns.length > 0;
  const usageLimit = useMemo(
    () =>
      limitRecovery !== null && !voiceThread && endedMessage === null
        ? {
            canRespond,
            model: limitRecovery,
            // Included AI also offers API keys. SetupAi only offers plans.
            signIn: () =>
              limitRecovery.included
                ? navigation.navigate("SettingsAI", { deploymentId })
                : navigation.navigate("SetupAi", { add: true, deploymentId }),
            switchAccount:
              usageAlternative && thread
                ? {
                    disabled: usageAlternativeBlocked,
                    run: async () => {
                      const claim = mutationGate.acquire("settings");
                      if (claim === null) return;
                      await applyTaskExecution(
                        hostClient,
                        thread,
                        usageLimitRecoverySelection(usageAlternative, thread.modelSelection),
                        placements,
                      ).finally(() => mutationGate.release(claim));
                    },
                    title: placementAccountTitle(usageAlternative),
                  }
                : null,
          }
        : null,
    [
      canRespond,
      deploymentId,
      endedMessage,
      hostClient,
      limitRecovery,
      mutationGate,
      navigation,
      thread,
      threadId,
      usageAlternative,
      usageAlternativeBlocked,
      voiceThread,
    ],
  );
  const heldByLimit = usageLimit?.model.holdsMessages === true;
  // A conversation goes on with the next message. Only what a chat's queue holds needs Resume.
  const resumed =
    thread === null || voiceThread || (conversational && !(chat && held))
      ? null
      : threadResume({
          entries,
          heldCount: held ? inputQueue!.items.length : 0,
          limited: heldByLimit && held,
          pendingRequest: dockableRequests.some(({ status }) => status === "pending"),
          thread,
        });
  const resumable = resumed !== null;
  const resumeRunId = resumed?.runId;
  const resume = useMemo(
    () =>
      resumable
        ? resumeRunId
          ? { ...(heldByLimit ? { limited: true as const } : {}), runId: resumeRunId }
          : {}
        : null,
    [heldByLimit, resumable, resumeRunId],
  );
  // The composer redraws for these alone, never for a task's every streamed event.
  const choice = useMemo(
    () =>
      thread && {
        accessMode: thread.accessMode,
        environmentId: thread.environmentId,
        harnessInstanceId: thread.harnessInstanceId,
        id: thread.id,
        modelLabel: thread.modelLabel,
        modelSelection: thread.modelSelection,
        nextExecution: thread.nextExecution,
        runnerLabel: thread.runnerLabel,
      },
    [
      thread?.accessMode,
      thread?.environmentId,
      thread?.harnessInstanceId,
      thread?.id,
      thread?.modelLabel,
      thread?.modelSelection,
      thread?.nextExecution,
      thread?.runnerLabel,
    ],
  );
  const executionResources = useMemo(
    () => ({
      loaded: snapshot.executionResourcesLoaded,
      reconnecting,
      unreadable: snapshot.executionResourcesUnreadable,
    }),
    [reconnecting, snapshot.executionResourcesLoaded, snapshot.executionResourcesUnreadable],
  );
  const usageLimitRun = useMemo(() => latestUsageLimitRun(entries), [entries]);
  const usageNotice = useMemo(
    () =>
      !voiceThread || thread === null || viewerUserId === null || usageLimit !== null
        ? null
        : usageLimitNotice({
            ...(usageLimitRun ? { entries: [usageLimitRun] } : {}),
            placements,
            scope: { deploymentId, userId: viewerUserId },
            selection: thread,
          }),
    [deploymentId, placements, thread, usageLimit, usageLimitRun, viewerUserId, voiceThread],
  );
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<TranscriptItem>) =>
      item.kind === "working" ? (
        <WorkingIndicator indicator={item.indicator} live={live} />
      ) : (
        <TranscriptRowItem
          activityKey={item.activityKey}
          continued={item.continued}
          conversational={conversational}
          group={item.group}
          highlightRequestId={requestId}
          live={live}
          onOpenActivity={conversational ? openActivity : undefined}
          onOpenReplyUnderWay={conversational ? openLatestActivity : undefined}
          onOpenSource={openSource}
          onOpenStep={openStep}
          onReply={conversational && !voiceThread ? replyWith : undefined}
          onToggleOpen={toggleRow}
          openRows={openRows}
          outcome={item.outcome}
          reveal={anchorMessageId ?? receiptId}
          spacingTop={item.spacingTop}
          time={item.time}
          viewerUserId={viewerUserId}
          voiceThread={voiceThread}
        />
      ),
    [
      anchorMessageId,
      conversational,
      live,
      openActivity,
      openLatestActivity,
      openRows,
      openSource,
      openStep,
      receiptId,
      replyWith,
      requestId,
      toggleRow,
      viewerUserId,
      voiceThread,
    ],
  );

  const workLine = workView?.line ?? null;
  const indicator = useMemo(
    () =>
      threadActivityIndicator(activity, {
        conversation: conversational,
        groups,
        startHold,
        workLine,
      }),
    [activity, conversational, groups, startHold, workLine],
  );
  // How each task this Thread finished ended, held while it reads the same.
  const heldOutcomes = useRef<ReadonlyMap<string, TaskOutcome>>(new Map());
  const outcomes = useMemo(() => {
    const next = snapshot.outcomes;
    if (!sameTaskOutcomes(heldOutcomes.current, next)) heldOutcomes.current = next;
    return heldOutcomes.current;
  }, [snapshot, threadId]);
  const items = useMemo(() => {
    let previous: TranscriptVoice | null = null;
    const places = conversational
      ? conversationPlaces(
          drawn.map(({ group }) => group),
          viewerUserId,
          Date.now(),
        )
      : null;
    const activityKeys = conversational ? replyActivityKeys(groups) : null;
    // A task's ending goes under the last stretch of the Run it ended with,
    // inside that row, so rows stay one to one with the groups links count.
    const lastTurn = new Map<string, number>();
    drawn.forEach(({ group }, index) => {
      if (group.kind !== "turn") return;
      if (group.turn.runId !== null) lastTurn.set(group.turn.runId, index);
      for (const run of group.turn.responseRuns ?? [])
        if (run.runId) lastTurn.set(run.runId, index);
    });
    const endings = new Map<number, TaskOutcome>();
    for (const [runId, outcome] of outcomes) {
      const index = lastTurn.get(runId);
      if (index !== undefined) endings.set(index, outcome);
    }
    const rows: TranscriptItem[] = drawn.map(({ group, key }, index) => {
      const voice = transcriptVoice(group, viewerUserId);
      const place = places?.[index];
      const spacingTop =
        place === undefined
          ? transcriptSpacing(previous, voice)
          : index === 0
            ? 0
            : place.joined
              ? bubble.gap
              : bubble.groupGap;
      previous = voice;
      return {
        activityKey: activityKeys?.get(group.key) ?? null,
        continued: place?.continued === true,
        group,
        key,
        kind: "group" as const,
        outcome: endings.get(index) ?? null,
        spacingTop,
        time: place?.time ?? null,
      };
    });
    // A task with nothing to draw but its own row's "Working" says why it is empty instead.
    if (indicator !== null && !(unsaved && rows.length === 0))
      rows.push({ indicator, key: "working", kind: "working" });
    // Spaced as if the held turn were drawn, so drawing it later changes nothing below it.
    return heldHead === 0 ? rows : rows.slice(heldHead);
  }, [conversational, drawn, groups, heldHead, indicator, outcomes, unsaved, viewerUserId]);
  useLayoutEffect(() => {
    const position = above.current;
    position.rows = items;
    position.count = rowsAbove(items, position.first);
    // Compare the prefix above the *previous* sample, so crossing a row as the
    // reader scrolls does not look like a change of content.
    position.revision = position.sampledRevision;
    for (let index = 0; index < position.sampledCount; index++) {
      const row = items[index];
      if (row === undefined || drawnAs(row) !== drawnAs(position.sampledRows[index]!)) {
        position.revision++;
        break;
      }
    }
  }, [items]);

  // Sending a message while scrolled up returns the reader to the live tail. Track every seen
  // send key so deleting a newer local message does not treat an older remaining one as a send.
  const seenLocalSendKeys = useRef<Set<string> | null>(null);
  const localSendKeys = useMemo(() => {
    const keys: string[] = [];
    for (const entry of visible) {
      if (entry.kind === "message" && entry.localDelivery !== undefined)
        keys.push(entry.clientSendKey ?? entry.id);
    }
    return keys;
  }, [visible]);
  useEffect(() => {
    const seen = seenLocalSendKeys.current;
    if (seen === null) {
      seenLocalSendKeys.current = new Set(localSendKeys);
      return;
    }
    let added = false;
    for (const key of localSendKeys) {
      if (!seen.has(key)) {
        seen.add(key);
        added = true;
      }
    }
    if (added) {
      anchorShown.current = anchorMessageId;
      revealed.current = requestId;
      releasePlace();
      follow(true);
      scrollToLatest(false);
    }
  }, [anchorMessageId, follow, localSendKeys, releasePlace, requestId, scrollToLatest]);

  const showResumeHint =
    held && !heldByLimit && !usageLimit?.model.scheduled && canRespond && endedMessage === null;
  const queueFooter = useMemo(
    () =>
      // An open edit stays drawn whatever the queue says, so its words are never lost.
      choice !== null &&
      !conversational &&
      (waiting !== null || editing.edit !== null || local.afterQueue.length > 0) ? (
        <WaitingInputs
          canRespond={canRespond && !editingReply}
          editing={editingReply ? { ...editing, edit: null } : editing}
          hostClient={hostClient}
          items={waiting ?? noWaiting}
          local={local.afterQueue}
          onOpenThread={props.onOpenThread}
          paused={inputQueue?.paused ?? false}
          resumable={showResumeHint}
          choice={choice}
          placements={placements}
          threadId={threadId}
          transcript={withOutbox}
          viewerUserId={viewerUserId}
        />
      ) : null,
    [
      choice,
      conversational,
      inputQueue,
      waiting,
      editing,
      editingReply,
      canRespond,
      showResumeHint,
      hostClient,
      local.afterQueue,
      withOutbox,
      placements,
      props.onOpenThread,
      threadId,
      viewerUserId,
    ],
  );
  const passwordsOffer = useMemo(() => passwordsSetupOffer(groups), [groups]);
  const loadMoreSubagents = useCallback(
    function loadMoreSubagents() {
      void hostClient
        .loadMoreOverlays(threadId, "nodes")
        .catch(() => setFailure(failedRead("more activity", loadMoreSubagents)));
    },
    [hostClient, threadId],
  );
  const loadMoreRequests = useCallback(() => {
    void hostClient.loadMoreOverlays(threadId, "requests").catch(() => undefined);
  }, [hostClient, threadId]);
  const loadWaitingMessages = useCallback(
    function loadWaitingMessages() {
      setFailure(null);
      void hostClient
        .loadThreadInputQueue(threadId)
        .catch(() => setFailure(failedRead("waiting messages", loadWaitingMessages)));
    },
    [hostClient, threadId],
  );
  const listFooter = useMemo(
    () => (
      <>
        {threadDetail.inputQueueError !== undefined ? (
          <AnswerPill
            tone="secondary"
            label="Try loading waiting messages again"
            onPress={loadWaitingMessages}
          />
        ) : null}
        {queueFooter}
        {threadDetail.moreNodes ? (
          <AnswerPill tone="secondary" label="Show more subagents" onPress={loadMoreSubagents} />
        ) : null}
      </>
    ),
    [
      deploymentId,
      hostClient,
      loadMoreSubagents,
      loadWaitingMessages,
      onCall,
      passwordsOffer,
      queueFooter,
      threadDetail.inputQueueError,
      threadDetail.moreNodes,
      viewerUserId,
      voiceThread,
    ],
  );
  const popUps = usePopUps();
  const inViewRef = useRef(inView);
  inViewRef.current = inView;
  const saveBeforeRewind = useCallback(
    async (source: MessageView): Promise<boolean> => {
      if (viewerUserId === null) return false;
      const scope = hostClient.connection.getSnapshot().scope;
      if (!scope || scope.deploymentId !== deploymentId || scope.viewerId !== viewerUserId) {
        return false;
      }
      const outbox = hostMessageOutbox(hostClient);
      const isQueued = (revision: string) => {
        if (outbox === null) return false;
        const outboxState = outbox.getSnapshot();
        if (outboxState.loading || outboxState.issue !== null) return true;
        const sendKey = draftSendKey(scope, threadId, revision);
        return outboxState.messages.some((entry) => entry.localId === sendKey);
      };
      const kept = await drafts.saveRewind(deploymentId, viewerUserId, threadId, source, {
        isQueued,
      });
      if (!kept) return false;
      const afterScope = hostClient.connection.getSnapshot().scope;
      if (
        !afterScope ||
        afterScope.deploymentId !== deploymentId ||
        afterScope.viewerId !== viewerUserId ||
        clientScopeKey(afterScope) !== clientScopeKey(scope)
      ) {
        return false;
      }
      setFocusDraft((value) => value + 1);
      return true;
    },
    [deploymentId, drafts, hostClient, threadId, viewerUserId],
  );
  const rewindRestore = useMemo(() => ({ saveBeforeRewind }), [saveBeforeRewind]);
  const historyActions = useTaskHistory(
    hostClient,
    threadId,
    thread,
    (...args) => {
      if (navigation.isFocused() && inViewRef.current) onOpenThread(...args);
    },
    popUps.failed,
    (accept) =>
      Alert.alert(rewindQuestion, rewindDescription, [
        { text: "Cancel", style: "cancel" },
        { text: rewindAction, onPress: accept },
      ]),
    rewindRestore,
  );
  const copyNotice = historyActions?.opening ?? (thread ? forkNotice(thread) : null);
  const listHeader = useMemo(
    () => (
      <>
        {thread?.forkedFrom && !thread.forkedFrom.copyMessageId ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenThread(thread.forkedFrom!.threadId)}
          >
            <AppText role="secondary">Forked from {thread.forkedFrom.title}</AppText>
          </Pressable>
        ) : null}
        <ThreadHeader
          earlier={canLoadEarlier || earlierState === "loading" ? earlierState : null}
          onLoadEarlier={loadEarlier}
          onOpenRequester={openSource}
          requester={requester}
        />
      </>
    ),
    [
      thread?.forkedFrom,
      onOpenThread,
      canLoadEarlier,
      earlierState,
      loadEarlier,
      openSource,
      requester,
    ],
  );

  // The reply can finish growing under a finger, with no further layout after release.
  const pinAfterDrag = useRef(false);
  const keepPinned = useCallback((): void => {
    if (!tail.current.follows) return;
    if (dragging.current) pinAfterDrag.current = true;
    else if (flinging.current && gesture.current === "older") {
      const { content, inset, viewport } = extent.current;
      if (content + inset - viewport > tail.current.offset + 1) follow(false);
    } else scrollToLatest(false);
  }, [dragging, follow, scrollToLatest]);
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      const { content, inset, viewport } = extent.current;
      extent.current.content = height;
      // A taller question or message should grow below its first line. Following the
      // new bottom here could push the very words being read offscreen.
      const resize = inPlaceResize.current;
      inPlaceResize.current = null;
      if (resize && viewport > 0) {
        const atFoot = height + inset - viewport <= tail.current.offset + 1;
        if (resize === "opening" && height > content && !atFoot) follow(false);
        if (resize === "closing" && height < content && atFoot) follow(true);
      }
      keepPinned();
    },
    [follow, keepPinned],
  );
  const onListLayout = useCallback(
    (event: LayoutChangeEvent) => {
      extent.current.viewport = event.nativeEvent.layout.height;
      keepPinned();
    },
    [keepPinned],
  );
  const onMomentumScrollBegin = useCallback(() => {
    flinging.current = true;
    scrolling.onScroll();
  }, [scrolling]);
  const onMomentumScrollEnd = useCallback(() => {
    flinging.current = false;
    scrolling.onScroll();
  }, [scrolling]);
  const onScrollBeginDrag = useCallback(() => {
    scrolling.onScrollBeginDrag();
    flinging.current = false;
    gesture.current = null;
  }, [scrolling]);
  const onEndDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent> | GestureResponderEvent) => {
      scrolling.onScrollEndDrag();
      revealReceipt();
      const pending = pinAfterDrag.current;
      pinAfterDrag.current = false;
      if (!tail.current.follows) return;

      // Release can precede the last scroll sample and the first frame of a fling.
      // A cancelled touch has no scroll metrics, so keep its last sampled position.
      const native = event?.nativeEvent;
      const release = native && "contentOffset" in native ? native : undefined;
      const previous = tail.current.offset;
      const offset = release?.contentOffset.y ?? previous;
      const { content, inset, viewport } = extent.current;
      const end = content + inset - viewport;

      // Android reports finger velocity, iOS reports scroll velocity.
      const velocity = release?.velocity?.y ?? 0;
      const upward = Platform.OS === "android" ? velocity > 0 : velocity < 0;
      const target = release?.targetContentOffset?.y;
      if (release) {
        // A flick can leave the foot after release, before its first scroll sample.
        // A bounce whose destination is the foot is still following.
        const earlier = target === undefined ? upward : target < offset && target < end - 1;
        if (end > 1 && earlier) gesture.current = "older";
        else if (gesture.current === "older") gesture.current = null;
      }
      if (!pending) return;
      tail.current.offset = offset;
      if (end <= offset + 1) return;
      if (offset < previous || upward || (target ?? offset) < offset) follow(false);
      else scrollToLatest(false);
    },
    [follow, revealReceipt, scrolling, scrollToLatest],
  );
  // FlatList estimates the row until it has measured it; retry once layout catches up.
  const onScrollToIndexFailed = useCallback(
    ({ averageItemLength, index }: { averageItemLength: number; index: number }) => {
      if (dragging.current) return;
      listRef.current?.scrollToOffset({ animated: false, offset: averageItemLength * index });
      if (scrollAttempts.current < 3) {
        scrollAttempts.current += 1;
        if (scrollRetry.current !== null) clearTimeout(scrollRetry.current);
        scrollRetry.current = setTimeout(() => {
          if (!dragging.current)
            listRef.current?.scrollToIndex({ animated: false, index, viewPosition: 0.5 });
        }, 150);
      }
    },
    [dragging],
  );

  useThreadVisits(hostClient, threadId, focused && appForeground);

  // A task removed while open, here or on another device, is left as soon as
  // it is in front again; one never on this Host is left at once.
  const gone = thread === null && snapshot.lookup === "missing";
  const leftGone = useRef(false);
  const onGone = props.onGone;
  useEffect(() => {
    if (!gone) leftGone.current = false;
    else if (navigationFocused && !leftGone.current) {
      leftGone.current = true;
      onGone();
    }
  }, [gone, navigationFocused, onGone]);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>): void => {
      scrolling.onScroll();
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      const max = contentSize.height + extent.current.inset - layoutMeasurement.height;
      // Only the reader's own finger, and the fling it releases, decide whether
      // they follow. The list also moves by itself — rows measured after the
      // jump to the end, a page arriving above, the dock growing as a Request
      // docks — and each of those changes the content or the list's size, which
      // `keepPinned` answers.
      // The reader's motion is read only between two events over the same rows laid out the same
      // way: a change of rows (given up above, which moves the offset to hold the reader's place,
      // whatever the content's height comes to) is no motion of theirs, nor is a bounce past either
      // edge springing back.
      const position = above.current;
      const sameContent =
        position.sampledRevision === position.revision &&
        position.viewport === layoutMeasurement.height;
      position.sampledRows = position.rows;
      position.sampledCount = position.count;
      position.sampledRevision = position.revision;
      position.viewport = layoutMeasurement.height;
      const reading = tail.current;
      if (!dragging.current && !flinging.current) {
        reading.offset = contentOffset.y;
        return;
      }
      const limit = Math.max(max, 0);
      // The gesture's direction, read from samples over the same rows above the reader. A sample a
      // layout change made unreadable (rows updating above them as a Run streams) keeps it. Only a
      // reader known to read on down asks for nothing: a page asked for in doubt adds history and
      // takes nothing away.
      const moved =
        Math.min(Math.max(contentOffset.y, 0), limit) -
        Math.min(Math.max(reading.offset, 0), limit);
      if (sameContent && moved !== 0) gesture.current = moved < 0 ? "older" : "newer";
      const towardOlder = gesture.current !== "newer";
      const follows = followsTail(reading, contentOffset.y, max, true);
      reading.offset = contentOffset.y;
      if (reading.follows !== follows) {
        reading.follows = follows;
        setAtTail(follows);
      }
      // Asked for a screen ahead of the top, so the page lands above the reader,
      // where the list keeps their place, instead of under them at the edge. Only
      // as they move toward older messages: a short window sits within a screen of
      // its top wherever the reader is, and reading on down never asks for the past.
      if (
        earlierState === "idle" &&
        towardOlder &&
        contentOffset.y < layoutMeasurement.height &&
        contentSize.height > layoutMeasurement.height &&
        !follows
      )
        loadEarlier();
    },
    [dragging, earlierState, loadEarlier, scrolling],
  );

  const openSettings = useCallback(
    (conversation?: boolean) =>
      navigation.navigate("ThreadSettings", {
        ...(conversation ? { conversation: true } : {}),
        deploymentId,
        threadId,
      }),
    [deploymentId, navigation, threadId],
  );
  const besidePage = props.withPage !== undefined;
  // Beside a page, before anything has been said, the page is the subject.
  const loading = opening || snapshot.lookup === "loading";
  const hasWaiting = Boolean(waiting?.length);
  const { connection } = hostClient;
  const listEmpty = useMemo(
    () =>
      unsaved || (loading && !besidePage) ? (
        <View style={styles.opening}>
          <ThreadOpening connection={connection} unsaved={unsaved} voice={voiceThread} />
        </View>
      ) : besidePage || hasWaiting || (chat && earlierState === "failed") ? undefined : (
        <EmptyThread
          {...(chat
            ? {
                title: canLoadEarlier ? managerWords.silentLately : managerWords.silent,
                detail: managerWords.intro,
              }
            : voiceThread
              ? {
                  title: "Say what you need done",
                  detail:
                    "Talk to Opensteer and it starts the work, keeps you posted and asks you when only you can decide.",
                }
              : {
                  title: "What would you like to do?",
                  detail: "Ask a question or describe a task.",
                })}
        />
      ),
    [
      besidePage,
      canLoadEarlier,
      chat,
      connection,
      earlierState,
      hasWaiting,
      loading,
      unsaved,
      voiceThread,
    ],
  );

  const onAnchorReleased = props.onAnchorReleased;
  const onJumpToLatest = useCallback(() => {
    releasePlace();
    anchored.current = null;
    anchorShown.current = null;
    onAnchorReleased?.();
    follow(true);
    scrollToLatest(true);
  }, [follow, onAnchorReleased, releasePlace, scrollToLatest]);

  if (thread === null || choice === null) {
    // Gone is a fact about the task; anything else not loaded yet is the
    // connection's to explain, and the gate does, or the read is under way. Its way
    // out is the page's own Back or the companion's Close, and it leaves on its own.
    if (snapshot.lookup === "missing")
      return <UnavailableState restoredFrom={snapshot.restoredFrom} />;
    if (snapshot.lookup !== "failed" || !connectionReady)
      return (
        <ThreadOpening
          connection={hostClient.connection}
          onBack={onGone}
          unsaved={!connectionReady}
          voice={false}
        />
      );
    return (
      <View style={[styles.centred, sides]}>
        <ActionLine
          line={issueLine({ code: "read-failed", resource: "this task" }, "lookup", {
            label: "Try again",
            onPress: () => hostClient.activateThread(threadId),
          })}
        />
      </View>
    );
  }

  const disabledReason =
    thread.status === "archived"
      ? "This thread is archived and cannot take new messages."
      : mutationOwner === "settings"
        ? "Updating thread settings…"
        : mutationOwner === "request"
          ? "Sending your response…"
          : null;

  // This pane's list scrolls under the Thread screen's transparent bar. iOS
  // takes the bar's height from the screen's own safe area; Android has no such
  // inset to read, so the number is stated there. Beside a page there is no bar
  // over it, only what that surface floats there itself.
  const companion = props.withPage ?? null;
  const headerClearance = props.headerClearance ?? (companion === null ? headerHeight : 0);
  const transcript = (clearance: number): ReactNode => (
    <Animated.View
      onTouchStart={composerMenu.held ? composerMenu.settle : undefined}
      style={[styles.body, turning]}
    >
      {/* Rows and footer open the files messages carry through this Thread's own client. */}
      <TranscriptHostClientContext value={hostClient}>
        <ActiveUsageLimitContext value={usageLimit}>
          {/* Cutting back or copying what was said is for a transcript, as a chat's whole one is. */}
          <TaskHistoryContext value={voiceThread || chat ? null : historyActions}>
            <MessageDeliveryContext value={deliveryControls}>
              <ScrollEdgeSurface enabled={companion === null}>
                <TranscriptList
                  automaticallyAdjustsScrollIndicatorInsets={false}
                  contentInsetAdjustmentBehavior="never"
                  clearance={clearance}
                  contentTop={
                    headerClearance +
                    pageInset +
                    space[12] +
                    (companion === null && snapshot.connectionInterrupted ? pillRowClearance : 0)
                  }
                  indicatorTop={headerClearance + pageInset}
                  paddingLeft={sides.paddingLeft}
                  paddingRight={sides.paddingRight}
                  data={items}
                  fill={items.length === 0 && (unsaved || loading)}
                  keyboardDismissMode="interactive"
                  keyboardShouldPersistTaps="handled"
                  keyExtractor={transcriptItemKey}
                  ListFooterComponent={listFooter}
                  ListEmptyComponent={listEmpty}
                  ListHeaderComponent={listHeader}
                  // Paging upward inserts entries above what is being read; this is
                  // what keeps the reader's place instead of jumping them to the top.
                  maintainVisibleContentPosition={transcriptPosition}
                  onContentSizeChange={onContentSizeChange}
                  onLayout={onListLayout}
                  onMomentumScrollBegin={onMomentumScrollBegin}
                  onMomentumScrollEnd={onMomentumScrollEnd}
                  onScroll={handleScroll}
                  onViewableItemsChanged={onVisibleItems}
                  onScrollBeginDrag={onScrollBeginDrag}
                  onScrollEndDrag={onEndDrag}
                  onScrollToIndexFailed={onScrollToIndexFailed}
                  onTouchCancel={onEndDrag}
                  listRef={listRef}
                  log={whole}
                  renderItem={renderItem}
                  renderScrollComponent={renderScroll}
                  // The pill and the load-earlier trigger both read scroll position, so
                  // the list reports it every frame rather than every fourth one.
                  scrollEventThrottle={16}
                />
              </ScrollEdgeSurface>
            </MessageDeliveryContext>
          </TaskHistoryContext>
        </ActiveUsageLimitContext>
      </TranscriptHostClientContext>
      {snapshot.user === null ? null : (
        <RunPageSlot
          active={focused}
          beside={companion !== null}
          clearance={clearance}
          hostClient={hostClient}
          onInset={setPageInset}
          onOpen={openSurface}
          runId={stopTarget?.id ?? null}
          scrolledUp={!atTail}
          threadId={threadId}
          top={headerClearance}
          yielding={editing.edit !== null}
        />
      )}
      <OverDock>
        <FloatingJumpControl
          atTail={atTail}
          clearance={clearance}
          jumpToMac={jumpToMac}
          onJumpToLatest={onJumpToLatest}
          pendingMessages={pendingMessages}
        />
      </OverDock>
    </Animated.View>
  );
  // While a waiting message is open in place, the dock is its edit bar alone:
  // with the keyboard up on a small phone, anything else docked here leaves
  // no room for the words being edited. It all returns on Save or Cancel.
  const editingInPlace = editing.edit !== null;
  // One request card above the composer at a time, docked like one pending
  // approval: this Thread's own, which its composer docks, comes first, and a task's
  // question waits behind it. The card's waiting menu
  // reaches it.
  const composerAsks =
    !voiceThread &&
    endedMessage === null &&
    !editingReply &&
    dockableRequests.some(({ status }) => status === "pending");
  const dock = (
    <>
      {thread.taskList && !voiceThread && !editingInPlace ? (
        <TaskListCard list={thread.taskList} />
      ) : null}
      {snapshot.user === null || editingInPlace ? null : (
        <DockStatusRow
          companion={companion !== null}
          hostClient={hostClient}
          onOpenPlace={openSurface}
          runningCapsule={
            voiceThread ? null : (
              <RunningNowCapsule
                hostClient={hostClient}
                observed={showing}
                onOpen={openRunningNow}
                reachable={live}
                threadId={threadId}
              />
            )
          }
          showFoldedPage={!voiceThread}
          threadId={threadId}
        />
      )}
      {passwordsOffer !== null && viewerUserId !== null && !(voiceThread && onCall) ? (
        <PasswordsSuggestion
          deploymentId={deploymentId}
          hostClient={hostClient}
          offer={passwordsOffer}
          userId={viewerUserId}
        />
      ) : null}
      {deliveryNotice === null ? null : (
        <ComposerOutcome line={deliveryNotice} onClose={() => setDeliveryNotice(null)} />
      )}
      {failure === null || !connectionReady ? null : (
        <ComposerOutcome line={failure} onClose={() => setFailure(null)} />
      )}
      {snapshot.user === null ? null : (
        <>
          {previousVoice || (voiceThread && onCall) || editingInPlace || composerAsks ? null : (
            <WaitingQuestions
              canRespond={canRespond}
              deploymentId={props.deploymentId}
              drafts={client.drafts}
              hostClient={props.hostClient}
              onOpenTask={taskScope.onViewWork}
              ownQuestions={voiceThread}
              threadId={thread.id}
              user={snapshot.user}
              waitingRequests={dockableWaiting}
            />
          )}
          {whole && !editingInPlace ? <BackToChat onPress={backToChat} /> : null}
          {voiceThread ? (
            <ComposerDockRow>
              {snapshot.voiceHistory === "current" ? (
                <UsageNotice notice={usageNotice} onOpen={openSettings} />
              ) : null}
              <VoiceDock slot />
              {onCall ? null : previousVoice ? (
                currentCalls ? (
                  <AnswerPill
                    label="Open current Voice history"
                    tone="secondary"
                    onPress={() => props.onOpenThread(currentCalls)}
                  />
                ) : null
              ) : (
                <VoiceStartBar
                  hostClient={hostClient}
                  modelHold={settingsDisabledReason(thread)}
                  modelLabel={thread.modelLabel.trim() === "" ? "Choose model" : thread.modelLabel}
                  onChooseModel={openSettings}
                />
              )}
            </ComposerDockRow>
          ) : endedMessage !== null ? (
            <ComposerDockRow>
              <View style={{ paddingHorizontal: 16, paddingVertical: 12 }}>
                <AppText role="secondary" tone="muted">
                  {endedMessage}
                </AppText>
              </View>
            </ComposerDockRow>
          ) : (
            <>
              {mainComputerLine}
              <CompanyHeldNotice deploymentId={props.deploymentId} hostClient={hostClient} />
              {wakeNotice ? <ComposerNotice tone="waiting">{wakeNotice}</ComposerNotice> : null}
              {copyNotice ? <ComposerNotice>{copyNotice}</ComposerNotice> : null}
              {taskComputer?.temporary &&
              !taskComputer.online &&
              !computerPending &&
              !computerRemoved ? (
                <ComposerNotice tone="waiting">{taskComputer.detail}</ComposerNotice>
              ) : null}
              {continueOffer ? (
                <ComposerNotice
                  action={{
                    label: continueOffer.action,
                    onPress: () => void continueOnMain.run(thread!.id),
                  }}
                  tone="waiting"
                >
                  {`${continueOffer.waiting.replace(/\.$/u, "")}. ${continueOnMain.line?.text ?? continueOffer.detail}`}
                </ComposerNotice>
              ) : null}
              {waitingEdit?.replyFull ? (
                <AnswerPill
                  label={editingReply ? "Back to waiting edit" : "Edit reply draft"}
                  onPress={() => {
                    setReplyEditMessage(editingReply ? null : waitingEdit.messageId);
                    if (!editingReply) setFocusDraft((value) => value + 1);
                  }}
                  tone="secondary"
                />
              ) : null}
              {editingInPlace ? (
                editingReply ? null : (
                  <WaitingEditBar
                    canRespond={canRespond}
                    editing={editing}
                    onSendAsNew={sendAsNew}
                  />
                )
              ) : null}
              {/* Kept mounted while a waiting message is edited: it owns a send in flight. */}
              <View style={editingInPlace && !editingReply ? styles.hidden : undefined}>
                <Composer
                  header={headerClearance}
                  menu={composerMenu}
                  observed={showing}
                  // One message box for a chat and its log, so turning to either leaves it as it is.
                  variant={isChat || conversational ? "conversation" : "work"}
                  voice={false}
                  choice={choice}
                  placements={placements}
                  resources={executionResources}
                  canRespond={canRespond}
                  deploymentId={props.deploymentId}
                  // Identity, not decoration: the composer's draft and its pending
                  // command belong to one Thread on one Deployment, so a navigation to
                  // another Thread builds a new one rather than inheriting this one's.
                  key={`${props.deploymentId}:${snapshot.user.id}:${thread.id}`}
                  disabledReason={disabledReason}
                  readOnly={thread.status === "archived"}
                  drafts={client.drafts}
                  usageLimitRun={usageLimitRun}
                  usageLimitShown={usageLimit !== null}
                  highlightRequestId={props.requestId}
                  hostClient={props.hostClient}
                  mutationGate={mutationGate}
                  // Once the Host's copy has taken its place, a send that then
                  // fails is the bar's to offer again, as for any held message.
                  page={companion?.page ?? null}
                  onChangeModel={openSettings}
                  onWrite={wakeComputer}
                  placeholder={
                    recipient
                      ? `${recipient.lead} ${recipient.name}…`
                      : threadComposerPlaceholder(items.length === 0 && !canLoadEarlier)
                  }
                  requests={editingReply ? noRequests : dockableRequests}
                  {...(threadDetail.moreRequests ? { onMoreRequests: loadMoreRequests } : {})}
                  focusDraft={focusDraft}
                  running={stoppable}
                  resume={resume}
                  replyStopRunId={stopsReply ? (stopTarget?.id ?? null) : null}
                  stopLabel={stopsReply ? "Stop the reply" : isChat ? "Stop" : "Stop the task"}
                  runStopping={activity === "stopping"}
                  // The sheet's own guard, in the sheet's own words: the model pill
                  // and the access menu change the same settings from here, so a
                  // change already in flight — including one whose sheet has since
                  // been dismissed — has to close both doors, not just that one.
                  settingsDisabledReason={settingsDisabledReason(thread)}
                  threadId={thread.id}
                  user={snapshot.user}
                />
              </View>
            </>
          )}
        </>
      )}
    </>
  );
  return (
    <TranscriptImageContext value={transcriptImages}>
      <TaskScopeContext.Provider value={taskScope}>
        <AgentEngine value={placement?.driverKind ?? null}>
          <AgentMemoryContext value={agentMemory}>
            <AgentListNestedContext value>
              <TranscriptComputersContext.Provider value={computers}>
                <TranscriptSurfacesContext.Provider value={surfaces}>
                  <TranscriptAppTabsContext.Provider value={appTabs}>
                    {/* Beside a page, the screen already keeps the keyboard clear. */}
                    <PersonalReferenceProvider
                      client={hostClient}
                      deploymentId={deploymentId}
                      threadId={threadId}
                    >
                      <ConversationLinksProvider
                        deploymentId={deploymentId}
                        hostClient={hostClient}
                        threadId={threadId}
                      >
                        <ComposerDockLayout
                          avoidKeyboard={companion === null}
                          dock={dock}
                          tabDock={tabDock}
                        >
                          {transcript}
                        </ComposerDockLayout>
                      </ConversationLinksProvider>
                    </PersonalReferenceProvider>
                  </TranscriptAppTabsContext.Provider>
                </TranscriptSurfacesContext.Provider>
              </TranscriptComputersContext.Provider>
            </AgentListNestedContext>
          </AgentMemoryContext>
        </AgentEngine>
      </TaskScopeContext.Provider>
    </TranscriptImageContext>
  );
});

class OpenRowsStore {
  private readonly values = new Map<string, boolean>();
  private readonly listeners = new Map<string, Set<() => void>>();

  get(key: string): boolean | null {
    return this.values.get(key) ?? null;
  }

  set(key: string, next: boolean): void {
    if (this.values.get(key) === next) return;
    this.values.set(key, next);
    const set = this.listeners.get(key);
    if (!set) return;
    for (const listener of set) listener();
  }

  toggle(key: string, open: boolean): void {
    this.set(key, !open);
  }

  subscribe(key: string, listener: () => void): () => void {
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(key);
    };
  }
}

const TranscriptRowItem = memo(function TranscriptRowItem(props: {
  readonly activityKey: string | null;
  readonly continued: boolean;
  readonly conversational: boolean;
  readonly group: TranscriptGroup;
  readonly highlightRequestId: string | null;
  readonly live: boolean;
  readonly onOpenActivity: ((turnKey: string, messageId?: string) => void) | undefined;
  readonly onOpenReplyUnderWay: (() => void) | undefined;
  readonly onOpenSource: (sourceThreadId: string) => void;
  readonly onOpenStep: (entryId: string) => void;
  readonly onReply: ((message: MessageEntry) => void) | undefined;
  readonly onToggleOpen: (rowKey: string, open: boolean, inPlace?: boolean) => void;
  readonly openRows: OpenRowsStore;
  readonly outcome: TaskOutcome | null;
  readonly reveal: string | null;
  readonly spacingTop: number;
  readonly time: string | null;
  readonly viewerUserId: string | null;
  readonly voiceThread: boolean;
}): ReactNode {
  const { group, openRows } = props;
  const rowKey = group.key;
  const subscribe = useCallback(
    (listener: () => void) => openRows.subscribe(rowKey, listener),
    [openRows, rowKey],
  );
  const getSnapshot = useCallback(() => openRows.get(rowKey), [openRows, rowKey]);
  const open = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return (
    <>
      <TranscriptGroupRow
        activityKey={props.activityKey}
        continued={props.continued}
        conversation={props.conversational}
        onOpenActivity={props.onOpenActivity}
        onOpenReplyUnderWay={props.onOpenReplyUnderWay}
        onReply={props.onReply}
        live={props.live}
        group={group}
        open={open}
        onToggleOpen={props.onToggleOpen}
        reveal={props.reveal}
        highlightRequestId={props.highlightRequestId}
        onOpenStep={props.onOpenStep}
        onOpenThread={props.onOpenSource}
        spacingTop={props.spacingTop}
        time={props.time}
        viewerUserId={props.viewerUserId}
        voiceThread={props.voiceThread}
      />
      {props.outcome === null ? null : (
        <TaskOutcomeLine onOpenThread={props.onOpenSource} outcome={props.outcome} />
      )}
    </>
  );
});

const TranscriptList = memo(function TranscriptList({
  clearance,
  contentTop,
  fill,
  indicatorTop,
  listRef,
  log,
  paddingLeft,
  paddingRight,
  ...props
}: FlatListProps<TranscriptItem> & {
  clearance: number;
  contentTop: number;
  /** The empty list is the gate's whole room, which still scrolls where that room is short. */
  fill: boolean;
  indicatorTop: number;
  listRef: React.RefObject<FlatList<TranscriptItem> | null>;
  /** A chat shows its work log. */
  log: boolean;
  paddingLeft: number;
  paddingRight: number;
}): ReactNode {
  const contentContainerStyle = useMemo(
    () => ({
      paddingLeft,
      paddingRight,
      paddingBottom: clearance + space[16],
      paddingTop: contentTop,
      ...(fill ? { flexGrow: 1 } : {}),
    }),
    [clearance, contentTop, fill, paddingLeft, paddingRight],
  );
  const scrollIndicatorInsets = useMemo(
    () => ({ bottom: clearance, top: indicatorTop }),
    [clearance, indicatorTop],
  );
  // The log takes the chat's place with its end in view, so it is drawn to its end at once. A few
  // rows at a time, the list would run through everything the chat left out on the way there.
  const drewLog = useRef(log);
  const switched = log && !drewLog.current;
  useEffect(() => {
    drewLog.current = log;
  }, [log]);
  return (
    <FlatList
      {...props}
      contentContainerStyle={contentContainerStyle}
      initialNumToRender={switched ? (props.data?.length ?? 0) : 10}
      maxToRenderPerBatch={8}
      ref={listRef}
      scrollIndicatorInsets={scrollIndicatorInsets}
      windowSize={7}
    />
  );
});

/** A chat and its log stand in the same place, so the rows of either fade in as it turns to them. */
function useFadeOnTurn(whole: boolean) {
  const opacity = useSharedValue(1);
  const shown = useRef(whole);
  useLayoutEffect(() => {
    if (shown.current === whole) return;
    shown.current = whole;
    opacity.value = 0.2;
    opacity.value = withTiming(1, { duration: duration.enter });
  }, [opacity, whole]);
  return useAnimatedStyle(() => ({ opacity: opacity.value }));
}

/** Over the message box while a chat shows its work log: the way back to what is said in it. */
function BackToChat(props: { readonly onPress: () => void }): ReactNode {
  if (useDockCrowded()) return null;
  return (
    <Animated.View entering={enter} exiting={exit} style={styles.backToChat}>
      <AnswerPill
        icon={<Symbol name="chevron.left" size={11} tint={color.textSoft} />}
        label={managerWords.chat}
        onPress={props.onPress}
        tone="secondary"
      />
    </Animated.View>
  );
}

function ThreadHeader(props: {
  readonly earlier: EarlierPageState | null;
  readonly onLoadEarlier: () => void;
  readonly onOpenRequester: (threadId: string) => void;
  /** The conversation this Thread works for, when the reader can open it. */
  readonly requester: RequesterLink | null;
}): ReactNode {
  const { requester } = props;
  return (
    <View style={styles.header}>
      {/* Above everything it did: the way back to the work it was for. */}
      {requester === null ? null : (
        <Pressable
          accessibilityLabel={`Back to ${requester.title}`}
          accessibilityRole="link"
          onPress={() => props.onOpenRequester(requester.threadId)}
          style={({ pressed }) => [styles.requester, pressed && styles.requesterPressed]}
        >
          <Symbol name="chevron.left" size={11} tint={color.muted} />
          <ThreadMark threadId={requester.threadId} />
          <AppText numberOfLines={1} role="caption" style={styles.requesterTitle} tone="muted">
            {requester.title}
          </AppText>
        </Pressable>
      )}
      {props.earlier ? (
        <EarlierMessages state={props.earlier} onPress={props.onLoadEarlier} />
      ) : null}
    </View>
  );
}

function rowsAbove(items: readonly TranscriptItem[], first: string | undefined): number {
  const index = first === undefined ? -1 : items.findIndex((row) => row.key === first);
  return index < 0 ? items.length : index;
}

const noWaiting: readonly WaitingInput[] = [];

/** A message as a quote: who wrote it, and enough of it to recognize. */
function draftQuoteFrom(message: MessageEntry): ThreadDraftQuote {
  const excerpt = message.body.replaceAll(/\s+/gu, " ").trim();
  return {
    attribution: messageAuthorName(message.author),
    excerpt: excerpt.length > 160 ? `${excerpt.slice(0, 159)}…` : excerpt,
    messageId: message.id,
  };
}

/** Where something a link names stands: the row to put the reader at, and the Activity to open. */
interface LinkedPlace {
  /** In a conversation, the turn whose Activity holds it; null for what the conversation shows itself. */
  readonly activityKey: string | null;
  /**
   * A link opens its message, answered question or the turn that holds it.
   */
  readonly openKey: string | null;
  /** Its drawn row, or -1 when it has none. */
  readonly index: number;
}

/**
 * Where a linked entry stands: its own row, or the turn it is in. In a
 * conversation, something said or asked on the way to a reply is in that
 * reply's Activity, so the reader is put at the reply's row and Activity
 * opens, even when the reply has no row of its own to be put at yet. Null
 * while the transcript does not hold it.
 */
function linkedPlace(
  entryId: string,
  view: {
    readonly conversational: boolean;
    readonly drawn: readonly ConversationRow[];
    readonly groups: readonly TranscriptGroup[];
  },
): LinkedPlace | null {
  const { drawn, groups } = view;
  const activityKey = view.conversational ? conversationTurnRevealing(groups, entryId) : null;
  const reply =
    activityKey === null
      ? null
      : (conversationActivityTurn(groups, { key: activityKey, kind: "turn" })?.key ?? null);
  const index = drawn.findIndex(({ group }) =>
    reply !== null
      ? group.key === reply
      : group.kind === "message" || group.kind === "question"
        ? group.entry.id === entryId
        : group.kind === "turn" && group.turn.work.some(({ id }) => id === entryId),
  );
  if (index < 0 && activityKey === null) return null;
  const group = drawn[index]?.group;
  const openKey =
    group?.kind === "message" ||
    group?.kind === "question" ||
    (!view.conversational &&
      group?.kind === "turn" &&
      turnFolds(group.turn) &&
      !turnWords(group.turn).some(({ id }) => id === entryId))
      ? group.key
      : null;
  return { activityKey, index, openKey };
}

/**
 * The groups from before, wherever the new ones say the same thing. The reducer
 * replaces an entry only when that entry changed, so identity across a group's
 * entries settles the question without looking inside any of them.
 */
function reuseUnchangedGroups(
  previous: readonly TranscriptGroup[],
  next: readonly TranscriptGroup[],
): readonly TranscriptGroup[] {
  const held = new Map(previous.map((group) => [group.key, group]));
  return next.map((group) => {
    const prior = held.get(group.key);
    return prior !== undefined && sameTranscriptGroup(prior, group) ? prior : group;
  });
}

/**
 * A task whose messages aren't here: on their way, said in one quiet line only once that takes a
 * moment, or not saved on this phone and out of reach, with the way to try again. Both stand in
 * the same place, so a connection that comes back goes from one to the other to the messages.
 */
function ThreadOpening(props: {
  readonly connection: HostClient["connection"];
  readonly onBack?: () => void;
  readonly unsaved: boolean;
  readonly voice: boolean;
}): ReactNode {
  if (!props.unsaved)
    return (
      <ConnectionGate detail="Loading messages…" stateKey="loading" symbol={null} title={null} />
    );
  return (
    <ConnectionRouteGate
      connection={props.connection}
      missing={`This ${props.voice ? "conversation" : "task"} isn't saved on this phone, so it needs a connection to open.`}
      secondary={props.onBack ? { label: "Back", onPress: props.onBack } : null}
    />
  );
}

/** A task nothing has been said in yet. */
function EmptyThread(props: { readonly title: string; readonly detail: string }): ReactNode {
  return (
    <View style={styles.empty}>
      <DisplayTitle size="small">{props.title}</DisplayTitle>
      <AppText role="secondary" tone="muted">
        {props.detail}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  backToChat: { alignSelf: "flex-start", maxWidth: "100%" },
  body: { flex: 1 },
  centred: { flex: 1, gap: space[12], justifyContent: "center" },
  empty: { gap: space[12], paddingVertical: space[48] },
  opening: { flexGrow: 1, minHeight: 320 },
  header: { gap: space[8] },
  requester: {
    alignItems: "center",
    alignSelf: "flex-start",
    borderRadius: radius.xs,
    flexDirection: "row",
    gap: space[4],
    marginLeft: -space[6],
    maxWidth: "100%",
    minHeight: touchTarget,
    paddingHorizontal: space[6],
  },
  requesterPressed: { ...material.quiet },
  requesterTitle: { flexShrink: 1 },
  hidden: { display: "none" },
});
