import { useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { normalizeThreadFolder, type TaskGroupView } from "@opensteer/core";
import {
  accessModeConflict,
  accountGettingReady,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { useClientConnection, useHomeSuggestions, useWorkspaceWake } from "@opensteer/client/react";
import { clientScopeKey } from "@opensteer/client/connections";
import { useShell } from "../app-shell.js";
import {
  composerDraftKeyFor,
  composerDrafts,
  holdsContent,
  homeDraftId,
} from "../composer-drafts.js";
import { Composer, type ComposerSubmission } from "../composer.js";
import { personalReferenceCandidates } from "../composer-reference-picker.js";
import { ExecutionControls, useModelPickerActions } from "../execution-controls.js";
import { useNewTaskExecution } from "../use-new-task-execution.js";
import { UsageNotice } from "../usage-notice.js";
import { SignInInvite } from "../sign-in-invite.js";
import { hostMessageOutbox } from "@opensteer/client/host";
import { presentClientIssue } from "@opensteer/client/feedback";
import { act, ActionNotDone, failureWords } from "../use-action.js";
import { AreaHeader, NewTaskMark } from "../workspace/conversation-header.js";
import { homeChoice } from "../workspace/navigation.js";
import { SheetHandle } from "../workspace/sheet-handle.js";
import { useWorkspace } from "../workspace/workspace-context.js";
import { useComposerContext } from "../workspace/composer-context.js";
import { MainComputerHeldNotice } from "../devices/main-computer-card.js";
import { HomeAsks, useHomeAsks } from "./home-asks.js";
import { AddDeviceCards } from "./add-device-cards.js";
import { TaskPlace } from "./task-place.js";
import { TasksHome } from "./tasks-home.js";
import { belongsToPreviousLogin, heldTaskStart } from "./task-start.js";
import { setAsideStagedFiles } from "../attachments/use-staged-attachments.js";

type ComposerSuggestion = { readonly key: number; readonly text: string; readonly home?: boolean };

/** Home: what should your agent do, and the composer that starts it. */
export function HomeRoute() {
  const { snapshot } = useShell();
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const draftId = params.get("draft") ?? homeDraftId;
  const draftKey = composerDraftKeyFor(snapshot.deploymentId, snapshot.user?.id ?? null, {
    kind: "task",
    draftId,
  });
  const rawFolderParam = params.get("folder");
  const initialFolder = rawFolderParam ? normalizeThreadFolder(rawFolderParam) : null;
  const groupId = params.get("group");
  // A group deleted since the address was made is no group.
  const group = snapshot.taskGroups?.find(({ id }) => id === groupId) ?? null;
  const sheet = useHomeSheet();
  const setParam = (name: "folder" | "group", value: string | null) => {
    const next = new URLSearchParams(params);
    if (value === null) next.delete(name);
    else next.set(name, value);
    // The same entry, so the page beside Home keeps what it saved there.
    setParams(next, { replace: true, state });
  };
  return (
    <HomeDraft
      draftKey={draftKey}
      folder={initialFolder}
      group={group}
      key={draftKey ?? draftId}
      onClearFolder={() => setParam("folder", null)}
      onGroup={(id) => setParam("group", id)}
      sheet={sheet}
    />
  );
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
  /** Starts it in Agent home instead. */
  readonly onClearFolder: () => void;
  /** Starts it in another group of the person's, or in none. */
  readonly onGroup: (groupId: string | null) => void;
  readonly sheet: ReturnType<typeof useHomeSheet>;
}

function HomeDraft(props: HomeDraftProps) {
  const { hostClient, snapshot } = useShell();
  const navigate = useNavigate();
  const { draftKey, sheet } = props;
  const [suggestion, setSuggestion] = useState<ComposerSuggestion | null>(null);
  const hasDraftContent = useSyncExternalStore(composerDrafts.subscribeContent, () => {
    const draft = draftKey && composerDrafts.read(draftKey);
    return Boolean(draft && holdsContent(draft));
  });
  const { starters, dismiss } = useHomeSuggestions(hostClient);
  const asked = useHomeAsks(hostClient).length > 0;
  const firstRun =
    snapshot.tasks !== null &&
    snapshot.tasks.entries.length === 0 &&
    snapshot.activeTasks.length === 0;
  return (
    <TasksHome
      composer={
        <>
          <HomeAsks />
          <MainComputerHeldNotice />
          <NewTaskComposer
            {...props}
            onSuggestionApplied={(key) =>
              setSuggestion((current) => (current?.key === key ? null : current))
            }
            suggestion={suggestion}
          />
        </>
      }
      firstRun={firstRun}
      header={
        sheet ? (
          <SheetHandle
            mark={<NewTaskMark />}
            onToggle={sheet.setOpen}
            open={sheet.open}
            title="New task"
            tone={asked ? "needs-you" : null}
          />
        ) : (
          <AreaHeader hostClient={hostClient} mark={<NewTaskMark />} title="New task" />
        )
      }
      // Unknown until the first accounts read lands; none connected only after it says so.
      needsAccount={snapshot.loadedResources.includes("harness") && snapshot.harnesses.length === 0}
      onConnectAccount={() => void navigate("/settings/ai")}
      onDismiss={dismiss}
      onSuggestion={(starter) => {
        setSuggestion((current) => ({
          key: (current?.key ?? 0) + 1,
          text: starter.text,
          ...(starter.home ? { home: true } : {}),
        }));
      }}
      sheet={sheet ? (sheet.open ? "open" : "closed") : null}
      starters={starters}
      startersHidden={hasDraftContent}
    />
  );
}

function placeholderFor(
  hasSelection: boolean,
  blocked: ThreadPlacementOption | null,
  canCreate: boolean,
): string {
  if (!canCreate) return "This computer can’t start tasks right now.";
  if (blocked?.availability === "preparing")
    return `${accountGettingReady(`${blocked.accountName} on ${blocked.whereLabel}`)} — wait for it or choose another option.`;
  if (blocked)
    return `${blocked.accountName} on ${blocked.whereLabel} is unavailable — choose another option or wait for it to reconnect.`;
  if (!hasSelection) return "Choose an available model to start.";
  return "Ask Opensteer to…";
}

function NewTaskComposer({
  draftKey,
  folder,
  group,
  onClearFolder,
  onGroup,
  onSuggestionApplied,
  suggestion,
}: HomeDraftProps & {
  readonly onSuggestionApplied: (key: number) => void;
  readonly suggestion: ComposerSuggestion | null;
}) {
  const { nav } = useWorkspace();
  const shell = useShell();
  const { createThreadAndSend, hostClient, snapshot } = shell;
  const { deploymentId } = snapshot;
  const userId = snapshot.user?.id ?? null;
  const { scope } = useClientConnection(hostClient.connection);
  const scopeKey = clientScopeKey(scope);
  const generation = useSyncExternalStore(composerDrafts.subscribe, () => {
    const draft = draftKey && composerDrafts.read(draftKey);
    return draft && draft.startPending !== false ? (draft.startGeneration ?? null) : null;
  });
  const draft = draftKey ? composerDrafts.read(draftKey) : null;
  const legacyStart = draft?.start !== undefined;
  const [journal, setJournal] = useState<{
    scope: string;
    generation: string;
    previousLogin: boolean;
    resume: boolean;
  } | null>(null);
  const [discardError, setDiscardError] = useState<string | null>(null);
  const [editorVersion, setEditorVersion] = useState(0);
  const activeJournal =
    journal?.scope === scopeKey && journal.generation === generation ? journal : null;
  const previousLogin =
    Boolean(scopeKey && draft?.startScope && draft.startScope !== scopeKey) ||
    activeJournal?.previousLogin === true;
  const resume = !previousLogin && (legacyStart || activeJournal?.resume === true);
  const startOwnerBound = draft?.startScope !== undefined;
  useEffect(() => {
    if (!scopeKey || !draftKey || !generation) return;
    let active = true;
    void Promise.all([
      heldTaskStart(scopeKey, draftKey, generation),
      startOwnerBound ? false : belongsToPreviousLogin(scopeKey, draftKey, generation),
    ]).then(
      ([resume, previousLogin]) => {
        if (active) setJournal({ scope: scopeKey, generation, resume, previousLogin });
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [scopeKey, draftKey, generation, startOwnerBound]);
  const context = useComposerContext({ auto: true, draftKey, hostClient });
  const placeContext = useMemo(() => ({ context, hostClient }), [context, hostClient]);
  const canCreate = snapshot.can?.createTasks === true;
  const agentHome = snapshot.personalSettings?.agentHome ?? null;
  const {
    accessMode,
    // Named in the line under the composer, not among its settings.
    controls: { computer, ...settings },
    execution,
    selectComputer,
    chosenEnvironmentId,
    target,
    releaseWorkspace,
  } = useNewTaskExecution(shell, folder ? null : agentHome, {
    scope: scopeKey,
    target: draft?.workspaceTarget,
  });
  const pickerActions = useModelPickerActions(hostClient, shell.reportActionError);
  const {
    blockedPlacement,
    environmentId: activeEnvironmentId,
    placements: environmentPlacements,
    selectedPlacement,
    selection,
  } = execution;
  const activeComputer = execution.computers.selected;
  const wake = useWorkspaceWake(
    hostClient,
    resume ? null : activeComputer,
    chosenEnvironmentId,
    scopeKey,
    !resume
      ? {
          target,
          home: execution.computers.options.find((item) => item.home),
          select: selectComputer,
          task:
            draftKey && canCreate && !previousLogin
              ? {
                  // Sent to another group meanwhile, it is another start: the wake sends nothing.
                  key: JSON.stringify([draftKey, group?.id ?? null]),
                  folder,
                  mode: accessMode,
                  execution,
                }
              : undefined,
        }
      : undefined,
  );
  const startingSelection = wake ? (wake.send?.selection ?? null) : selection;
  const canCreateThread = resume || (canCreate && startingSelection !== null);
  const inputRef = useRef<HTMLElement | null>(null);
  const accessConflict = selectedPlacement
    ? accessModeConflict(accessMode, selectedPlacement)
    : null;
  const sendBlocked = hostMessageOutbox(hostClient)
    ? resume
      ? null
      : accessConflict
    : presentClientIssue({ code: "storage-unavailable" }).title;
  const attachmentTarget =
    draftKey && deploymentId ? { client: hostClient, scope: draftKey, deploymentId } : null;
  const finishSuggestion = useEffectEvent((suggestion: ComposerSuggestion, applied: boolean) => {
    onSuggestionApplied(suggestion.key);
    if (!applied) return;
    if (suggestion.home) {
      const homeComputer = execution.computers.options.find((computer) => computer.home);
      if (homeComputer && activeEnvironmentId !== homeComputer.environmentId)
        selectComputer(homeComputer.environmentId);
    }
    // The editor reads its initial text on mount. Reload it after saving the suggestion.
    setEditorVersion((version) => version + 1);
    inputRef.current?.focus();
  });
  // A suggestion fills the draft; the person sends it.
  useEffect(() => {
    if (!suggestion || !draftKey) return;
    let active = true;
    const finish = (applied: boolean) => {
      if (active) finishSuggestion(suggestion, applied);
    };
    void composerDrafts
      .transaction((store) => {
        if (!active) return false;
        const draft = store.read(draftKey);
        if (draft && holdsContent(draft)) return false;
        store.update(draftKey, { text: suggestion.text });
        return true;
      })
      .then(finish, () => finish(false));
    return () => {
      active = false;
    };
  }, [draftKey, suggestion]);

  // Not started offline or refused: the composer keeps the draft and says why.
  const startThread = async (
    body: string,
    {
      attachments,
      places,
      idempotencyKey,
      draftRevision,
      quotedMessageId,
      scope: submittingScope,
    }: Pick<
      ComposerSubmission,
      "attachments" | "places" | "idempotencyKey" | "quotedMessageId" | "draftRevision" | "scope"
    >,
  ) => {
    if (
      !canCreateThread ||
      previousLogin ||
      (!resume &&
        target &&
        (target.scope !== clientScopeKey(submittingScope) ||
          target.environmentId !== startingSelection?.environmentId))
    )
      throw new ActionNotDone({ kind: "not-sent", issue: null });
    // Keep the submission and its original edit revision in this call. The
    // same outbox claim below rejects edits made during wake.
    if (!resume && wake?.send && !(await wake.send.beforeSend()))
      throw new ActionNotDone({ kind: "not-sent", issue: null });
    const message = {
      attachments,
      body,
      ...(places.length > 0 ? { places } : {}),
      idempotencyKey,
      ...(quotedMessageId ? { quotedMessageId } : {}),
    };
    const expected = draftKey && composerDrafts.read(draftKey)?.startGeneration;
    const login = clientScopeKey(submittingScope);
    try {
      const thread = await act(
        hostClient,
        { label: "start this task", done: "started", happened: "this task started" },
        () =>
          createThreadAndSend(message, canCreate ? startingSelection : null, accessMode, {
            draftKey,
            confirmLegacy: legacyStart,
            draftRevision,
            ...(folder ? { folder } : {}),
            ...(group ? { groupId: group.id } : {}),
            scope: submittingScope,
          }),
      );
      if (!thread.preserveDraft) nav.openConversation(nav.threadPath(thread.id));
      return thread;
    } catch (error) {
      const reason = failureWords(error);
      if (
        reason &&
        draftKey &&
        expected &&
        login === clientScopeKey(hostClient.connection.getSnapshot().scope)
      ) {
        const held = composerDrafts.read(draftKey);
        if (held?.startGeneration === expected && held.startScope === login && held.editId)
          void composerDrafts
            .handBack(draftKey, { edit: (text) => text, reason }, held.editId)
            .catch(() => {});
      }
      throw error;
    }
  };
  return (
    <>
      {previousLogin ? (
        <p role="status">This draft belongs to your previous sign-in.</p>
      ) : (
        <>
          {!resume && wake ? (
            <div className="task-wake" role="status">
              <span>{wake.message}</span>
              {wake.action ? (
                <button type="button" className="btn btn--small" onClick={wake.action.run}>
                  {wake.action.label}
                </button>
              ) : null}
            </div>
          ) : null}
          <TaskPlace
            computer={computer}
            // A start being finished already has its place.
            fixed={resume}
            folder={folder}
            group={group}
            groups={snapshot.taskGroups}
            hostClient={hostClient}
            onClearFolder={() => {
              onClearFolder();
              // Its name and its menu go with the folder: the person goes back to the words.
              inputRef.current?.focus();
            }}
            onGroup={onGroup}
            startingEnvironmentIds={settings.startingEnvironmentIds}
          >
            <Composer
              attachments={attachmentTarget}
              autoFocus
              dictationScope={`${deploymentId}/${userId}/new-task`}
              disabled={!canCreateThread}
              draftKey={draftKey}
              workspaceTarget={target}
              footerExtras={<ExecutionControls {...settings} {...pickerActions} />}
              inputRef={inputRef}
              key={editorVersion}
              onReloadDraft={() => {
                releaseWorkspace();
                if (draftKey) setAsideStagedFiles(draftKey).forget();
                context.reset();
                const saved = draftKey ? composerDrafts.read(draftKey)?.places : undefined;
                if (saved) context.restore(saved);
                setEditorVersion((version) => version + 1);
              }}
              connection={hostClient.connection}
              onSend={startThread}
              placeContext={placeContext}
              placeholder={
                resume
                  ? "Finish starting this task…"
                  : wake
                    ? "Write a task…"
                    : placeholderFor(selection !== null, blockedPlacement, canCreate)
              }
              references={(query) => personalReferenceCandidates(hostClient, query)}
              sendBlocked={sendBlocked}
              sendLabel={resume ? "Resume task" : wake?.send ? "Wake and send" : "Start task"}
            />
          </TaskPlace>
        </>
      )}
      {draftKey && (generation || legacyStart) ? (
        <button
          className="btn btn--ghost btn--small"
          onClick={() => {
            void composerDrafts.discard(draftKey, draft?.revision).then((outcome) => {
              if (outcome !== "discarded") {
                setDiscardError(
                  outcome === "queued"
                    ? "This draft has already entered the send queue."
                    : "Couldn't discard this draft. Try again.",
                );
                return;
              }
              setDiscardError(null);
              releaseWorkspace();
              setAsideStagedFiles(draftKey).forget();
              context.reset();
              setEditorVersion((version) => version + 1);
            });
          }}
          type="button"
        >
          Discard draft
        </button>
      ) : null}
      {discardError ? <p role="status">{discardError}</p> : null}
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
