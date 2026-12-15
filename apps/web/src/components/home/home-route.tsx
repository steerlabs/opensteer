import { useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate, useSearchParams } from "react-router";
import {
  isAbsoluteThreadFolder,
  normalizeThreadFolder,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  accessModeConflict,
  accountGettingReady,
  executionComputers,
  resolveComposerExecution,
  selectionForExecutionComputer,
  type ExecutionComputer,
  type ExecutionSelection,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import {
  useClientConnection,
  useDraftComputer,
  useHomeSuggestions,
  useWorkspaceWake,
} from "@opensteer/client/react";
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
import { ExecutionControls } from "../execution-controls.js";
import { UsageNotice } from "../usage-notice.js";
import { SignInInvite } from "../sign-in-invite.js";
import { hostMessageOutbox } from "@opensteer/client/host";
import { presentClientIssue } from "@opensteer/client/feedback";
import { act, ActionNotDone, failureWords } from "../use-action.js";
import { AreaHeader, NewTaskMark } from "../workspace/conversation-header.js";
import { useWorkspace } from "../workspace/workspace-context.js";
import { useComposerContext } from "../workspace/composer-context.js";
import { MainComputerHeldNotice } from "../devices/main-computer-card.js";
import { HomeAsks } from "./home-asks.js";
import { PhoneCard } from "./phone-card.js";
import { TasksHome } from "./tasks-home.js";
import { belongsToPreviousLogin, heldTaskStart } from "./task-start.js";
import { setAsideStagedFiles } from "../attachments/use-staged-attachments.js";

type ComposerSuggestion = { readonly key: number; readonly text: string; readonly home?: boolean };

/** Home: what should your agent do, and the composer that starts it. */
export function HomeRoute() {
  const { hostClient, snapshot } = useShell();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const draftId = params.get("draft") ?? homeDraftId;
  const draftKey = composerDraftKeyFor(snapshot.deploymentId, snapshot.user?.id ?? null, {
    kind: "task",
    draftId,
  });
  const hasDraftContent = useSyncExternalStore(composerDrafts.subscribeContent, () => {
    const draft = draftKey && composerDrafts.read(draftKey);
    return Boolean(draft && holdsContent(draft));
  });
  const { starters, dismiss } = useHomeSuggestions(hostClient);
  const rawFolderParam = params.get("folder");
  const initialFolder = rawFolderParam ? normalizeThreadFolder(rawFolderParam) : null;
  const [suggestion, setSuggestion] = useState<ComposerSuggestion | null>(null);
  const [suggestionDraftKey, setSuggestionDraftKey] = useState<string | null>(null);
  const clearFolderParam = () => {
    const next = new URLSearchParams(params);
    next.delete("folder");
    setParams(next, { replace: true });
  };
  const [selectedComputer, setSelectedComputer] = useState<Pick<
    ExecutionComputer,
    "home" | "name"
  > | null>(null);
  const firstRun =
    snapshot.tasks !== null &&
    snapshot.tasks.entries.length === 0 &&
    snapshot.activeTasks.length === 0;
  return (
    <TasksHome
      agentHome={snapshot.personalSettings?.agentHome.path ?? null}
      computer={selectedComputer}
      composer={
        <>
          <HomeAsks />
          <MainComputerHeldNotice />
          <NewTaskComposer
            draftId={draftId}
            folder={initialFolder}
            key={draftKey ?? draftId}
            onClearFolder={clearFolderParam}
            onComputerChange={setSelectedComputer}
            onSuggestionApplied={(key) =>
              setSuggestion((current) => (current?.key === key ? null : current))
            }
            suggestion={suggestionDraftKey === draftKey ? suggestion : null}
          />
        </>
      }
      firstRun={firstRun}
      header={<AreaHeader hostClient={hostClient} mark={<NewTaskMark />} title="New task" />}
      // Unknown until the first accounts read lands; none connected only after it says so.
      needsAccount={snapshot.loadedResources.includes("harness") && snapshot.harnesses.length === 0}
      onConnectAccount={() => void navigate("/settings/ai")}
      onDismiss={dismiss}
      onSuggestion={(starter) => {
        setSuggestionDraftKey(draftKey);
        setSuggestion((current) => ({
          key: (current?.key ?? 0) + 1,
          text: starter.text,
          ...(starter.home ? { home: true } : {}),
        }));
      }}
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
  draftId,
  folder,
  onClearFolder,
  onComputerChange,
  onSuggestionApplied,
  suggestion,
}: {
  readonly draftId: string;
  readonly folder: string | null;
  readonly onClearFolder: () => void;
  readonly onComputerChange?: (computer: Pick<ExecutionComputer, "home" | "name"> | null) => void;
  readonly onSuggestionApplied: (key: number) => void;
  readonly suggestion: ComposerSuggestion | null;
}) {
  const { nav } = useWorkspace();
  const {
    createThreadAndSend,
    executionPreferences,
    executionResourcesLoaded = true,
    executionResourcesUnreadable = false,
    hostClient,
    localRunner = null,
    openHarnessAuthentication,
    refreshHarnessCatalog,
    placements,
    reconnecting = false,
    rememberExecution,
    snapshot,
    startingEnvironmentIds,
  } = useShell();
  const { deploymentId } = snapshot;
  const userId = snapshot.user?.id ?? null;
  const draftKey = composerDraftKeyFor(deploymentId, userId, { kind: "task", draftId });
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
  const [accessMode, setAccessMode] = useState<ThreadAccessMode>(executionPreferences.accessMode);
  const [chosen, setChosen] = useState<ExecutionSelection | null>(null);
  const { chosenEnvironmentId, target, choose, releaseWorkspace } = useDraftComputer(
    draft?.workspaceTarget,
    scopeKey,
    snapshot.environments,
  );
  const execution = useMemo(
    () =>
      resolveComposerExecution({
        chosen,
        chosenEnvironmentId,
        environments: snapshot.environments,
        executionPreferences,
        harnesses: snapshot.harnesses,
        localRunner,
        machines: snapshot.machines,
        placements,
      }),
    [
      chosen,
      chosenEnvironmentId,
      executionPreferences,
      localRunner,
      placements,
      snapshot.environments,
      snapshot.harnesses,
      snapshot.machines,
    ],
  );
  const {
    blocked,
    blockedPlacement,
    environmentId: activeEnvironmentId,
    placements: environmentPlacements,
    selectedPlacement,
    selection,
  } = execution;
  const computers = useMemo(
    () =>
      executionComputers({
        environments: snapshot.environments,
        localRunner,
        machines: snapshot.machines,
        selectedEnvironmentId: activeEnvironmentId,
      }),
    [activeEnvironmentId, localRunner, snapshot.environments, snapshot.machines],
  );
  const activeComputer = useMemo(
    () => computers.find((computer) => computer.environmentId === activeEnvironmentId) ?? null,
    [activeEnvironmentId, computers],
  );
  const rawAgentHomePath = snapshot.personalSettings?.agentHome.path ?? null;
  const agentHomePath = rawAgentHomePath ? normalizeThreadFolder(rawAgentHomePath) : null;
  const folderOutsideHome = Boolean(
    folder &&
    isAbsoluteThreadFolder(folder) &&
    (activeComputer?.home === false ||
      !agentHomePath ||
      (folder !== agentHomePath &&
        !folder.startsWith(`${agentHomePath}/`) &&
        !folder.startsWith(`${agentHomePath}\\`))),
  );
  const folderConfirmKey = folder ? `${activeEnvironmentId ?? ""}\0${folder}` : null;
  const [confirmedOutsideFolder, setConfirmedOutsideFolder] = useState<string | null>(null);
  const needsOutsideConfirm = folderOutsideHome && confirmedOutsideFolder !== folderConfirmKey;
  const activeComputerHome = activeComputer?.home ?? null;
  const activeComputerName = activeComputer?.name ?? null;
  useEffect(() => {
    onComputerChange?.(
      activeComputerHome !== null && activeComputerName !== null
        ? { home: activeComputerHome, name: activeComputerName }
        : null,
    );
  }, [activeComputerHome, activeComputerName, onComputerChange]);
  const selectComputer = (environmentId: string) => {
    const next = selectionForExecutionComputer({
      environmentId,
      history: executionPreferences.history,
      placements,
    });
    choose(environmentId);
    setChosen(next);
    if (next) rememberExecution({ selection: next });
  };
  const wake = useWorkspaceWake(
    hostClient,
    resume ? null : activeComputer,
    chosenEnvironmentId,
    scopeKey,
    !resume
      ? {
          target,
          home: computers.find((item) => item.home),
          select: selectComputer,
          task:
            draftKey && canCreate && !needsOutsideConfirm && !previousLogin
              ? { key: draftKey, folder: folder ?? null, mode: accessMode, execution }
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
      : needsOutsideConfirm
        ? "Confirm running this task in the folder outside Agent home."
        : accessConflict
    : presentClientIssue({ code: "storage-unavailable" }).title;
  const attachmentTarget =
    draftKey && deploymentId ? { client: hostClient, scope: draftKey, deploymentId } : null;
  const finishSuggestion = useEffectEvent((suggestion: ComposerSuggestion, applied: boolean) => {
    onSuggestionApplied(suggestion.key);
    if (!applied) return;
    if (suggestion.home) {
      const homeComputer = computers.find((computer) => computer.home === true);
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
            <div className="task-folder-bar" role="status">
              <span>{wake.message}</span>
              {wake.action ? (
                <button type="button" className="btn btn--small" onClick={wake.action.run}>
                  {wake.action.label}
                </button>
              ) : null}
            </div>
          ) : null}
          {folder ? (
            <div className="task-folder-bar" role="region" aria-label="Task folder">
              <span className="task-folder-pill" title={folder}>
                <span className="task-folder-pill__label">Folder:</span>
                <code className="task-folder-pill__path">{folder}</code>
                <button
                  aria-label="Clear folder and use Agent home"
                  className="task-folder-pill__clear"
                  onClick={() => {
                    setConfirmedOutsideFolder(null);
                    onClearFolder();
                  }}
                  type="button"
                >
                  ×
                </button>
              </span>
              {folderOutsideHome ? (
                <label className="task-folder-bar__confirm">
                  <input
                    checked={confirmedOutsideFolder === folderConfirmKey}
                    onChange={(event) =>
                      setConfirmedOutsideFolder(event.target.checked ? folderConfirmKey : null)
                    }
                    type="checkbox"
                  />
                  <span>Allow running in this folder outside Agent home</span>
                </label>
              ) : null}
            </div>
          ) : null}
          <Composer
            attachments={attachmentTarget}
            autoFocus
            dictationScope={`${deploymentId}/${userId}/new-task`}
            disabled={!canCreateThread}
            draftKey={draftKey}
            workspaceTarget={target}
            footerExtras={
              <ExecutionControls
                access={{
                  engine: selectedPlacement,
                  mode: accessMode,
                  onApply: (mode) => {
                    setAccessMode(mode);
                    rememberExecution({ accessMode: mode });
                  },
                }}
                blocked={blocked}
                computer={
                  computers.length > 1
                    ? {
                        computers,
                        kind: "picker",
                        onSelect: selectComputer,
                        selectedEnvironmentId: activeEnvironmentId,
                      }
                    : undefined
                }
                onApply={(next) => {
                  if (!target) choose(next.environmentId);
                  setChosen(next);
                  rememberExecution({ selection: next });
                }}
                onAuthenticate={openHarnessAuthentication ?? undefined}
                onRefresh={refreshHarnessCatalog}
                placements={environmentPlacements}
                preferences={executionPreferences}
                reconnecting={reconnecting}
                resourcesLoaded={executionResourcesLoaded}
                resourcesUnreadable={executionResourcesUnreadable}
                selection={selection}
                startingEnvironmentIds={startingEnvironmentIds}
              />
            }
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
                  ? "Write a task for Linux…"
                  : placeholderFor(selection !== null, blockedPlacement, canCreate)
            }
            references={(query) => personalReferenceCandidates(hostClient, query)}
            sendBlocked={sendBlocked}
            sendLabel={resume ? "Resume task" : wake?.send ? "Wake and send" : "Start task"}
          />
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
      <PhoneCard />
    </>
  );
}
