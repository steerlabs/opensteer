import { useDraftVersion } from "../thread/use-draft-version.js";
import {
  classifyClientFailure,
  clientScopeKey,
  type ClientConnection,
} from "@opensteer/client/connections";
import { clientIssue, clientIssueActions, presentClientIssue } from "@opensteer/client/feedback";
import {
  useClientConnection,
  useHomeSuggestions,
  useHostSelector,
  useMainComputerAway,
} from "@opensteer/client/react";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { issueLine } from "../ui/client-feedback.js";
import { notSent, notSentIssue, refreshNow } from "../ui/connection-live.js";
import { authorizeAiSharing, useAiSharing } from "../ui/ai-sharing.js";
import {
  emptyExecutionPreferences,
  isAbsoluteThreadFolder,
  normalizeThreadFolder,
  provisionalThreadTitle,
  type ExecutionPreferences,
  type UserId,
} from "@opensteer/core";
import {
  accessModeConflict,
  executionComputers,
  hostMessageOutbox,
  placementForSelection,
  isHostRefusal,
  mutationIdempotencyKey,
  resolveExecutionSelection,
  selectionForExecutionComputer,
  threadPlacementOptions,
  type HostClient,
  type HostSnapshot,
  type ExecutionSelection,
} from "@opensteer/client/host";
import { mainComputerHold, mainComputerWords } from "@opensteer/client/computers";
import { MainComputerHoldNotice } from "./change-main-computer.js";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import type { MobileClientState } from "../client/mobile-client.js";
import type { RootParamList } from "../navigation.js";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import type { ComposerEditorHandle } from "@opensteer/client/references";
import * as Haptics from "expo-haptics";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
  type ScrollViewInstance,
} from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import {
  newTaskDraftKey,
  threadDraftRevision,
  type TaskStartRecord,
} from "../client/thread-drafts.js";
import type { FirstMessageAttachmentDraftScope } from "../platform/attachment-draft-files.js";
import { color, space } from "../theme.js";
import {
  attachmentKey,
  draftAttachmentPart,
  forgetDraftFiles,
  sameDraftAttachmentKeys,
  useDraftAttachments,
  type DraftAttachments,
} from "../thread/draft-attachments.js";
import {
  claimFirstMessage,
  executionLabel,
  firstMessageBlocker,
  firstMessageExecution,
  FirstMessageComposer,
  FirstMessageInvitation,
  handOverFirstMessage,
} from "../thread/first-message.js";
import { FirstMessageStarted, type FirstMessageSent } from "../thread/first-message-started.js";
import { useDraftPlaces } from "../thread/shelf/use-composer-shelf.js";
import { dismissKeyboard } from "../ui/composer-editor.js";
import { useMobileClient, useMobileSelector } from "../ui/mobile-client-context.js";
import { bubbleSettleMs, exit } from "../ui/motion.js";
import { AppText, Notice } from "../ui/primitives.js";
import { homeDraftId } from "../home/home-draft.js";
import { HomeContextLine } from "../home/home-context-line.js";
import {
  hasOpenTasks,
  OpenTasks,
  TaskLinks,
  useDoneCount,
  useOpenTaskList,
} from "../home/open-tasks.js";
import { delay } from "@opensteer/shared/delay";

const homeQuestion = "What do you want to get done?";

const selectUserId = (snapshot: { readonly user: { readonly id: UserId } | null }) =>
  snapshot.user?.id ?? null;

/**
 * Drawn as Tasks, a root of the Home: the open tasks stand above the composer in place of the
 * invitation while there are any, Done and Scheduled are links at their end, and the composer
 * shares its row with the tab dock.
 */
export interface TasksRoot {
  readonly onOpenDone: () => void;
  readonly onOpenScheduled: () => void;
  /** A task, at the question it asks when it asks one. */
  readonly onOpenTask: (threadId: string, requestId?: string) => void;
  /** What scrolls above the composer, for going back to its start. */
  readonly scrollRef: Ref<ScrollViewInstance>;
}

/**
 * A new task, before it exists: made by its first message, so looking and
 * leaving leaves nothing behind. Drawn as Tasks, or beside a page on a wider
 * window; both are views of the one Home draft. It mounts only once the
 * signed-in person is known, keyed by them, because its draft is theirs.
 */
export function NewTaskPane(props: {
  readonly autoFocus: boolean;
  readonly deploymentId: string;
  /** Optional drafted task folder (relative to Agent home or absolute path). */
  readonly folder?: string | null | undefined;
  readonly hostClient: HostClient;
  /** Clears a custom Home bypass when a person wants to return to their custom Home app. */
  /** Clears the drafted task folder so the task starts in Agent home instead. */
  readonly onClearFolder?: (() => void) | undefined;
  /**
   * The Host has made the task. Answers whether the reader is now looking at
   * it, whose composer then sends the first message.
   */
  readonly onStarted: (threadId: string) => boolean;
  /** Drawn as Home, a screen of its own: it keeps clear of the keyboard itself. */
  readonly avoidKeyboard: boolean;
  /** The room above the content: see `FirstMessageComposer`. */
  readonly topInset?: number | undefined;
  /** Home's composer: with nothing written, its circle starts Voice. */
  readonly voice?: boolean;
  /** Whose saved view is on screen, until the Host has said who is signed in. */
  readonly savedUserId?: UserId | null;
  /** Drawn as Tasks rather than beside a page. */
  readonly tasks?: TasksRoot | undefined;
}): ReactNode {
  const userId = useHostSelector(props.hostClient, selectUserId) ?? props.savedUserId ?? null;
  if (userId === null) {
    return (
      <View style={styles.waiting}>
        <ActivityIndicator color={color.muted} />
      </View>
    );
  }
  return <NewTask {...props} key={userId} userId={userId} />;
}

function NewTask(props: {
  readonly autoFocus: boolean;
  readonly deploymentId: string;
  readonly folder?: string | null | undefined;
  readonly hostClient: HostClient;
  readonly onClearFolder?: (() => void) | undefined;
  readonly onStarted: (threadId: string) => boolean;
  readonly avoidKeyboard: boolean;
  readonly topInset?: number | undefined;
  readonly userId: UserId;
  readonly voice?: boolean;
  readonly tasks?: TasksRoot | undefined;
}): ReactNode {
  const navigation = useNavigation<NativeStackNavigationProp<RootParamList>>();
  const client = useMobileClient();
  const drafts = client.drafts;
  const snapshot = useHostSelector(props.hostClient, selectNewTaskHost, sameNewTaskHost);
  const { deploymentId, hostClient, onClearFolder, onStarted, userId } = props;
  const suggestions = useHomeSuggestions(hostClient);
  const tasksRoot = props.tasks ?? null;
  const openList = useOpenTaskList(tasksRoot === null ? null : hostClient);
  const doneCount = useDoneCount(tasksRoot === null ? null : hostClient, openList);
  const listed = tasksRoot !== null && hasOpenTasks(openList);
  const [refreshing, setRefreshing] = useState(false);
  const draftId = homeDraftId;
  const draftKey = newTaskDraftKey(draftId);
  useDraftVersion(drafts, deploymentId, userId, draftKey);
  const draft = drafts.readDraft(deploymentId, userId, draftKey);
  const { agentHome } = snapshot;
  const activeFolder = props.folder ? normalizeThreadFolder(props.folder) : null;
  const normalizedAgentHome = agentHome ? normalizeThreadFolder(agentHome) : null;
  const [confirmedOutsideFolder, setConfirmedOutsideFolder] = useState<string | null>(null);
  const text = draft?.text ?? "";
  const { scope, phase, readyRevision } = useClientConnection(hostClient.connection);
  const selectComputerName = useCallback(
    ({ rows }: MobileClientState) =>
      rows.find((row) => row.deploymentId === deploymentId)?.name ?? null,
    [deploymentId],
  );
  const computerName = useMobileSelector(selectComputerName);
  const scopeKey = clientScopeKey(scope);
  const savedStart = drafts.readTaskStart(deploymentId, userId, draftKey);
  const held = scopeKey && savedStart?.ownerScope === scopeKey ? savedStart : null;
  const input = useRef<ComposerEditorHandle>(null);
  const files = useMemo<FirstMessageAttachmentDraftScope>(
    () => ({ deploymentId, draftId, kind: "new-task", userId }),
    [deploymentId, draftId, userId],
  );
  // The message and task it starts, already handed to the Host under keys it
  // may have accepted, are read from the same draft store as another view.
  const [sending, setSending] = useState(false);
  // What was sent, from the moment Send is pressed until this screen is out
  // of sight: before it is written down, then held, then while the task fades
  // in over it, so nothing under the fade goes back to the invitation.
  const [starting, setStarting] = useState<FirstMessageSent | null>(null);
  const [handedOff, setHandedOff] = useState<FirstMessageSent | null>(null);
  const sentAt = useRef(0);
  const keyboardDown = useRef<Promise<void>>(Promise.resolve());
  const reduceMotion = useReducedMotion();
  // What Send came to when no task was started: said above the composer,
  // with the draft kept, until the words change or Send is pressed again.
  const [line, setLine] = useState<ActionLineValue | null>(null);
  const inFlight = useRef(false);
  const resume = useRef<(record: TaskStartRecord) => Promise<void>>(async () => undefined);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const staged = useDraftAttachments({ client: hostClient, draftKey, drafts, files });
  // The places Ask, `+`, `@` or the places sheet put on this draft, kept with
  // the words until they are sent or removed.
  const places = useDraftPlaces({ deploymentId, draftKey, drafts, hostClient, userId });

  const [chosenEnvironmentId, setChosenEnvironmentId] = useState<string | null>(null);
  const [localPick, setLocalPick] = useState<{
    readonly preferences: ExecutionPreferences;
    readonly selection: ExecutionSelection | null;
  } | null>(null);
  const executionChoice = useRef({ chosenEnvironmentId, localPick });
  executionChoice.current = { chosenEnvironmentId, localPick };
  const chosenSelection =
    localPick !== null && localPick.preferences === snapshot.executionPreferences
      ? localPick.selection
      : null;
  const execution = useMemo(
    () => firstMessageExecution(snapshot, chosenSelection, chosenEnvironmentId),
    [
      chosenEnvironmentId,
      chosenSelection,
      snapshot.environments,
      snapshot.executionPreferences,
      snapshot.harnesses,
      snapshot.machines,
    ],
  );
  const computers = useMemo(
    () =>
      executionComputers({
        environments: snapshot.environments,
        machines: snapshot.machines,
        selectedEnvironmentId: execution.environmentId,
      }),
    [execution.environmentId, snapshot.environments, snapshot.machines],
  );
  const selectedComputer = useMemo(
    () =>
      computers.find((candidate) => candidate.environmentId === execution.environmentId) ?? null,
    [computers, execution.environmentId],
  );
  const folderOutsideHome = Boolean(
    activeFolder &&
    isAbsoluteThreadFolder(activeFolder) &&
    (selectedComputer?.home === false ||
      !normalizedAgentHome ||
      (activeFolder !== normalizedAgentHome &&
        !activeFolder.startsWith(`${normalizedAgentHome}/`) &&
        !activeFolder.startsWith(`${normalizedAgentHome}\\`))),
  );
  const folderConfirmKey = activeFolder
    ? `${execution.environmentId ?? ""}\0${activeFolder}`
    : null;
  const needsOutsideConfirm = folderOutsideHome && confirmedOutsideFolder !== folderConfirmKey;
  const selectComputer = useCallback(
    (environmentId: string) => {
      const next = selectionForExecutionComputer({
        environmentId,
        history: snapshot.executionPreferences.history,
        placements: threadPlacementOptions(snapshot.environments, snapshot.harnesses),
      });
      const nextPick = { preferences: snapshot.executionPreferences, selection: next };
      executionChoice.current = { chosenEnvironmentId: environmentId, localPick: nextPick };
      setChosenEnvironmentId(environmentId);
      setLocalPick(nextPick);
      if (next !== null) {
        void hostClient.rememberExecution({ selection: next }).catch(noop);
      }
    },
    [hostClient, snapshot.environments, snapshot.executionPreferences, snapshot.harnesses],
  );
  const { placements, selection } = execution;
  // While the main computer is asleep no task can start: Send says so, in the one shared line.
  const away = useMainComputerAway(hostClient.connection);
  // While Opensteer moves or is paused a new task waits and says so above the field.
  const hold = mainComputerHold(useHostSelector(hostClient, selectMainComputer));
  const blocker = away
    ? { choose: false, reason: away.title }
    : firstMessageBlocker({
        attachmentsReady:
          staged.items.every((item) => draftAttachmentPart(item) !== null) && !places.reading,
        accountsKnown: snapshot.accountsKnown,
        execution,
      });

  const changeText = (next: string): void => {
    setLine(null);
    // A refused save keeps the words on screen; the store says it is unsaved.
    void drafts.writeDraft(deploymentId, userId, draftKey, next, { debounce: true }).catch(noop);
  };

  /**
   * Makes the task and hands it this message.
   *
   * The message and the command that makes the task are written to this phone
   * together, before the Host is asked, and stay written until the task holds
   * the message. A retry repeats both under their own keys, so an answer that
   * was lost is answered with the task the Host already made.
   */
  const aiSharing = useAiSharing();
  const send = useCallback(
    async (
      existing: TaskStartRecord | null,
      requestedSelection: ExecutionSelection | null = null,
      committedText?: string,
    ): Promise<void> => {
      if (inFlight.current) return;
      const ownedScope = hostClient.connection.getSnapshot().scope;
      const ownerScope = clientScopeKey(ownedScope);
      if (!ownedScope || !ownerScope || (existing && existing.ownerScope !== ownerScope)) return;
      const isCurrent = () =>
        clientScopeKey(hostClient.connection.getSnapshot().scope) === ownerScope;
      // Offline a new task isn't started: nothing is written down or sent,
      // and the draft stays where it is.
      const unsent = existing === null ? notSentIssue(hostClient, "started") : null;
      if (unsent !== null) {
        setLine(issueLine(unsent, `not-started:${Date.now()}`));
        return;
      }
      // The field's last keystroke can still be on its way to React: read what it holds now.
      const field = input.current;
      let words = (committedText ?? text).trim();
      if (existing === null && committedText === undefined && field !== null) {
        const flushed = await field
          .flushPendingInput(field.readSnapshot().generation)
          .catch(() => null);
        if (flushed === null || flushed.composing) return;
        words = flushed.text.trim();
      }
      const carriedPlaces = places.carried();
      const source =
        existing === null ? await drafts.readSavedDraft(deploymentId, userId, draftKey) : null;
      if (
        existing === null &&
        ((source?.text.trim() ?? "") !== words ||
          JSON.stringify(source?.places ?? []) !== JSON.stringify(carriedPlaces) ||
          !sameDraftAttachmentKeys(source?.attachments ?? [], staged.items))
      ) {
        setLine(issueLine({ code: "draft-changed" }, `start:${Date.now()}`));
        return;
      }
      const draftRevision = threadDraftRevision(source);
      if (!(await authorizeAiSharing(aiSharing, hostClient))) return;
      if (!mounted.current || inFlight.current || !isCurrent()) return;
      inFlight.current = true;
      const assertCurrent = () => {
        if (!isCurrent()) throw new NotStarted("This message belongs to another sign-in.");
      };
      const startRevision = hostClient.connection.getSnapshot().readyRevision;
      setSending(true);
      setLine(null);
      let claimed = existing;
      // Past this, what fails is this phone handing the message to the task.
      let created = false;
      try {
        if (claimed === null) {
          const live = hostClient.getSnapshot();
          const { chosenEnvironmentId: latestEnvironmentId, localPick: latestPick } =
            executionChoice.current;
          const liveChosen =
            latestPick !== null && latestPick.preferences === live.executionPreferences
              ? latestPick.selection
              : null;
          const liveExecution = firstMessageExecution(live, liveChosen, latestEnvironmentId);
          const chosen =
            requestedSelection === null
              ? liveExecution.selection
              : resolveExecutionSelection(requestedSelection, liveExecution.placements);
          if (chosen === null)
            throw new NotStarted("Choose which AI runs this task before sending.");
          const placement = placementForSelection(liveExecution.placements, chosen);
          const accessReason =
            placement === null
              ? null
              : accessModeConflict(live.executionPreferences.accessMode, placement);
          if (accessReason !== null) throw new NotStarted(accessReason);
          const liveFolderConfirmKey = activeFolder
            ? `${liveExecution.environmentId ?? ""}\0${activeFolder}`
            : null;
          const liveSelectedEnvironment = liveExecution.environmentId
            ? (live.environments.find(
                (candidate) => candidate.id === liveExecution.environmentId,
              ) ?? null)
            : null;
          const liveFolderOutsideHome = Boolean(
            activeFolder &&
            isAbsoluteThreadFolder(activeFolder) &&
            ((liveSelectedEnvironment !== null && liveSelectedEnvironment.kind !== "main") ||
              !normalizedAgentHome ||
              (activeFolder !== normalizedAgentHome &&
                !activeFolder.startsWith(`${normalizedAgentHome}/`) &&
                !activeFolder.startsWith(`${normalizedAgentHome}\\`))),
          );
          if (liveFolderOutsideHome && confirmedOutsideFolder !== liveFolderConfirmKey)
            throw new NotStarted("Confirm running this task in the folder outside Agent home.");
          const idempotencyKey = mutationIdempotencyKey("message");
          const attachments = staged.items.flatMap((item) => {
            const part = draftAttachmentPart(item);
            return part === null ? [] : [part];
          });
          // Seen and felt as Send is pressed: the screen turns into the task
          // it starts while the phone writes it down and the Host makes it.
          setStarting({
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(carriedPlaces.length > 0 ? { places: [...carriedPlaces] } : {}),
            idempotencyKey,
            text: words,
          });
          sentAt.current = Date.now();
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          keyboardDown.current = dismissKeyboard();
          // Emptied on screen only: the saved draft keeps the words until the
          // message holding them is written down. Reset, so a keystroke still
          // on its way from the field cannot refill it.
          const emptied = (field?.readSnapshot().generation ?? 0) + 1;
          field?.restore({
            composing: false,
            generation: emptied,
            selection: { start: 0, end: 0 },
            text: "",
          });
          claimed = await claimFirstMessage({
            places: carriedPlaces,
            deploymentId,
            draftKey,
            draftRevision,
            drafts,
            idempotencyKey,
            ownerScope,
            quote: null,
            staged,
            start: {
              accessMode: live.executionPreferences.accessMode,
              environmentId: chosen.environmentId,
              ...(activeFolder ? { folder: activeFolder } : {}),
              harnessInstanceId: chosen.harnessInstanceId,
              modelSelection: chosen.modelSelection,
              idempotencyKey: mutationIdempotencyKey("thread"),
              generateTitle: true,
              title: provisionalThreadTitle(
                words || (staged.items[0]?.name ?? "") || (places.shown[0]?.title ?? ""),
              ),
            },
            text: words,
            userId,
          }).catch((error: unknown) => {
            // Not written down, so not sent: the words are back in the field.
            const current = drafts.readDraft(deploymentId, userId, draftKey)?.text ?? words;
            field?.restore({
              composing: false,
              generation: emptied + 1,
              selection: { start: current.length, end: current.length },
              text: current,
            });
            throw error;
          });
        } else {
          sentAt.current = Date.now();
          keyboardDown.current = dismissKeyboard();
        }
        assertCurrent();
        let threadId = claimed.startedThreadId;
        if (threadId === undefined) {
          if (
            existing &&
            !(await drafts.replayTaskStart(ownedScope, draftKey, claimed.idempotencyKey))
          )
            return;
          assertCurrent();
          const start = claimed.start;
          if (start === undefined)
            throw new NotStarted("This saved message is missing its task details.");
          const { generateTitle, folder, ...creation } = start;
          const thread = await hostClient.createThread(
            {
              ...creation,
              ...(folder ? { folder } : {}),
              ...(generateTitle ? { generateTitle: true } : {}),
            },
            ownedScope,
          );
          assertCurrent();
          threadId = thread.id;
          // Unrecorded, a retry asks again under the same key and gets the same task.
          await drafts
            .recordTaskStarted(deploymentId, userId, draftKey, claimed.idempotencyKey, threadId)
            .catch(() => undefined);
          onClearFolder?.();
        }
        created = true;
        const startedId = threadId;
        let opened = false;
        await handOverFirstMessage({
          hostClient,
          claimed,
          scope: ownedScope,
          deploymentId,
          draftKey,
          drafts,
          files,
          onReady: async () => {
            // The task takes over only once what was sent has settled where
            // the task draws it and the keyboard is down, so its first frame
            // is this one's last.
            const rising = reduceMotion ? 0 : sentAt.current + bubbleSettleMs - Date.now();
            await Promise.all([keyboardDown.current, rising > 0 ? delay(rising) : undefined]);
            assertCurrent();
            const active = client.getSnapshot().selection;
            const shown = drafts.readTaskStart(deploymentId, userId, draftKey);
            opened =
              mounted.current &&
              active.deploymentId === deploymentId &&
              active.hostClient === hostClient &&
              hostClient.getSnapshot().user?.id === userId &&
              onStarted(startedId);
            if (opened && shown !== null) setHandedOff(shown);
          },
          threadId: startedId,
          userId,
        });
      } catch (error) {
        if (
          claimed !== null &&
          !created &&
          isHostRefusal(error) &&
          !classifyClientFailure(error).retryable &&
          isCurrent()
        ) {
          await drafts
            .restoreRefusedTaskStart(ownedScope, draftKey, claimed.idempotencyKey, isCurrent)
            .catch(() => undefined);
        }
        // A refusal or a reason of this screen's own is said; an answer that
        // was lost leaves the message held, waiting to go once it can.
        if (mounted.current) {
          const key = `start:${Date.now()}`;
          if (error instanceof NotStarted)
            setLine({ key, text: error.words, tone: "muted", haptic: "warning" });
          else if (claimed === null)
            setLine(
              issueLine(
                {
                  code:
                    classifyClientFailure(error).reason === "draft-changed"
                      ? "draft-changed"
                      : "storage-unavailable",
                },
                key,
              ),
            );
          else if (created) {
            // The task exists; the message is held here until this phone can
            // queue it, under the same key, when the person asks again.
            const issue =
              clientIssue(error, { operation: "action", label: "start this task" })?.code ===
              "queue-full"
                ? ({ code: "queue-full" } as const)
                : ({ code: "storage-unavailable" } as const);
            setLine(
              issueLine(issue, key, {
                label: clientIssueActions.retry,
                onPress: () => {
                  const record = drafts.readTaskStart(deploymentId, userId, draftKey);
                  if (record !== null) void resume.current(record);
                },
              }),
            );
          } else if (isHostRefusal(error)) {
            const issue = clientIssue(error, { operation: "action", label: "start this task" });
            if (issue !== null) setLine(issueLine({ ...issue, done: "started" }, key));
          }
        }
      } finally {
        inFlight.current = false;
        setSending(false);
        // Written down by now, or refused and back in the field.
        setStarting(null);
        // The connection became ready again while this attempt ran, so the
        // resume it would have started was skipped: go again for it.
        const now = hostClient.connection.getSnapshot();
        if (mounted.current && now.phase === "ready" && now.readyRevision !== startRevision) {
          const record = drafts.readTaskStart(deploymentId, userId, draftKey);
          if (record?.ownerScope === ownerScope) queueMicrotask(() => void resume.current(record));
        }
      }
    },
    [
      activeFolder,
      aiSharing,
      client,
      confirmedOutsideFolder,
      deploymentId,
      draftKey,
      drafts,
      files,
      hostClient,
      normalizedAgentHome,
      onClearFolder,
      onStarted,
      places,
      reduceMotion,
      staged,
      text,
      userId,
    ],
  );

  // A message already handed over under its keys goes on by itself: on
  // arrival, and each time the connection is ready again.
  resume.current = send;
  const heldKey = held?.idempotencyKey ?? null;
  useEffect(() => {
    if (heldKey === null || phase !== "ready") return;
    const record = drafts.readTaskStart(deploymentId, userId, draftKey);
    if (record !== null && record.ownerScope === scopeKey) void resume.current(record);
  }, [deploymentId, draftKey, drafts, heldKey, phase, readyRevision, scopeKey, userId]);

  // Once the task has faded in over this screen, it is Home again underneath.
  useEffect(() => {
    if (handedOff === null) return;
    const settle = () => setHandedOff(null);
    const ended = navigation.addListener("transitionEnd", settle);
    const back = navigation.addListener("focus", settle);
    return () => {
      ended();
      back();
    };
  }, [handedOff, navigation]);

  const discardHeld = (record: TaskStartRecord) => {
    if (inFlight.current) return;
    void drafts.clearTaskStart(deploymentId, userId, draftKey, record.idempotencyKey).then(
      (cleared) => {
        if (cleared) {
          forgetDraftFiles(files, record.localUris ?? []);
          if (scope && record.ownerScope === scopeKey)
            void hostMessageOutbox(hostClient)
              ?.forgetHandoff(scope, record.idempotencyKey)
              .catch(noop);
          setLine(null);
        }
      },
      () => setLine(issueLine({ code: "storage-unavailable" }, record.idempotencyKey)),
    );
  };
  const otherStart = savedStart !== null && held === null ? savedStart : null;
  const otherStartLine: ActionLineValue | null =
    otherStart && scopeKey
      ? {
          key: otherStart.idempotencyKey,
          text: otherStart.ownerScope
            ? "A held message belongs to your previous sign-in."
            : "A message from an earlier version is waiting. Send it with this sign-in?",
          tone: "muted",
          link: otherStart.ownerScope
            ? {
                label: "Remove",
                onPress: () => discardHeld(otherStart),
              }
            : {
                label: "Resume",
                onPress: () => {
                  void drafts
                    .bindTaskStartLogin(
                      deploymentId,
                      userId,
                      draftKey,
                      otherStart.idempotencyKey,
                      scopeKey,
                    )
                    .then(
                      (record) => {
                        if (record) void resume.current(record);
                      },
                      () =>
                        setLine(
                          issueLine({ code: "storage-unavailable" }, otherStart.idempotencyKey),
                        ),
                    );
                },
              },
        }
      : null;
  const sent = held ?? starting ?? handedOff;
  // Where a new task runs is the composer's: a section of its `+` menu, and the computer's name
  // beside the model while it is not the main computer.
  const composerComputers = useMemo(
    () =>
      computers.length > 1
        ? {
            away:
              selectedComputer !== null && !selectedComputer.home ? selectedComputer.name : null,
            choice: {
              computers,
              disabledReason: otherStart === null ? null : "Wait for the current change to finish.",
              onSelect: selectComputer,
              selectedEnvironmentId: execution.environmentId,
            },
          }
        : undefined,
    [computers, execution.environmentId, otherStart, selectComputer, selectedComputer],
  );
  // Under the question, only when the computer can't take a task now.
  const contextLine = (
    <HomeContextLine
      detail={selectedComputer?.detail}
      name={selectedComputer?.name ?? computerName}
      status={
        phase !== "ready" || (selectedComputer && !selectedComputer.online)
          ? "offline"
          : selectedComputer &&
              (!selectedComputer.canExecuteTasks || selectedComputer.agentsStopped)
            ? "unavailable"
            : "live"
      }
    />
  );
  // What Send came to and what the draft carries, under that line.
  const notices = (
    <>
      {activeFolder ? (
        <View style={styles.folderCard}>
          <View style={styles.folderRow}>
            <AppText
              ellipsizeMode="middle"
              numberOfLines={1}
              role="caption"
              style={styles.folderPath}
              tone={folderOutsideHome ? "default" : "muted"}
            >
              {`Folder: ${activeFolder}`}
            </AppText>
            {onClearFolder ? (
              <Pressable
                accessibilityLabel="Clear folder"
                accessibilityRole="button"
                onPress={onClearFolder}
                style={styles.folderAction}
              >
                <AppText role="caption" tone="muted">
                  Clear
                </AppText>
              </Pressable>
            ) : null}
          </View>
          {needsOutsideConfirm ? (
            <View style={styles.folderConfirmRow}>
              <AppText role="caption" style={styles.folderWarning} tone="muted">
                Outside Agent home. Review this path before starting.
              </AppText>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setConfirmedOutsideFolder(folderConfirmKey);
                  setLine(null);
                }}
                style={styles.folderConfirmButton}
              >
                <AppText role="caption" tone="default">
                  Confirm folder
                </AppText>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
      {line === null ? null : <ActionLine line={line} onDismiss={() => setLine(null)} />}
      {otherStartLine ? <ActionLine line={otherStartLine} /> : null}
      {drafts.readDraftUnsaved(deploymentId, userId, draftKey) ? <DraftUnsaved /> : null}
    </>
  );

  return (
    <FirstMessageComposer
      autoFocus={props.autoFocus}
      avoidKeyboard={props.avoidKeyboard}
      blocker={blocker}
      computers={composerComputers}
      draft={{ drafts, key: draftKey }}
      voice={props.voice === true}
      onVoiceLine={setLine}
      held={held !== null || otherStart !== null}
      execution={execution}
      hostClient={hostClient}
      inputRef={input}
      onChangeText={changeText}
      onChooseAI={(pickerAttemptId, conversation) =>
        navigation.navigate("NewThread", {
          ...(conversation ? { conversation: true } : {}),
          deploymentId,
          ...(execution.environmentId === null ? {} : { environmentId: execution.environmentId }),
          ...(pickerAttemptId === undefined ? {} : { pickerAttemptId }),
        })
      }
      onDismissStarter={suggestions.dismiss}
      onPickStarter={(starter) => {
        if (!starter.home) return;
        const home = computers.find((computer) => computer.home);
        if (home && home.environmentId !== execution.environmentId) {
          selectComputer(home.environmentId);
        }
      }}
      onRemoveQuote={noop}
      onSend={(selection, committedText) => void send(null, selection, committedText)}
      pinned={
        sent === null && hold ? (
          <MainComputerHoldNotice
            detail={
              hold.kind === "moving"
                ? `${hold.step} · ${mainComputerWords("move.heldDetail")}`
                : hold.detail
            }
            title={hold.title}
          />
        ) : null
      }
      list={listed}
      refreshControl={
        listed ? (
          <RefreshControl
            onRefresh={() => {
              setRefreshing(true);
              void refreshNow(hostClient).finally(() => setRefreshing(false));
            }}
            refreshing={refreshing}
            tintColor={color.muted}
          />
        ) : undefined
      }
      scrollRef={tasksRoot?.scrollRef}
      tabDock={tasksRoot !== null}
      places={places}
      placeholder="Ask Opensteer to…"
      usageScope={{ deploymentId, userId }}
      quote={null}
      savedAttachmentKeys={draft?.attachments?.map(attachmentKey) ?? []}
      selectionLabel={
        selection === null && execution.blocked === null
          ? "Choose AI"
          : executionLabel(placements, (selection ?? execution.blocked)!)
      }
      sending={sending}
      staged={staged}
      started={sent !== null}
      // The open tasks are what to look at first; ways to begin are for an empty Tasks.
      starters={listed ? undefined : suggestions.starters}
      // While what was sent is being written down, the draft still holds it.
      text={starting === null ? text : ""}
      topInset={props.topInset}
    >
      {sent !== null ? (
        <View style={styles.invitation}>
          <FirstMessageStarted
            hostClient={hostClient}
            key={sent.idempotencyKey}
            message={sent}
            phase={sending || held === null ? "sending" : "waiting"}
            userId={userId}
          />
          {line === null || held === null ? null : (
            <ActionLine line={line} onDismiss={() => setLine(null)} />
          )}
          {held && !sending ? (
            <ActionLine
              line={{
                key: `remove:${held.idempotencyKey}`,
                text: "This message is held on your phone.",
                tone: "muted",
                link: { label: "Remove from Home", onPress: () => discardHeld(held) },
              }}
            />
          ) : null}
        </View>
      ) : listed && openList !== null && tasksRoot !== null ? (
        <Animated.View exiting={exit}>
          <OpenTasks
            deploymentId={deploymentId}
            doneCount={doneCount}
            hostClient={hostClient}
            list={openList}
            notices={notices}
            onOpenDone={tasksRoot.onOpenDone}
            onOpenScheduled={tasksRoot.onOpenScheduled}
            onOpenTask={tasksRoot.onOpenTask}
            title={homeQuestion}
            userId={userId}
          />
        </Animated.View>
      ) : (
        <Animated.View exiting={exit} style={styles.invitation}>
          <FirstMessageInvitation context={contextLine} title={homeQuestion} />
          {notices}
          {tasksRoot === null || doneCount === 0 ? null : (
            <TaskLinks
              doneCount={doneCount}
              onOpenDone={tasksRoot.onOpenDone}
              onOpenScheduled={tasksRoot.onOpenScheduled}
            />
          )}
        </Animated.View>
      )}
    </FirstMessageComposer>
  );
}

/**
 * Home over a saved view, before this computer has answered on this launch:
 * the composer keeps the person's draft, and Send says why no task started.
 * The live composer takes over, reading the same draft, once the Host is here.
 */
export function HeldNewTaskPane(props: {
  readonly deploymentId: string;
  /** Whose saved view this is, and so whose draft. */
  readonly userId: UserId;
  readonly connection: ClientConnection | null;
  readonly name: string | null;
  readonly avoidKeyboard: boolean;
  readonly topInset?: number | undefined;
  readonly voice?: boolean;
  /** What scrolls above the composer, for going back to its start. */
  readonly scrollRef?: Ref<ScrollViewInstance> | undefined;
  /** Drawn as Tasks: the composer shares its row with the tab dock. */
  readonly tabDock?: boolean;
}): ReactNode {
  const navigation = useNavigation<NativeStackNavigationProp<RootParamList>>();
  const { drafts } = useMobileClient();
  const { connection, deploymentId, userId } = props;
  const draftKey = newTaskDraftKey(homeDraftId);
  useDraftVersion(drafts, deploymentId, userId, draftKey);
  const text = drafts.readDraft(deploymentId, userId, draftKey)?.text ?? "";
  const away = useMainComputerAway(connection);
  const input = useRef<ComposerEditorHandle>(null);
  const [line, setLine] = useState<ActionLineValue | null>(null);
  const changeText = (next: string): void => {
    setLine(null);
    void drafts.writeDraft(deploymentId, userId, draftKey, next, { debounce: true }).catch(noop);
  };
  const send = (): void => {
    const state = connection?.getSnapshot() ?? null;
    const issue = notSent("started", {
      name: state?.name ?? props.name,
      network: state?.network ?? "unknown",
      target: "computer",
    });
    setLine(issueLine(issue, `not-started:${Date.now()}`));
  };
  return (
    <FirstMessageComposer
      attach={false}
      avoidKeyboard={props.avoidKeyboard}
      blocker={away ? { choose: false, reason: away.title } : null}
      draft={{ drafts, key: draftKey }}
      execution={heldExecution}
      held={false}
      hostClient={null}
      inputRef={input}
      onChangeText={changeText}
      onChooseAI={() => navigation.navigate("NewThread", { deploymentId })}
      onRemoveQuote={noop}
      onSend={send}
      onVoiceLine={setLine}
      placeholder="Ask Opensteer to…"
      quote={null}
      savedAttachmentKeys={[]}
      scrollRef={props.scrollRef}
      selectionLabel="Choose AI"
      sending={false}
      staged={noAttachments}
      starters={undefined}
      tabDock={props.tabDock === true}
      text={text}
      topInset={props.topInset}
      usageScope={{ deploymentId, userId }}
      voice={props.voice === true}
    >
      <View style={styles.invitation}>
        <FirstMessageInvitation
          context={<HomeContextLine name={props.name} status="held" />}
          title={homeQuestion}
        />
        {line === null ? null : <ActionLine line={line} onDismiss={() => setLine(null)} />}
        {drafts.readDraftUnsaved(deploymentId, userId, draftKey) ? <DraftUnsaved /> : null}
      </View>
    </FirstMessageComposer>
  );
}

function DraftUnsaved(): ReactNode {
  const { title, detail } = presentClientIssue({ code: "draft-unsaved" });
  return <Notice detail={detail ?? ""} title={title} tone="neutral" />;
}

const heldExecution = firstMessageExecution({
  environments: [],
  executionPreferences: emptyExecutionPreferences,
  harnesses: [],
});
const noAttachments: DraftAttachments = {
  dismissNotice: noop,
  items: [],
  notice: null,
  waiting: false,
  pick: async () => undefined,
  paste: async () => undefined,
  release: noop,
  remove: noop,
  restore: noop,
  retry: noop,
};

function noop(): void {}

/** A reason this screen itself has for not starting the task; nothing was written down. */
class NotStarted extends Error {
  readonly words: string;
  constructor(words: string) {
    super(words);
    this.words = words;
  }
}

function selectNewTaskHost(snapshot: HostSnapshot) {
  return {
    accountsKnown: snapshot.loadedResources.includes("harness"),
    agentHome: snapshot.personalSettings?.agentHome.path ?? null,
    environments: snapshot.environments,
    executionPreferences: snapshot.executionPreferences,
    harnesses: snapshot.harnesses,
    machines: snapshot.machines,
  };
}

function sameNewTaskHost(
  left: ReturnType<typeof selectNewTaskHost>,
  right: ReturnType<typeof selectNewTaskHost>,
): boolean {
  return (
    left.accountsKnown === right.accountsKnown &&
    left.agentHome === right.agentHome &&
    left.environments === right.environments &&
    left.executionPreferences === right.executionPreferences &&
    left.harnesses === right.harnesses &&
    left.machines === right.machines
  );
}

const styles = StyleSheet.create({
  folderAction: { paddingHorizontal: space[8], paddingVertical: space[4] },
  folderCard: {
    backgroundColor: color.surfaceElevated,
    borderColor: color.lineStrong,
    borderRadius: 12,
    borderWidth: 1,
    gap: space[8],
    paddingHorizontal: space[12],
    paddingVertical: space[10],
  },
  folderConfirmButton: {
    alignSelf: "flex-start",
    backgroundColor: color.emberWash,
    borderColor: color.emberLine,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: space[10],
    paddingVertical: space[6],
  },
  folderConfirmRow: { gap: space[8] },
  folderPath: { flex: 1 },
  folderRow: { alignItems: "center", flexDirection: "row", gap: space[8] },
  folderWarning: { color: color.textSoft },
  // The composer's content keeps its own gap between the invitation's parts.
  invitation: { gap: space[16] },
  waiting: { alignItems: "center", flex: 1, justifyContent: "center" },
});

const selectMainComputer = (snapshot: HostSnapshot) => snapshot.mainComputer;
