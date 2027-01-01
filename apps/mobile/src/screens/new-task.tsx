import { useDraftVersion } from "../thread/use-draft-version.js";
import { withPlace } from "@opensteer/client/composer-shelf";
import { clientScopeKey } from "@opensteer/client/connections";
import { clientIssue } from "@opensteer/client/feedback";
import {
  useClientConnection,
  useHostSelector,
  useHostSelectorWhen,
  useManagerSetUp,
  useModelName,
  useNewTaskChoice,
  useTaskStarts,
  useWorkspaceWake,
} from "@opensteer/client/react";
import { type ActionLineValue } from "../ui/action-line.js";
import { issueLine, unsavedDraftNotice } from "../ui/client-feedback.js";
import { ContactAvatar } from "../ui/task-mark.js";
import { notSentIssue } from "../ui/connection-live.js";
import { authorizeAiSharing, useAiSharing } from "../ui/ai-sharing.js";
import { isAbsoluteThreadFolder, newThreadFolder, type UserId } from "@opensteer/core";
import {
  assertMessageLogin,
  companyRefuses,
  engineAccessMode,
  enqueueDraft,
  hostMessageOutbox,
  managerStart,
  managerWords,
  taskMark,
  mutationIdempotencyKey,
  newTaskExecution,
  quietReturn,
  newTaskPlace,
  placementForSelection,
  rememberFreePick,
  resolveExecutionSelection,
  sameWorkspaceTarget,
  startsManager,
  writtenForChat,
  type HostClient,
  type HostSnapshot,
  type ExecutionSelection,
  type MessageTakeBack,
} from "@opensteer/client/host";
import { CompanyHeldNotice } from "../company/company-lazy.js";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import type { MobileClientState } from "../client/mobile-client.js";
import type { RootParamList } from "../navigation.js";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import type { ComposerEditorHandle } from "@opensteer/client/references";
import * as Haptics from "expo-haptics";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  View,
  type ScrollViewInstance,
} from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import {
  draftHasContent,
  newTaskDraftKey,
  threadDraftRevision,
  type ThreadDraftStore,
} from "../client/thread-drafts.js";
import type { FirstMessageAttachmentDraftScope } from "../platform/attachment-draft-files.js";
import { color, space } from "../theme.js";
import { NewGroupSheet } from "../threads/group-name.js";
import {
  attachmentKey,
  draftAttachmentPart,
  forgetDraftFiles,
  sameDraftAttachmentKeys,
  useDraftAttachments,
} from "../thread/draft-attachments.js";
import {
  listedModelName,
  firstMessageBlocker,
  FirstMessageComposer,
} from "../thread/first-message.js";
import { FirstMessages } from "../thread/first-messages.js";
import { useDraftPick } from "../thread/use-draft-pick.js";
import { useDraftPlaces } from "../thread/shelf/use-composer-shelf.js";
import { dismissKeyboard } from "../ui/composer-editor.js";
import { useMobileClient, useMobileSelector } from "../ui/mobile-client-context.js";
import { bubbleSettleMs } from "../ui/motion.js";
import { newTaskDraftId } from "../home/home-draft.js";
import { HomeContextLine, homeComputerStatus } from "../home/home-context-line.js";
import { delay } from "@opensteer/shared/delay";
import { AnswerPill } from "../thread/answer-pill.js";
import {
  ComposerOutcome,
  ComposerNotice,
  useMainComputerNotice,
} from "../thread/composer-notice.js";
import { AppText } from "../ui/primitives.js";

const homeQuestion = "What do you want to get done?";

const selectTaskGroups = (snapshot: HostSnapshot) => snapshot.taskGroups;

const selectUserId = (snapshot: { readonly user: { readonly id: UserId } | null }) =>
  snapshot.user?.id ?? null;

/**
 * Drawn as Home, a root of the Home's stack: the composer shares its row with the tab dock. The
 * tasks themselves are in the sidebar, so Home is only ever a new task.
 */
export interface HomeRoot {
  /** What scrolls above the composer, for going back to its start. */
  readonly scrollRef: Ref<ScrollViewInstance>;
}

/**
 * A new task, before it exists: made by its first message, so looking and
 * leaving leaves nothing behind. Drawn as Home, or beside a page on a wider
 * window; both are views of the one Home draft. A personal manager being set
 * up is drawn here too, from a draft of its own. It mounts only once the
 * signed-in person is known, keyed by them and by the draft, because
 * everything here belongs to that one draft.
 */
interface NewTaskProps {
  readonly autoFocus: boolean;
  readonly deploymentId: string;
  /** Optional drafted task folder (relative to Agent home or absolute path). */
  readonly folder?: string | null | undefined;
  /** The group the task starts in; null for none. */
  readonly groupId: string | null;
  readonly onGroup: (groupId: string | null) => void;
  readonly hostClient: HostClient | null;
  /** The task is a personal manager, being set up: a chat on the main computer. */
  readonly manager?: boolean | undefined;
  readonly onManager?: ((manager: boolean) => void) | undefined;
  /** The native editor can take focus without a touch, including from a keyboard. */
  readonly onEditorFocus?: (() => void) | undefined;
  /** Changes the drafted task folder; null starts the task in Agent home instead. */
  readonly onFolder?: ((folder: string | null) => void) | undefined;
  /** The Host has made the task. Answers whether the reader is now looking at it. */
  readonly onStarted: (threadId: string) => boolean;
  /** Drawn as Home, a screen of its own: it keeps clear of the keyboard itself. */
  readonly avoidKeyboard: boolean;
  /** The room above the content: see `FirstMessageComposer`. */
  readonly topInset?: number | undefined;
  /** Home's composer: with nothing written, its circle starts Voice. */
  readonly voice?: boolean;
  /** Drawn as Home rather than beside a page. */
  readonly root?: HomeRoot | undefined;
}

/** The draft owns the native editor. Attaching its Host must not replace a focused field. */
export function NewTaskPane(props: NewTaskProps): ReactNode {
  const userId = useHostSelectorWhen(props.hostClient, true, selectUserId, null);
  if (props.hostClient === null || userId === null) {
    return (
      <View style={styles.waiting}>
        <ActivityIndicator color={color.muted} />
      </View>
    );
  }
  return (
    <NewTask
      {...props}
      hostClient={props.hostClient}
      key={`${props.deploymentId}:${userId}:${newTaskDraftId(props.manager)}`}
      userId={userId}
    />
  );
}

function NewTask(
  props: NewTaskProps & {
    readonly hostClient: HostClient;
    readonly userId: UserId;
  },
): ReactNode {
  const navigation = useNavigation<NativeStackNavigationProp<RootParamList>>();
  const client = useMobileClient();
  const drafts = client.drafts;
  const { deploymentId, hostClient, onFolder, onGroup, onManager, onStarted, userId } = props;
  const manager = props.manager === true;
  const snapshot = useHostSelector(hostClient, selectNewTaskHost, sameNewTaskHost);
  const root = props.root ?? null;
  const draftId = newTaskDraftId(manager);
  const draftKey = newTaskDraftKey(draftId);
  useDraftVersion(drafts, deploymentId, userId, draftKey);
  const isRestoring = () => drafts.isRestoring(deploymentId, userId, draftKey);
  const draft = drafts.readDraft(deploymentId, userId, draftKey);
  const groups = useHostSelector(hostClient, selectTaskGroups);
  const group = groups?.find(({ id }) => id === props.groupId) ?? null;
  const groupId = group?.id ?? null;
  // A new group the person is naming for this task, while they name it.
  const [naming, setNaming] = useState<object | null>(null);
  // The naming whose group, once made, takes the task: none once its sheet is dismissed, the
  // task is put in another group (even back in the one it left), or the screen goes.
  const placing = useRef<object | null>(null);
  useLayoutEffect(
    () => () => {
      placing.current = null;
    },
    [groupId],
  );
  const activeFolder = props.folder ? newThreadFolder(props.folder) : null;
  const text = draft?.text ?? "";
  const connection = hostClient.connection;
  const state = useClientConnection(connection);
  const scope = state?.scope ?? null;
  const phase = state?.phase;
  const selectComputerName = useCallback(
    ({ rows }: MobileClientState) =>
      rows.find((row) => row.deploymentId === deploymentId)?.name ?? null,
    [deploymentId],
  );
  const computerName = useMobileSelector(selectComputerName);
  const scopeKey = clientScopeKey(scope);
  const input = useRef<ComposerEditorHandle>(null);
  const files = useMemo<FirstMessageAttachmentDraftScope>(
    () => ({ deploymentId, draftId, kind: "new-task", userId }),
    [deploymentId, draftId, userId],
  );
  const [sending, setSending] = useState(false);
  // The task just sent, from Send until it has faded in over this screen or has to wait: this
  // screen is that task meanwhile, so the task taking over moves nothing.
  const [sentKey, setSentKey] = useState<string | null>(null);
  const outbox = hostMessageOutbox(hostClient);
  const starts = useTaskStarts(outbox);
  const sentAt = useRef(0);
  const keyboardDown = useRef<Promise<void>>(Promise.resolve());
  const reduceMotion = useReducedMotion();
  // What Send came to when no task was started: said above the composer,
  // with the draft kept, until the words change or Send is pressed again.
  const [line, setLine] = useState<ActionLineValue | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const staged = useDraftAttachments({ client: hostClient, draftKey, drafts, files });
  // The places Ask, Tabs on `+`, or `@` put on this draft, kept with
  // the words until they are sent or removed.
  const places = useDraftPlaces({ deploymentId, draftKey, drafts, hostClient, userId });

  const draftPick = useDraftPick(drafts, deploymentId, userId, draftKey);
  const choice = useNewTaskChoice({
    draft: draftPick,
    home: snapshot,
    // A manager works in Agent home.
    main: manager || (activeFolder !== null && !isAbsoluteThreadFolder(activeFolder)),
    saved: draft?.workspaceTarget,
    scope: scopeKey,
  });
  const {
    chosenEnvironmentId,
    execution,
    pickComputer: selectComputer,
    releaseWorkspace,
    target,
  } = choice;
  // A pick may precede the first word or attachment. Only a draft with
  // content keeps it, and a later edit to the text must not undo it.
  const hasWorkspaceDraft = draft !== null && Boolean(target || draft.workspaceTarget);
  useLayoutEffect(() => {
    if (!hasWorkspaceDraft || (target && target.scope !== scopeKey)) return;
    const saved = drafts.readDraft(deploymentId, userId, draftKey);
    if (saved && !sameWorkspaceTarget(saved.workspaceTarget, target))
      void drafts.writeWorkspaceTarget(deploymentId, userId, draftKey, target).catch(noop);
  }, [deploymentId, draftKey, drafts, hasWorkspaceDraft, scopeKey, target, userId]);
  const { computers } = execution;
  const selectedComputer = computers.selected;
  const { placements, selection } = execution;
  const chosenModel = selection ?? execution.blocked;
  const modelName = useModelName(
    chosenModel?.modelSelection.modelId ?? null,
    chosenModel ? listedModelName(placements, chosenModel) : undefined,
  );
  // While agents can't work a new task waits, and the line above the field says why.
  const mainComputerLine = useMainComputerNotice(hostClient);
  // Until the socket confirms a scope, we cannot judge the saved workspace owner.
  const wake = useWorkspaceWake(
    scopeKey === null ? null : hostClient,
    selectedComputer,
    chosenEnvironmentId,
    scopeKey,
    {
      target,
      home: computers.options.find((item) => item.home),
      select: selectComputer,
    },
  );
  const blocker =
    scopeKey === null && phase !== "ready"
      ? null
      : wake && !wake.sends
        ? { choose: false, reason: null }
        : firstMessageBlocker({
            attachmentsReady: staged.settled,
            accountsKnown: snapshot.accountsKnown,
            accountsOnlyFrom: snapshot.accountsOnlyFrom,
            execution,
          });

  const changeText = (next: string): void => {
    setLine(null);
    if (next !== text) wake?.onWrite?.();
    // A refused save keeps the words on screen; the store says it is unsaved.
    void drafts.writeDraft(deploymentId, userId, draftKey, next, { debounce: true }).catch(noop);
  };

  /**
   * Moves the whole new task to this phone's outbox: its words, files and places, where it runs
   * and the AI picked for it. The outbox starts it once the Host can be reached, under one key, so
   * a crash or a lost answer neither starts it twice nor leaves a task without its message.
   */
  const aiSharing = useAiSharing();
  const send = async (
    requestedSelection: ExecutionSelection | null = null,
    committedText?: string,
  ): Promise<void> => {
    if (inFlight.current || isRestoring() || (wake && !wake.sends)) return;
    const scope = hostClient.connection.getSnapshot().scope;
    const ownerScope = clientScopeKey(scope);
    if (!scope || !ownerScope || outbox === null) {
      const issue = notSentIssue(hostClient, "started") ?? { code: "storage-unavailable" };
      setLine(issueLine(issue, `not-started:${Date.now()}`));
      return;
    }
    const assertCurrent = () =>
      assertMessageLogin(scope, hostClient.connection.getSnapshot().scope);
    // The field's last keystroke can still be on its way to React: read what it holds now.
    const field = input.current;
    let words = (committedText ?? text).trim();
    if (committedText === undefined && field !== null) {
      const flushed = await field
        .flushPendingInput(field.readSnapshot().generation)
        .catch(() => null);
      if (flushed === null || flushed.composing) return;
      words = flushed.text.trim();
    }
    if (staged.renew()) return;
    const carriedPlaces = places.carried();
    const carried = staged.items;
    const source = await drafts.readSavedDraft(deploymentId, userId, draftKey);
    const revision = threadDraftRevision(source);
    if (
      !revision ||
      (source?.text.trim() ?? "") !== words ||
      !sameWorkspaceTarget(source?.workspaceTarget, target) ||
      JSON.stringify(source?.places ?? []) !== JSON.stringify(carriedPlaces) ||
      !sameDraftAttachmentKeys(source?.attachments ?? [], carried)
    ) {
      setLine(issueLine({ code: "draft-changed" }, `start:${Date.now()}`));
      return;
    }
    if (!(await authorizeAiSharing(aiSharing, hostClient))) return;
    if (!mounted.current || inFlight.current || isRestoring()) return;
    inFlight.current = true;
    setSending(true);
    setLine(null);
    try {
      assertCurrent();
      // A pick made while the words were being saved is the one that is sent.
      const pick = drafts.readDraft(deploymentId, userId, draftKey)?.pick;
      const live = newTaskExecution({ ...hostClient.getSnapshot(), chosenEnvironmentId }, pick);
      const chosen =
        requestedSelection === null
          ? live.selection
          : resolveExecutionSelection(requestedSelection, live.runnable);
      if (chosen === null) throw new NotStarted("Choose which AI runs this task before sending.");
      if (target && (target.scope !== ownerScope || target.environmentId !== chosen.environmentId))
        throw new NotStarted("Choose a computer for this draft before sending.");
      const placement = placementForSelection(live.placements, chosen);
      const accessMode = placement
        ? engineAccessMode(live.keptAccessMode, placement)
        : live.keptAccessMode;
      if (accessMode === null) throw new NotStarted(live.accessReason ?? "Choose another AI.");
      const { harnessInstanceId, modelSelection } = chosen;
      const content = [
        ...(words ? [{ type: "text" as const, text: words }] : []),
        ...carriedPlaces,
        ...carried.flatMap((item) => draftAttachmentPart(item) ?? []),
      ];
      const key = await enqueueDraft(
        outbox,
        scope,
        {
          type: "thread.start",
          environmentId: chosen.environmentId,
          execution: { accessMode, harnessInstanceId, modelSelection },
          picked: live.picked,
          ...(manager
            ? startsManager(content)
            : {
                content,
                ...(activeFolder ? { folder: activeFolder } : {}),
                ...(groupId ? { groupId } : {}),
              }),
          idempotencyKey: mutationIdempotencyKey("message"),
        },
        {
          target: draftKey,
          revision,
          assertCurrent,
          bindDraft: () => drafts.bindSend(scope, draftKey, revision),
          localAttachmentUris: carried.map((item) => item.localUri),
        },
      );
      rememberFreePick(hostClient, chosen);
      sentAt.current = Date.now();
      setSentKey(key);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      keyboardDown.current = dismissKeyboard();
      const cleared = await drafts
        .consume(deploymentId, userId, draftKey, revision, pick)
        .catch(() => false);
      if (!cleared) return;
      void outbox.forgetHandoff(scope, key).catch(noop);
      if ((drafts.readDraft(deploymentId, userId, draftKey)?.text ?? "") === "") {
        field?.restore({
          composing: false,
          generation: field.readSnapshot().generation + 1,
          selection: { start: 0, end: 0 },
          text: "",
        });
        places.reset();
      }
      staged.release(carried.map(attachmentKey));
      releaseWorkspace();
      if (!manager && activeFolder) onFolder?.(null);
      if (!manager && groupId) onGroup(null);
    } catch (error) {
      if (!mounted.current) return;
      const key = `start:${Date.now()}`;
      const issue = clientIssue(error, { operation: "action", label: "save this message" });
      if (error instanceof NotStarted)
        setLine({ key, text: error.words, tone: "muted", haptic: "warning" });
      else if (issue !== null) setLine(issueLine(issue, key));
    } finally {
      inFlight.current = false;
      if (mounted.current) setSending(false);
    }
  };

  const sentRow = starts.rows.find(({ localId }) => localId === sentKey) ?? null;
  const started = sentKey === null ? undefined : starts.started.get(sentKey);
  // Only a start that is on its way keeps this screen. One that has to wait, or was refused, goes
  // above the composer, which can write the next one meanwhile.
  const underWay =
    started !== undefined ||
    (sentRow !== null &&
      phase === "ready" &&
      (sentRow.phase === "sending" || (sentRow.phase === "waiting" && !sentRow.uncertain)));
  // What was sent is no longer this screen, which is a new task again: a manager is set up once.
  const settle = useEffectEvent(() => {
    if (manager) onManager?.(false);
    else setSentKey(null);
  });
  useEffect(() => {
    if (sentKey !== null && !underWay) setSentKey(null);
  }, [sentKey, underWay]);
  const sent = underWay ? (started?.row ?? sentRow) : null;

  // Whoever has a chat goes on in it, with what they wrote here: all of it, once its files are on
  // the Home. What was just sent opens it by itself, below.
  const { chatId, held } = useManagerSetUp(hostClient, manager);
  const goOn = useEffectEvent((chatId: string) => {
    void moveToChat(drafts, files, draftKey, chatId).catch(noop);
    onStarted(chatId);
    onManager?.(false);
  });
  const busy = sentKey !== null || sending || !staged.settled;
  useEffect(() => {
    if (chatId !== null && !busy) goOn(chatId);
  }, [chatId, busy]);

  const openStarted = useEffectEvent((threadId: string) => {
    const active = client.getSnapshot().selection;
    const opened =
      active.deploymentId === deploymentId &&
      active.hostClient === hostClient &&
      onStarted(threadId);
    if (!opened) settle();
  });
  const startedId = started?.threadId;
  // Returning to New task starts a fresh visit even while the previous start awaits its answer.
  // The outbox still shows that message here. A manager's setup stays put until it has a chat.
  const resetOnReturn = manager ? startedId !== undefined : sentKey !== null;
  useEffect(() => {
    if (!resetOnReturn) return;
    return navigation.addListener("focus", () => settle());
  }, [navigation, resetOnReturn]);
  useEffect(() => {
    if (startedId === undefined) return;
    let waiting = true;
    // The task takes over only once what was sent has settled where the task draws it and the
    // keyboard is down, so its first frame is this one's last.
    const rising = reduceMotion ? 0 : sentAt.current + bubbleSettleMs - Date.now();
    void Promise.all([keyboardDown.current, rising > 0 ? delay(rising) : undefined]).then(() => {
      if (waiting) openStarted(startedId);
    });
    // Once the task has faded in over this screen, it is Home again underneath.
    const ended = navigation.addListener("transitionEnd", () => settle());
    return () => {
      waiting = false;
      ended();
    };
  }, [navigation, reduceMotion, startedId]);

  // Edit prepends to the saved draft. Finish native typing first and hold the field through
  // that write, or a keystroke based on the old text can replace the returned words.
  const onEdit = async (key: string): Promise<MessageTakeBack> => {
    const command = starts.rows.find(({ localId }) => localId === key)?.command;
    if (command?.type !== "thread.start" || !outbox || inFlight.current) return "occupied";
    const release = drafts.holdRestore(
      deploymentId,
      userId,
      newTaskDraftKey(newTaskDraftId(command.chat)),
    );
    if (!release) return "occupied";
    inFlight.current = true;
    try {
      const field = input.current;
      if (field && (await field.flushPendingInput(field.readSnapshot().generation)).composing)
        return "occupied";
      const result = await outbox.restoreDraft(key);
      if (result === "restored" && mounted.current) {
        onManager?.(command.chat === true);
        if (!command.chat) {
          onFolder?.(command.folder ?? null);
          onGroup(command.groupId ?? null);
        }
      }
      return result;
    } finally {
      inFlight.current = false;
      release();
    }
  };
  const status = wake?.waking
    ? null
    : homeComputerStatus(selectedComputer, phase === "ready" ? "ready" : "offline");
  const place = newTaskPlace({ computers, folder: activeFolder, group, groups });
  const written = text.trim() !== "" || staged.items.length > 0 || places.chosen > 0;
  const startManager = async (): Promise<void> => {
    await drafts.writeDraft(deploymentId, userId, draftKey, managerWords.hello);
    // Which AI is the one thing left to choose: the words wait in the field for it.
    if (blocker !== null)
      return navigation.navigate("NewThread", {
        deploymentId,
        ...(execution.environmentId === null ? {} : { environmentId: execution.environmentId }),
        manager: true,
      });
    await send(null, managerWords.hello);
  };
  const contextLine = manager ? (
    <View style={styles.manager}>
      <AppText role="body" style={styles.managerWords} tone="soft">
        {managerWords.intro}
      </AppText>
      <AppText role="secondary" style={styles.managerWords} tone="muted">
        {managerWords.model}
      </AppText>
      {written || held !== null ? null : (
        <AnswerPill
          busy={sending}
          disabled={blocker !== null && !blocker.choose}
          label={managerWords.sayHi}
          onPress={() => void startManager().catch(noop)}
          tone="primary"
        />
      )}
    </View>
  ) : place.length > 0 || status ? (
    <HomeContextLine
      computers={computers}
      disabledReason={sending ? "Wait for the current change to finish." : null}
      fallbackName={computerName}
      group={group}
      groups={groups ?? []}
      onClearFolder={onFolder && (() => onFolder(null))}
      onGroup={onGroup}
      onNewGroup={() => {
        const request = {};
        placing.current = request;
        setNaming(request);
      }}
      onSelect={selectComputer}
      place={place}
      status={status}
    />
  ) : null;
  // What Send came to and what the draft carries, under that line.
  const notices = (
    <>
      {wake?.message ? (
        <ComposerNotice
          action={wake.action ? { label: wake.action.label, onPress: wake.action.run } : null}
          tone="waiting"
        >
          {wake.message}
        </ComposerNotice>
      ) : null}
      {starts.rows.length === 0 ? null : (
        <FirstMessages
          deploymentId={deploymentId}
          hostClient={hostClient}
          onNotice={setLine}
          onEdit={onEdit}
          rows={starts.rows}
          userId={userId}
        />
      )}
      {root && !manager && !written && snapshot.canConnect && !snapshot.companyWaits && (
        <Pressable
          accessibilityLabel="Connect an agent, ChatGPT, Claude or any other agent."
          accessibilityRole="button"
          onPress={() => navigation.navigate("Agents", { deploymentId, connect: "choose" })}
          style={styles.connect}
        >
          <AppText role="bodyMedium">Connect an agent</AppText>
          <AppText role="secondary" tone="soft">
            ChatGPT, Claude or any other agent.
          </AppText>
        </Pressable>
      )}
      {drafts.readDraftUnsaved(deploymentId, userId, draftKey) ? (
        <ComposerNotice tone="failed">{unsavedDraftNotice(text)}</ComposerNotice>
      ) : null}
      {line === null ? null : <ComposerOutcome line={line} onClose={() => setLine(null)} />}
    </>
  );

  const composer = (
    <FirstMessageComposer
      endKey={
        sent === null ? starts.rows.map(({ localId, phase }) => `${localId}:${phase}`).join() : ""
      }
      autoFocus={props.autoFocus}
      avoidKeyboard={props.avoidKeyboard}
      blocker={
        written && sent === null && !sending && held === "sending"
          ? { choose: false, reason: managerWords.onItsWay }
          : blocker
      }
      invitation={{
        ...(manager
          ? {
              mark: (
                <ContactAvatar mark={taskMark({ icon: null })} name={managerWords.name} size={72} />
              ),
            }
          : {}),
        title: manager ? managerWords.name : homeQuestion,
        context: contextLine,
      }}
      draft={{ drafts, key: draftKey }}
      voice={props.voice === true}
      onVoiceLine={setLine}
      execution={
        mainComputerLine ? { ...execution, placements: placements.map(quietReturn) } : execution
      }
      folder={manager ? managerStart.folder : activeFolder}
      hostClient={hostClient}
      inputRef={input}
      onChangeText={changeText}
      onWrite={wake?.onWrite}
      onEditorFocus={props.onEditorFocus}
      onChooseAI={(pickerAttemptId, conversation) =>
        navigation.navigate("NewThread", {
          ...(conversation ? { conversation: true } : {}),
          deploymentId,
          ...(execution.environmentId === null ? {} : { environmentId: execution.environmentId }),
          ...(manager ? { manager } : {}),
          ...(pickerAttemptId === undefined ? {} : { pickerAttemptId }),
        })
      }
      onPickStarter={
        manager
          ? undefined
          : (starter) => {
              if (!starter.home) return;
              const home = computers.options.find((computer) => computer.home);
              if (home && home.environmentId !== execution.environmentId) {
                selectComputer(home.environmentId);
              }
            }
      }
      onRemoveQuote={noop}
      onSend={(selection, committedText) => void send(selection, committedText)}
      reconnecting={phase === "connecting" || phase === "recovering"}
      resourcesLoaded={snapshot.executionResourcesLoaded}
      resourcesUnreadable={snapshot.executionResourcesUnreadable}
      pinned={
        sent === null
          ? (mainComputerLine ??
            (snapshot.companyWaits ? (
              <CompanyHeldNotice deploymentId={deploymentId} hostClient={hostClient} />
            ) : null))
          : null
      }
      scrollRef={root?.scrollRef}
      tabDock={root !== null}
      places={places}
      placeholder={manager ? managerWords.placeholder : "Ask Opensteer to…"}
      usageScope={{ deploymentId, userId }}
      quote={null}
      savedAttachmentKeys={draft?.attachments?.map(attachmentKey) ?? []}
      selectionLabel={modelName ?? "Choose AI"}
      restoring={isRestoring()}
      sending={sending}
      staged={staged}
      started={sent !== null}
      text={text}
      topInset={props.topInset}
    >
      {sent !== null ? (
        <View style={styles.invitation}>
          <FirstMessages
            deploymentId={deploymentId}
            hostClient={hostClient}
            onNotice={setLine}
            onEdit={onEdit}
            rows={[sent]}
            userId={userId}
          />
        </View>
      ) : (
        notices
      )}
    </FirstMessageComposer>
  );
  return (
    <>
      {composer}
      {naming ? (
        <NewGroupSheet
          host={hostClient}
          // Each sheet answers for its own naming: one dismissed while its group was still being
          // made neither closes a later sheet nor moves the task once that group is made.
          onClose={() => {
            if (placing.current === naming) placing.current = null;
            setNaming((current) => (current === naming ? null : current));
          }}
          onCreated={(id) => {
            if (placing.current === naming) onGroup(id);
          }}
        />
      ) : null}
    </>
  );
}

/** Puts what was written to a manager being set up into the chat the person has. */
async function moveToChat(
  drafts: ThreadDraftStore,
  files: FirstMessageAttachmentDraftScope,
  draftKey: string,
  chatId: string,
): Promise<void> {
  const { deploymentId, userId } = files;
  const written = drafts.readDraft(deploymentId, userId, draftKey);
  if (written === null || !draftHasContent(written)) return;
  const { attachments = [], places = [], text } = written;
  const moved = await drafts.completeEdit(
    drafts.captureEdit(deploymentId, userId, chatId),
    (chat) => ({
      text: writtenForChat(chat?.text ?? "", text),
      // The Home has them: this phone's copies are the set-up's.
      attachments: [
        ...(chat?.attachments ?? []),
        ...attachments.map((file) => ({ ...file, localUri: null })),
      ],
      places: [...places.reduce(withPlace, chat?.places ?? [])],
    }),
  );
  if (!moved) return;
  await drafts.discardDraft(deploymentId, userId, draftKey);
  forgetDraftFiles(
    files,
    attachments.map(({ localUri }) => localUri),
  );
}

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
    accountsOnlyFrom: companyRefuses(snapshot.company, "accounts")
      ? (snapshot.company?.name ?? null)
      : null,
    /** The company may have a line to say here (`useCompanyHeld`): in force or over it has none. */
    companyWaits: snapshot.company?.joined === true && snapshot.company.status !== "active",
    canConnect: !companyRefuses(snapshot.company, "agents"),
    canCreate: snapshot.can?.createTasks === true,
    environments: snapshot.environments,
    executionPreferences: snapshot.executionPreferences,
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
  };
}

function sameNewTaskHost(
  left: ReturnType<typeof selectNewTaskHost>,
  right: ReturnType<typeof selectNewTaskHost>,
): boolean {
  return (
    left.accountsKnown === right.accountsKnown &&
    left.accountsOnlyFrom === right.accountsOnlyFrom &&
    left.companyWaits === right.companyWaits &&
    left.canConnect === right.canConnect &&
    left.canCreate === right.canCreate &&
    left.environments === right.environments &&
    left.executionPreferences === right.executionPreferences &&
    left.executionResourcesLoaded === right.executionResourcesLoaded &&
    left.executionResourcesUnreadable === right.executionResourcesUnreadable &&
    left.harnesses === right.harnesses &&
    left.machines === right.machines
  );
}

const styles = StyleSheet.create({
  connect: {
    gap: space[4],
    padding: space[12],
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.muted,
    borderRadius: space[12],
  },
  // The composer's content keeps its own gap between the invitation's parts.
  invitation: { gap: space[16] },
  manager: { alignItems: "center", gap: space[12] },
  managerWords: { textAlign: "center" },
  waiting: { alignItems: "center", flex: 1, justifyContent: "center" },
});
