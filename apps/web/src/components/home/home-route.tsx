import { useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { isAbsoluteThreadFolder, newThreadFolder, type TaskGroupView } from "@opensteer/core";
import {
  assertMessageLogin,
  blockedChoiceReason,
  companyRefuses,
  enqueueDraft,
  isPlacementPending,
  localRow,
  managerStart,
  managerWords,
  noPlanSignsIn,
  placementForSelection,
  quietReturn,
  startHeldBack,
  startUnderWay,
  writtenForChat,
  type NewTaskExecution,
} from "@opensteer/client/host";
import {
  useClientConnection,
  useHomeSuggestions,
  useHostSelector,
  useManagerSetUp,
  useTaskStarts,
  useWorkspaceWake,
} from "@opensteer/client/react";
import { clientScopeKey } from "@opensteer/client/connections";
import { firstTaskBelongsHere } from "../../account/sign-in-stands.js";
import { desktopBridge } from "../../desktop/desktop-bridge.js";
import { useShell } from "../app-shell.js";
import {
  composerDraftKeyFor,
  composerDrafts,
  holdsContent,
  homeDraftId,
  managerDraftId,
  useDraftPick,
} from "../composer-drafts.js";
import { later } from "../later.js";
import { startTaskCommand, storageUnavailable } from "../../host/message-outbox.js";
import { Composer, type ComposerSubmission } from "../composer.js";
import { personalReferenceCandidates } from "../composer-reference-picker.js";
import { ExecutionControls, useModelPickerActions } from "../execution-controls.js";
import { useNewTaskExecution } from "../use-new-task-execution.js";
import { UsageNotice } from "../usage-notice.js";
import { SignInInvite } from "../sign-in-invite.js";
import {
  cloudComputerStarting,
  cloudFirstMinutes,
  cloudFirstStarters,
  firstTaskIn,
  mainComputerNotice,
  runsOnCloudComputer,
} from "@opensteer/client/computers";
import { hostMessageOutbox, rememberFreePick } from "@opensteer/client/host";
import { presentClientIssue } from "@opensteer/client/feedback";
import { ActionNotDone } from "../use-action.js";
import { AreaHeader, NewContactMark, NewTaskMark } from "../workspace/conversation-header.js";
import { homeChoice } from "../workspace/navigation.js";
import { SheetHandle } from "../workspace/sheet-handle.js";
import { useWorkspace } from "../workspace/workspace-context.js";
import { useComposerContext } from "../workspace/composer-context.js";
import { CompanyHeldNotice } from "../company/company-lazy.js";
import { MainComputerHeldNotice } from "../devices/main-computer-card.js";
import { HomeAsks, useHomeAsks } from "../asks-in-place.js";
import { AddDeviceCards } from "./add-device-cards.js";
import { TaskPlace } from "./task-place.js";
import { TasksHome } from "./tasks-home.js";
import { setAsideStagedFiles } from "../attachments/use-staged-attachments.js";
import { ComposerNoticeArea, ComposerNotice } from "../composer-notices.js";

const HeldStarts = later(async () => (await import("../agent-activity.js")).HeldStarts);

type ComposerSuggestion = {
  readonly key: number;
  readonly text: string;
  readonly home?: boolean;
  /** Written on the website: the address holds it until the draft does. */
  readonly website?: boolean;
};

/**
 * What came of putting a suggestion into the draft. `own-words`: something is written there, or
 * these words are already. `added`: it stands below what is written.
 */
type Applied = "filled" | "added" | "own-words" | "failed";

/** What the website's words are put below, once. */
const endsWithWords = (draft: string, words: string) =>
  `\n\n${draft.trimEnd()}`.endsWith(`\n\n${words.trimEnd()}`);
const below = (draft: string, words: string) =>
  draft.trim() ? `${draft.trimEnd()}\n\n${words}` : words;

/** Home: what should your agent do, and the composer that starts it. */
export function HomeRoute() {
  const { hostClient, snapshot } = useShell();
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const draftId = params.get("draft") ?? homeDraftId;
  const draftKey = composerDraftKeyFor(snapshot.deploymentId, snapshot.user?.id ?? null, {
    kind: "task",
    draftId,
  });
  const manager = draftId === managerDraftId;
  const { chatId, held } = useManagerSetUp(hostClient, manager);
  const rawFolderParam = params.get("folder");
  const initialFolder = rawFolderParam ? newThreadFolder(rawFolderParam) : null;
  const groupId = params.get("group");
  // A group deleted since the address was made is no group.
  const group = useHostSelector(
    hostClient,
    (state) => state.taskGroups?.find(({ id }) => id === groupId) ?? null,
  );
  const sheet = useHomeSheet();
  const place: HomeDraftProps["onPlace"] = (change) => {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries(change))
      if (value === null) next.delete(name);
      else next.set(name, value);
    // The same entry, so the page beside Home keeps what it saved there.
    setParams(next, { replace: true, state });
  };
  if (chatId !== null) return <ToChat from={draftKey} threadId={chatId} />;
  return (
    <HomeDraft
      draftKey={draftKey}
      folder={initialFolder}
      group={group}
      held={held}
      key={draftKey ?? draftId}
      manager={manager}
      onPlace={place}
      sheet={sheet}
    />
  );
}

/** Whoever has a chat goes on in it, with what they wrote here. */
function ToChat({ from, threadId }: { readonly from: string | null; readonly threadId: string }) {
  const { snapshot } = useShell();
  const { nav } = useWorkspace();
  const go = useEffectEvent(() => {
    const to = composerDraftKeyFor(snapshot.deploymentId, snapshot.user?.id ?? null, {
      kind: "thread",
      threadId,
    });
    if (from && to) void composerDrafts.move(from, to, writtenForChat).catch(() => undefined);
    nav.openConversation(nav.threadPath(threadId), { replace: true });
  });
  useEffect(() => go(), [threadId]);
  return null;
}

/**
 * On a phone with a page open, Home is a sheet under it, as a task's conversation is: choosing a
 * place is choosing to look at it, choosing New task is choosing to write. Null everywhere else.
 */
function useHomeSheet() {
  const { phone, selection, work } = useWorkspace();
  const chosen = homeChoice(useLocation().state);
  const stage = phone && work;
  const [open, setOpen] = useState(chosen !== null);
  useEffect(() => setOpen(chosen !== null), [chosen, selection, stage]);
  return stage ? { open, setOpen } : null;
}

interface HomeDraftProps {
  readonly draftKey: string | null;
  readonly folder: string | null;
  /** The group of the person's the task starts in. */
  readonly group: TaskGroupView | null;
  /** The task is a personal manager, being set up: a chat on the main computer. */
  readonly manager: boolean;
  /** What this device holds of the manager's first message. */
  readonly held: ReturnType<typeof useManagerSetUp>["held"];
  /** Starts it in another folder (null: Agent home) or another group of the person's (null: none). */
  readonly onPlace: (place: {
    /** Null: the new task itself, not a draft kept apart from it. */
    readonly draft?: string | null;
    readonly folder?: string | null;
    readonly group?: string | null;
  }) => void;
  readonly sheet: ReturnType<typeof useHomeSheet>;
}

/** The prompt and the composer follow the same computer, including a pick made before sign-in. */
function useHomeExecution({ draftKey, folder, manager }: HomeDraftProps) {
  const shell = useShell();
  const { phase, scope } = useClientConnection(shell.hostClient.connection);
  const scopeKey = clientScopeKey(scope);
  const draft = draftKey ? composerDrafts.read(draftKey) : null;
  const pick = useDraftPick(draftKey);
  const agentHome = shell.snapshot.personalSettings?.agentHome ?? null;
  const choice = useNewTaskExecution(shell, pick, folder ? null : agentHome, {
    scope: scopeKey,
    target: draft?.workspaceTarget,
    // A manager works in Agent home.
    main: manager || (folder !== null && !isAbsoluteThreadFolder(folder)),
  });
  const ownKeyOnly = shell.snapshot.environments.find(
    (env) => env.id === choice.execution.environmentId && env.ownKeyOnly,
  );
  return { choice, ownKeyOnly, phase, pick, scopeKey };
}

function HomeDraft(props: HomeDraftProps) {
  const { hostClient, snapshot } = useShell();
  const navigate = useNavigate();
  const { draftKey, held, manager, sheet } = props;
  const homeExecution = useHomeExecution(props);
  const title = manager ? managerWords.name : "New task";
  const mark = manager ? <NewContactMark name={title} /> : <NewTaskMark />;
  const { state } = useLocation();
  const [suggestion, setSuggestion] = useState<ComposerSuggestion | null>(() =>
    manager
      ? // Its first words are there to send as they are, or to change, till they are sent.
        held !== null
        ? null
        : { key: 0, text: managerWords.hello, home: true }
      : typeof state?.interfaceTask === "string"
        ? { key: 0, text: state.interfaceTask, home: true }
        : null,
  );
  const hasDraftContent = useSyncExternalStore(composerDrafts.subscribeContent, () => {
    const draft = draftKey && composerDrafts.read(draftKey);
    return Boolean(draft && holdsContent(draft));
  });
  const asked = useHomeAsks(hostClient).length > 0;
  const firstRun = useHostSelector(hostClient, ({ tasks, activeTasks }) => {
    if (activeTasks.length > 0) return false;
    return tasks === null ? null : tasks.entries.length === 0;
  });
  // A new Cloud Computer's first screen: one question and something to start with. What the plugin
  // suggests, setting Opensteer up first of all, waits until the first task is there.
  const onCloud = useHostSelector(hostClient, (state) => {
    // Read first: what nobody reads is never fetched.
    const cloud = runsOnCloudComputer(state);
    return state.loadedResources.includes("identity") ? cloud : null;
  });
  // Either read can rule out a first Cloud Computer task before the other arrives.
  const firstHere = manager || firstRun === false ? false : onCloud && firstRun;
  const firstOnCloud = firstHere === true;
  // Home holds the first cards it shows while the composer has focus, even as more arrive.
  const { starters, dismiss } = useHomeSuggestions(firstHere === false ? hostClient : null);
  // What they wrote on the website meanwhile goes into the first task's draft, below what is
  // there, for them to send. The address keeps it until the draft is saved, so a reload loses
  // nothing. Anywhere else a link must not write here by itself: it is shown, and they add it or
  // close it.
  const { hash, pathname, search } = useLocation();
  const written = firstTaskIn(hash);
  const [offered, setOffered] = useState<{ text: string; failed: boolean } | null>(null);
  // Once added, the link is only a fallback for a reload. A later edit may save it.
  const [inDraft, setInDraft] = useState<string | null>(null);
  const waitingForSave = useSyncExternalStore(
    composerDrafts.subscribeContent,
    () => inDraft !== null && draftKey !== null && composerDrafts.isUnsaved(draftKey),
  );
  const dropWritten = () => void navigate({ pathname, search }, { replace: true, state });
  const addWritten = (text: string) =>
    setSuggestion((current) => ({ key: (current?.key ?? 0) + 1, text, website: true }));
  const takeWritten = useEffectEvent(() => {
    if (written === null) setInDraft(null);
    else if (!draftKey) return;
    else if (!written || !firstTaskBelongsHere(draftKey)) dropWritten();
    else if (written === inDraft) {
      if (!waitingForSave) dropWritten();
    } else if (firstHere === null) return;
    else if (firstOnCloud) addWritten(written);
    else setOffered({ text: written, failed: false });
  });
  useEffect(() => {
    takeWritten();
  }, [written, firstHere, inDraft, waitingForSave, draftKey]);
  return (
    <TasksHome
      composer={
        <ComposerNoticeArea>
          <HomeAsks />
          <MainComputerHeldNotice />
          <CompanyHeldNotice />
          {written && offered?.text === written ? (
            <ComposerNotice
              about="unsaved"
              action={{ label: "Add to message", run: () => addWritten(written) }}
              detail={
                offered.failed
                  ? "It couldn’t be added. It stays in this page’s address: load the page again to retry."
                  : `“${written.length > 140 ? `${written.slice(0, 140).trimEnd()}…` : written}” Add it only if you wrote it.`
              }
              onClose={dropWritten}
              title="This link brought a draft."
            />
          ) : null}
          <NewTaskComposer
            {...props}
            homeExecution={homeExecution}
            onSuggestionApplied={(key, applied) => {
              if (suggestion?.key === key && suggestion.website) {
                if (applied === "failed") setOffered({ text: suggestion.text, failed: true });
                else {
                  setOffered(null);
                  if (draftKey && composerDrafts.isUnsaved(draftKey)) setInDraft(suggestion.text);
                  else dropWritten();
                }
              }
              setSuggestion((current) => (current?.key === key ? null : current));
            }}
            suggestion={suggestion}
            waits={held === "sending" && hasDraftContent}
          />
        </ComposerNoticeArea>
      }
      firstRun={firstRun === true}
      contact={
        manager ? { name: title, intro: managerWords.intro, note: managerWords.model } : null
      }
      header={
        sheet ? (
          <SheetHandle
            mark={mark}
            onToggle={sheet.setOpen}
            open={sheet.open}
            title={title}
            tone={asked ? "asking" : null}
          />
        ) : (
          <AreaHeader hostClient={hostClient} mark={mark} title={title} />
        )
      }
      // Unknown until the first accounts read lands; none connected only after it says so. A Cloud
      // Computer that is still starting brings its own.
      needsAccount={
        snapshot.loadedResources.includes("harness") &&
        snapshot.harnesses.length === 0 &&
        !homeExecution.ownKeyOnly &&
        companyRefuses(snapshot.company, "accounts") === null &&
        !cloudComputerStarting(snapshot)
      }
      onConnectAccount={() => void navigate("/settings/ai")}
      onDismiss={firstOnCloud ? undefined : dismiss}
      onSuggestion={(starter) => {
        setSuggestion((current) => ({
          key: (current?.key ?? 0) + 1,
          text: starter.text,
          ...(starter.home ? { home: true } : {}),
        }));
      }}
      sheet={sheet ? (sheet.open ? "open" : "closed") : null}
      starters={firstOnCloud ? cloudFirstStarters : starters}
      startersHidden={hasDraftContent || manager}
      {...(firstOnCloud ? { title: cloudFirstMinutes.title } : {})}
    />
  );
}

/** `ready` once it can be sent, or why it can't. */
function placeholderFor(
  execution: NewTaskExecution,
  canCreate: boolean,
  ready: string,
  /** The models here were read; until then, none being chosen says nothing about them. */
  modelsRead: boolean,
): string {
  if (!canCreate) return "This computer can’t start tasks right now.";
  return (
    (modelsRead ? blockedChoiceReason(execution) : null) ??
    (execution.selection || !modelsRead ? ready : "Choose an available model to start.")
  );
}

function NewTaskComposer({
  homeExecution,
  draftKey,
  folder,
  group,
  manager,
  onPlace,
  onSuggestionApplied,
  suggestion,
  waits,
}: HomeDraftProps & {
  readonly homeExecution: ReturnType<typeof useHomeExecution>;
  readonly onSuggestionApplied: (key: number, applied: Applied) => void;
  readonly suggestion: ComposerSuggestion | null;
  /** The first message is on its way, and this one goes to the chat it makes. */
  readonly waits: boolean;
}) {
  const { nav } = useWorkspace();
  const shell = useShell();
  const { hostClient, snapshot } = shell;
  const groups = useHostSelector(hostClient, (state) => state.taskGroups);
  const { deploymentId } = snapshot;
  const userId = snapshot.user?.id ?? null;
  const { phase, scopeKey, pick, choice, ownKeyOnly } = homeExecution;
  const outbox = hostMessageOutbox(hostClient);
  const starts = useTaskStarts(outbox);
  const [editorVersion, setEditorVersion] = useState(0);
  const context = useComposerContext({ auto: true, draftKey, hostClient });
  const placeContext = useMemo(() => ({ context, hostClient }), [context, hostClient]);
  const canCreate = snapshot.can?.createTasks === true;
  const {
    // Named in the line under the composer, not among its settings.
    controls: { computer, ...settings },
    execution,
    pickComputer,
    chosenEnvironmentId,
    target,
    releaseWorkspace,
  } = choice;
  const pickerActions = useModelPickerActions(hostClient, shell.reportFailure);
  const {
    environmentId: activeEnvironmentId,
    placements: environmentPlacements,
    selection,
  } = execution;
  // A stopped computer makes even a connected AI unavailable. A sleeping one can take tasks.
  const needsOwnAi =
    ownKeyOnly?.can.executeTasks &&
    !selection &&
    !environmentPlacements.some((placement) => placement.available)
      ? ownKeyOnly
      : undefined;
  const activeComputer = execution.computers.selected;
  const wake = useWorkspaceWake(
    hostClient,
    activeComputer,
    chosenEnvironmentId,
    scopeKey,
    {
      opens: "new",
      target,
      home: execution.computers.options.find((item) => item.home),
      select: pickComputer,
    },
    desktopBridge() === null,
  );
  const startingSelection = wake && !wake.sends ? null : selection;
  const canCreateThread = canCreate && startingSelection !== null;
  // The AI is named before it is known whether it can run: a message sent meanwhile waits for that.
  const { reconnecting, resourcesLoaded, resourcesUnreadable, startingEnvironmentIds } = settings;
  const gettingReady =
    startingSelection === null &&
    !wake &&
    (canCreate || snapshot.can === null) &&
    isPlacementPending({
      placement: execution.blockedPlacement,
      reconnecting,
      resourcesLoaded,
      resourcesUnreadable,
      selectionEnvironmentId: execution.blocked?.environmentId,
      startingEnvironmentIds,
    });
  const inputRef = useRef<HTMLElement | null>(null);
  const [leaving, setLeaving] = useState(false);
  // While these words are the ones leaving, they are not what waits.
  const sendBlocked =
    waits && !leaving
      ? managerWords.onItsWay
      : outbox
        ? execution.accessReason
        : presentClientIssue({ code: "storage-unavailable" }).title;
  /** Where the task would work, once it is started. */
  const workFolder = manager ? managerStart.folder : folder;
  const workPlace = activeEnvironmentId
    ? { environmentId: activeEnvironmentId, ...(workFolder ? { folder: workFolder } : {}) }
    : null;
  const attachmentTarget =
    draftKey && deploymentId
      ? {
          client: hostClient,
          scope: draftKey,
          deploymentId,
          ...(workPlace ? { place: workPlace } : {}),
        }
      : null;
  const finishSuggestion = useEffectEvent((suggestion: ComposerSuggestion, applied: Applied) => {
    onSuggestionApplied(suggestion.key, applied);
    if (applied === "own-words" || applied === "failed") return;
    // The open editor took it in below what it holds.
    if (applied === "added") {
      inputRef.current?.focus();
      return;
    }
    if (suggestion.home) {
      const homeComputer = execution.computers.options.find((computer) => computer.home);
      if (homeComputer && activeEnvironmentId !== homeComputer.environmentId)
        pickComputer(homeComputer.environmentId);
    }
    // The editor reads its initial text on mount, including a draft held in memory.
    setEditorVersion((version) => version + 1);
    inputRef.current?.focus();
  });
  // A suggestion fills the draft; the person sends it.
  useEffect(() => {
    if (!suggestion || !draftKey) return;
    let active = true;
    const finish = (applied: Applied) => {
      if (active) finishSuggestion(suggestion, applied);
    };
    void composerDrafts
      .transaction((store): Applied => {
        if (!active) return "failed";
        const draft = store.read(draftKey);
        const { text } = suggestion;
        // Another window may have sent the draft or saved these words since this editor opened.
        if (store.changed(draftKey, draft)) return "failed";
        if (draft && holdsContent(draft)) {
          if (!suggestion.website || endsWithWords(draft.text, text)) return "own-words";
          store.handBack(draftKey, { edit: (held) => below(held, text), showUnsaved: true });
          return "added";
        }
        store.update(draftKey, { text });
        return "filled";
      })
      .then(finish, () => finish("failed"));
    return () => {
      active = false;
    };
  }, [draftKey, suggestion]);

  // A manager is set up once: Back goes past where it was, not to another.
  const openTask = (threadId: string) =>
    nav.openConversation(nav.threadPath(threadId), {
      replace: manager,
      focusReply: document.activeElement === inputRef.current,
    });
  // A task that had to wait, or whose id its Home picks (one without `task-id-v1`), opens once the
  // Home has made it, unless the person is writing another.
  const [sentKey, setSentKey] = useState<string | null>(null);
  const startedId = sentKey === null ? undefined : starts.started.get(sentKey)?.threadId;
  const openStarted = useEffectEvent((threadId: string) => {
    setSentKey(null);
    const written = draftKey ? composerDrafts.read(draftKey) : null;
    if (!written || !holdsContent(written)) openTask(threadId);
  });
  useEffect(() => {
    if (startedId !== undefined) openStarted(startedId);
  }, [startedId]);

  // Someone who went elsewhere while it was being saved stays there.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  // The whole new task goes to this device's outbox, its AI included, and leaves the draft there.
  const startThread = async (
    body: string,
    { draftRevision, pick: sentPick, scope: submittingScope, ...submission }: ComposerSubmission,
  ) => {
    if (
      !canCreate ||
      startingSelection === null ||
      (target &&
        (target.scope !== clientScopeKey(submittingScope) ||
          target.environmentId !== startingSelection.environmentId))
    )
      throw new ActionNotDone({ kind: "not-sent", issue: null });
    if (!outbox || !draftKey || !draftRevision || !submittingScope) throw storageUnavailable();
    const assertLogin = () =>
      assertMessageLogin(submittingScope, hostClient.connection.getSnapshot().scope);
    const key = await enqueueDraft(
      outbox,
      submittingScope,
      startTaskCommand(
        { ...submission, body },
        {
          accessMode: execution.accessMode,
          folder,
          groupId: group?.id,
          manager,
          picked: execution.picked,
          selection: startingSelection,
        },
      ),
      {
        target: draftKey,
        revision: draftRevision,
        draftKey,
        assertCurrent: () => {
          assertLogin();
          composerDrafts.bindSend(draftKey, clientScopeKey(submittingScope)!, draftRevision);
        },
      },
    );
    // On its way, its task opens at once: the view draws it until the Home has made it.
    const start = outbox.getSnapshot().messages.find(({ localId }) => localId === key);
    const threadId =
      start && startUnderWay(start, hostClient.connection.getSnapshot().phase)
        ? start.command.threadId
        : undefined;
    if (threadId && here.current) openTask(threadId);
    rememberFreePick(hostClient, startingSelection);
    const cleared = await composerDrafts.consume(draftKey, draftRevision, assertLogin, sentPick);
    if (cleared) {
      if (!threadId) setSentKey(key);
      releaseWorkspace();
      void outbox.forgetHandoff(submittingScope, key).catch(() => {});
    }
    return cleared;
  };
  // One that stands here again brings what was written in its task meanwhile, as a draft of its own
  // where something else is being written.
  const heldBack = starts.rows.filter((row) => row.command.threadId && startHeldBack(row, phase));
  const bringWritten = useEffectEvent(() => {
    const draft = (target: Parameters<typeof composerDraftKeyFor>[2]) =>
      composerDraftKeyFor(deploymentId, userId, target);
    for (const { command } of heldBack) {
      const threadId = command.threadId!;
      const chat = command.type === "thread.start" && command.chat;
      const from = draft({ kind: "thread", threadId });
      const to = draft({ kind: "task", draftId: chat ? managerDraftId : homeDraftId });
      const own = draft({ kind: "task", draftId: threadId });
      if (from && to && own) void composerDrafts.moveApart(from, to, own).catch(() => undefined);
    }
  });
  useEffect(() => bringWritten(), [heldBack.map(({ localId }) => localId).join()]);

  // One on its way is drawn in the task it opened. The page that sets a manager up shows its own.
  const elsewhere = !manager || leaving;
  const startEntries = useMemo(
    () =>
      userId
        ? starts.rows
            .filter((row) => !(elsewhere && row.command.threadId && startUnderWay(row, phase)))
            .map((row) => localRow(row, userId))
        : [],
    [elsewhere, phase, starts.rows, userId],
  );
  return (
    <>
      {userId && startEntries.length > 0 ? (
        <HeldStarts
          client={hostClient}
          entries={startEntries}
          onRestored={(key) => {
            const command = starts.rows.find(({ localId }) => localId === key)?.command;
            if (command?.type !== "thread.start") return;
            if (command.chat) nav.openConversation("/", { draftId: managerDraftId });
            else
              onPlace({
                draft: null,
                folder: command.folder ?? null,
                group: command.groupId ?? null,
              });
          }}
          viewerUserId={userId}
        />
      ) : null}
      {wake?.message ? (
        <ComposerNotice about="computer" action={wake.action} title={wake.message} tone="waiting" />
      ) : null}
      <TaskPlace
        computer={computer}
        folder={folder}
        group={group}
        groups={groups}
        hidden={manager}
        hostClient={hostClient}
        onClearFolder={() => {
          onPlace({ folder: null });
          // Its name and its menu go with the folder: the person goes back to the words.
          inputRef.current?.focus();
        }}
        onGroup={(id) => onPlace({ group: id })}
        startingEnvironmentIds={settings.startingEnvironmentIds}
      >
        <Composer
          attachments={attachmentTarget}
          autoFocus
          dictationScope={`${deploymentId}/${userId}/new-task`}
          disabled={!canCreateThread}
          draftKey={draftKey}
          workspaceTarget={target}
          footerExtras={
            needsOwnAi ? (
              <Link className="tasks-home__link" to="/settings/ai">
                {noPlanSignsIn(needsOwnAi)
                  ? "Add an API key"
                  : "Sign in with your plan or add an API key"}
              </Link>
            ) : (
              <ExecutionControls
                {...settings}
                {...pickerActions}
                placements={
                  mainComputerNotice(snapshot)
                    ? settings.placements.map(quietReturn)
                    : settings.placements
                }
              />
            )
          }
          inputRef={inputRef}
          key={editorVersion}
          onSaveApart={
            manager || !draftKey
              ? undefined
              : (contents, current) => {
                  const draftId = globalThis.crypto.randomUUID();
                  const to = composerDraftKeyFor(deploymentId, userId, { kind: "task", draftId });
                  return composerDrafts.transaction((store) => {
                    if (!to || !here.current || !current()) return false;
                    if (!store.update(to, { ...contents, pick: pick.pick })) return false;
                    setAsideStagedFiles(draftKey).forget();
                    onPlace({ draft: draftId });
                    return true;
                  });
                }
          }
          onReloadDraft={() => {
            releaseWorkspace();
            if (draftKey) setAsideStagedFiles(draftKey).forget();
            context.reset();
            const saved = draftKey ? composerDrafts.read(draftKey)?.places : undefined;
            if (saved) context.restore(saved);
            setEditorVersion((version) => version + 1);
          }}
          connection={hostClient.connection}
          onSend={(...sent) => {
            setLeaving(true);
            return startThread(...sent).finally(() => setLeaving(false));
          }}
          onWrite={wake?.onWrite}
          placeContext={placeContext}
          placeholder={
            needsOwnAi
              ? "Write a task. It stays here as a draft until you send it."
              : wake
                ? manager
                  ? managerWords.placeholder
                  : "Write a task…"
                : placeholderFor(
                    execution,
                    canCreate,
                    manager ? managerWords.placeholder : "Ask Opensteer to…",
                    shell.executionResourcesLoaded !== false,
                  )
          }
          references={(query) => personalReferenceCandidates(hostClient, query)}
          commands={
            startingSelection
              ? placementForSelection(environmentPlacements, startingSelection)?.commands
              : undefined
          }
          files={
            workPlace
              ? {
                  client: hostClient,
                  computer: activeComputer?.name ?? null,
                  place: workPlace,
                }
              : null
          }
          gettingReady={gettingReady}
          sendBlocked={sendBlocked}
          sendLabel={manager ? managerWords.start : "Start task"}
          variant={manager ? "conversation" : "work"}
        />
      </TaskPlace>
      <UsageNotice
        placements={environmentPlacements}
        returnFocusTo={inputRef}
        selection={selection}
      />
      <SignInInvite />
      <AddDeviceCards />
    </>
  );
}
