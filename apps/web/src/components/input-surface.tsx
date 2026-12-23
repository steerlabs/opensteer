import { useShowsAsks } from "./asks-in-view.js";
import { RequestExtras, RequestExtrasSlot } from "./request-extras.js";
import { commandRequestView, requestDecision } from "@opensteer/client/host";
import { clientScopeKey } from "@opensteer/client/connections";
import { assertMessageLogin, enqueueDraft, hostMessageOutbox } from "@opensteer/client/host";
import { presentClientIssue, feedbackActions } from "@opensteer/client/feedback";
import { browserNoticeDismissals } from "./usage-notice.js";
import { compactionKeepLabel, compactionOfferText } from "@opensteer/client/host";
import { isPluginRequest } from "@opensteer/client/plugins";
import { ThreadPluginAction } from "./plugins/plugin-request-action.js";
import {
  useCompactionOffer,
  type TaskExecutionControl,
  useConnectedAgents,
  useHostSelector,
  useRequestAsker,
  useRequestPageTab,
  useMainComputerAway,
} from "@opensteer/client/react";
import { workWords } from "@opensteer/client/host";
import { cardUseTitle } from "@opensteer/client/host";
import {
  sameFields,
  sameTaskMark,
  threadMark,
  type TaskMark as ResolvedTaskMark,
} from "@opensteer/client/host";
import { assignmentTitle } from "@opensteer/client/host";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { RequestDetail } from "./request-detail.js";
import { useScrollEdges } from "./workspace/scroll-edges.js";
import { requestFieldAnswerProblem, type Request, type RequestResponse } from "@opensteer/core";
import { EngineDotMark } from "./subagent-rows.js";
import { isPhoneDisplayDefinitionId } from "@opensteer/core";
import { ChoiceRows } from "./action-rows.js";
import { useShell } from "./app-shell.js";
import { composerDraftKeyFor, composerDrafts } from "./composer-drafts.js";
import { personalReferenceCandidates, type ComposerFiles } from "./composer-reference-picker.js";
import {
  Composer,
  type ComposerRecipient,
  type ComposerRestore,
  type ComposerSubmission,
} from "./composer.js";
import { Icon, type IconName } from "./icon.js";
import { AreaLink } from "./workspace/area-link.js";
import { useComposerContext } from "./workspace/composer-context.js";
import { useOptionalWorkspace } from "./workspace/workspace-context.js";
import { TaskMark } from "./workspace/task-mark.js";
import { sendMessageCommand, storageUnavailable } from "../host/message-outbox.js";
import { ActionLine } from "./action-line.js";
import { OperationRequestPanel, useOperationRequest } from "./agent-work.js";
import { CommandRequestPanel } from "./command-request-panel.js";
import { requestAnswer, useAction } from "./use-action.js";
import { VoiceButton, VoiceDock } from "./voice.js";
import { ThreadBrowserRequestAction } from "./thread-browser-access-action.js";
import { ThreadBrowserSignInAction } from "./thread-browser-sign-in-action.js";
import { ThreadComputerAppAccessAction } from "./thread-computer-app-access-action.js";
import {
  ThreadDeviceAccessAction,
  deviceAccessRequestTitle,
} from "./thread-device-access-action.js";
import { ThreadPasswordSignInAction } from "./thread-password-sign-in-action.js";
import { ThreadIntegrationAction } from "./thread-integration-action.js";
import { PausedTaskAction } from "./paused-task-action.js";
import { UnifiedRequestAction } from "./unified-request-card.js";
import {
  browserSiteLabel,
  deriveSurface,
  isQuestionRequest,
  isolatedPlainSentence,
  agentQuestionTitleParts,
  requestAgentId,
  mutationIdempotencyKey,
  requestsWaitingOn,
  waitingRequestSource,
  waitingRequestPresentationSource,
  type HostClient,
  type HostSnapshot,
  type SurfaceModel,
  type WaitingRequestView,
} from "@opensteer/client/host";
import { AnswerField, QuestionBody, untitledQuestion } from "./question-answer.js";
import { SentenceText } from "../ui/address-text.js";
import { useAnswersInComposer, useQuestionSessionKey } from "./question-session.js";
import { ComposerNotice, ComposerNoticeArea } from "./composer-notices.js";

export function InputSurface({
  autoContext = false,
  variant = "work",
  commands,
  composerHidden = false,
  voiceHidden = false,
  disabled,
  files = null,
  readOnly = false,
  footerExtras,
  execution = null,
  inputRef,
  lastMessage,
  onEscape,
  onResume,
  onStop,
  placeholder,
  question = null,
  recipient = null,
  requests,
  restoredDraft = null,
  running,
  sendBlocked,
  stopLabel,
  stopping = false,
  threadId,
  voice = false,
}: {
  /** Chat follows the place in front while its draft is untouched; a task's reply never does. */
  autoContext?: boolean;
  variant?: "conversation" | "work";
  /** A form the open request collects its own answers in takes the field's place. */
  composerHidden?: boolean;
  /** A call's pill can't dock here: this surface is off screen. */
  voiceHidden?: boolean;
  disabled: boolean;
  readOnly?: boolean;
  footerExtras?: ReactNode;
  /** What the next message runs on, picked in this composer. */
  execution?: TaskExecutionControl | null;
  /** See `Composer`'s `commands`. */
  commands?: ComponentProps<typeof Composer>["commands"];
  /** See `Composer`'s `files`. */
  files?: ComposerFiles | null;
  /** See `Composer`'s `lastMessage`. */
  lastMessage?: (() => string | null) | undefined;
  /** See `Composer`'s `inputRef`. */
  inputRef?: React.RefObject<HTMLElement | null> | undefined;
  /** Escape in the field: back to the open request's answers, when one is docked. */
  onEscape?: (() => void) | undefined;
  onStop?: (() => Promise<void>) | undefined;
  /** See `Composer`'s `onResume`. */
  onResume?: (() => Promise<void>) | undefined;
  placeholder: string;
  /**
   * The question docked above, for a surface whose requests are laid out apart
   * from it; the composer becomes its answer. A surface docking its own
   * requests finds its question itself.
   */
  question?: DockedRequest | null;
  /** See `Composer`'s `recipient`. */
  recipient?: ComposerRecipient | null;
  /**
   * The conversation's requests, for a surface that docks them itself. A
   * conversation that lays them out apart from the composer passes none and
   * renders `RequestStack` where it wants them.
   */
  requests?: readonly Request[] | undefined;
  /** A message handed back to the composer; see `Composer`'s `restore`. */
  restoredDraft?: ComposerRestore | null;
  running: boolean;
  sendBlocked?: string | null;
  /** See `Composer`'s `stopLabel`. */
  stopLabel?: string | undefined;
  /** See `Composer`'s `stopping`. */
  stopping?: boolean;
  threadId: string;
  /** Chat's composer, which offers the voice button beside Send. */
  voice?: boolean;
}) {
  const { hostClient, snapshot } = useShell();
  const { deploymentId } = snapshot;
  const reopen = useAction(
    hostClient,
    {
      label: "reopen this task",
      done: "reopened",
      happened: "this task reopened",
      execute: () => hostClient.setTaskDone(threadId, false),
    },
    `reopen:${threadId}`,
  );
  const userId = snapshot.user?.id ?? null;
  const draftKey = composerDraftKeyFor(deploymentId, userId, { kind: "thread", threadId });
  const context = useComposerContext({ auto: autoContext, draftKey, hostClient });
  const placeContext = useMemo(() => ({ context, hostClient }), [context, hostClient]);
  // The signed-in deployment and user the Host confirmed are what every kept
  // message and staged file belongs to; until both are known nothing is sent.
  const outbox = hostMessageOutbox(hostClient);
  const attachmentTarget =
    deploymentId && draftKey ? { client: hostClient, scope: draftKey, deploymentId } : null;

  // The stable shell leaves out a row's return hint and the Host's quiet-task capability: these
  // are read live, and only these, so the task's own activity does not redraw the composer.
  const selectRow = useCallback(
    (snapshot: HostSnapshot) => {
      const thread = snapshot.threads.find(({ id }) => id === threadId);
      return { done: thread?.doneAt != null, returnHint: thread?.returnHint };
    },
    [threadId],
  );
  const { done, returnHint } = useHostSelector(hostClient, selectRow, sameFields);
  const quietTasksAvailable = useHostSelector(hostClient, selectQuietTasksAvailable);
  // While the main computer is asleep nothing can be approved, answered or stopped: the controls
  // say why instead of failing when pressed. Messages still queue below.
  const away = useMainComputerAway(hostClient.connection);
  const awayLine = away ? `${away.title}. ${away.detail}` : null;
  const compactionOffer = useCompactionOffer(
    returnHint,
    `${deploymentId}/${userId}/${threadId}`,
    browserNoticeDismissals("opensteer.usage-notices.dismissed"),
  );
  const freshContext = execution?.freshContext === true;
  const summarize = compactionOffer.visible && !freshContext && !execution?.execution;
  const sendMessage = async (
    body: string,
    {
      attachments,
      places,
      idempotencyKey,
      quotedMessageId,
      compaction,
      delivery,
      draftRevision,
      pick,
      scope,
    }: ComposerSubmission,
  ) => {
    if (!body.trim() && attachments.length === 0 && places.length === 0) return;
    if (!outbox) throw storageUnavailable();
    if (!scope || !draftKey || !draftRevision) throw storageUnavailable();
    const login = clientScopeKey(scope)!;
    const assertCurrent = () => {
      assertMessageLogin(scope, hostClient.connection.getSnapshot().scope);
      composerDrafts.bindSend(draftKey, login, draftRevision);
    };
    const id = await enqueueDraft(
      outbox,
      scope,
      sendMessageCommand(threadId, {
        attachments,
        ...(freshContext ? { freshContext } : compaction ? { compaction } : {}),
        body,
        delivery,
        execution: execution?.execution,
        ...(places.length > 0 ? { places } : {}),
        idempotencyKey,
        ...(quotedMessageId ? { quotedMessageId } : {}),
      }),
      { target: threadId, revision: draftRevision, assertCurrent, draftKey },
    );
    const cleared = await composerDrafts.consume(
      draftKey,
      draftRevision,
      () => assertMessageLogin(scope, hostClient.connection.getSnapshot().scope),
      pick,
    );
    if (cleared) void outbox.forgetHandoff(scope, id).catch(() => {});
    return cleared;
  };

  const dock = useRequestDock(hostClient, threadId, requests ?? noRequests);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const docked = requests !== undefined;
  const asked = docked ? dock.question : question;
  const questionKey = useQuestionSessionKey(asked?.surface.request ?? null);
  const answering = useAnswersInComposer(threadId, questionKey);
  const messageHidden = composerHidden || (docked && dock.composerHidden) || answering;
  // A Host that reopens a Done task for its writer keeps the composer; an older one asks first.
  if (done && !quietTasksAvailable) {
    return (
      <div className="input-surface">
        <ComposerNotice
          about="ended"
          action={{ disabled: reopen.running, label: "Reopen", run: () => void reopen.run() }}
          detail={reopen.line?.text}
          icon="check"
          title="This task is Done."
        />
      </div>
    );
  }
  return (
    <div
      className="input-surface"
      data-standalone={(!docked && !messageHidden) || undefined}
      ref={rootRef}
    >
      <ComposerNoticeArea>
        {done ? (
          <ComposerNotice about="ended" detail="Sending reopens it." icon="check" title="Done." />
        ) : null}
        {docked ? (
          <RequestStack
            composer
            // The composer, or the field answering, is right below unless a form takes its place
            // or the away line sits between them.
            docked={!(composerHidden || dock.composerHidden) && awayLine === null}
            disabled={disabled || readOnly || awayLine !== null}
            items={dock.items}
            onOpen={dock.setOpenId}
            openId={dock.openId}
            scope={threadId}
          />
        ) : null}
        {awayLine && ((docked && dock.items.length > 0) || (answering && asked)) ? (
          <ComposerNotice about="away" title={awayLine} tone="waiting" />
        ) : null}
        {composerHidden || (docked && dock.composerHidden) ? null : (
          <VoiceDock hidden={voiceHidden} />
        )}
        {answering && asked ? (
          <AnswerField
            composer
            disabled={disabled || readOnly || awayLine !== null}
            key={asked.surface.request.id}
            onEscape={
              onEscape ??
              (docked && dock.items.length > 0
                ? () => focusOpenRequest(rootRef.current)
                : undefined)
            }
            onStop={onStop}
            request={asked.surface.request}
            running={running}
            {...(stopLabel === undefined ? {} : { stopLabel })}
            stopping={stopping}
          />
        ) : null}
        <div hidden={messageHidden}>
          {freshContext ? (
            <ComposerNotice
              about="next"
              action={{
                label: feedbackActions.undo,
                run: () => execution?.setFreshContext(false),
              }}
              detail="The transcript stays here."
              icon="history"
              title="Your next message starts without earlier messages."
            />
          ) : summarize ? (
            <ComposerNotice
              about="next"
              action={{ label: compactionKeepLabel, run: compactionOffer.dismiss }}
              icon="history"
              title={compactionOfferText}
            />
          ) : null}
          <Composer
            summarizeFirst={summarize}
            connection={hostClient.connection}
            dictationScope={`${deploymentId}/${userId}/${threadId}`}
            draftKey={draftKey}
            hidden={messageHidden}
            variant={variant}
            placeContext={placeContext}
            attachments={attachmentTarget}
            disabled={false}
            readOnly={readOnly}
            footerExtras={footerExtras}
            inputRef={inputRef}
            onEscape={
              onEscape ??
              (docked && dock.items.length > 0
                ? () => focusOpenRequest(rootRef.current)
                : undefined)
            }
            // Beside anything but a question, what is typed is an ordinary message.
            onSend={sendMessage}
            lastMessage={lastMessage}
            onStop={onStop}
            onResume={onResume}
            placeholder={placeholder}
            recipient={recipient}
            references={(query) => personalReferenceCandidates(hostClient, query)}
            commands={commands}
            files={files}
            restore={restoredDraft}
            running={running}
            stopping={stopping}
            {...(stopLabel === undefined ? {} : { stopLabel })}
            sendBlocked={
              outbox ? sendBlocked : presentClientIssue({ code: "storage-unavailable" }).title
            }
            voice={voice ? <VoiceButton /> : undefined}
          />
        </div>
      </ComposerNoticeArea>
    </div>
  );
}

/* ---- The requests docked above the composer ---- */

/** One request in the dock: this conversation's own, or one asked by work it waits on. */
export interface DockedRequest {
  readonly surface: SurfaceModel;
  /** The task that asked, for a question arriving from work this conversation handed out. */
  readonly source: {
    readonly threadId: string;
    readonly title: string;
    readonly mark: ResolvedTaskMark;
  } | null;
}

/**
 * Every request waiting on the reader here, in the order they are answered:
 * the conversation's own (a live one first), then each question from work it
 * handed out. Each is decided on its own, so a denied or form request reads
 * the same whether it is first or not.
 */
export function useDockedRequests(
  hostClient: HostClient,
  threadId: string,
  requests: readonly Request[],
  held: boolean,
): readonly DockedRequest[] {
  const user = useHostSelector(hostClient, selectUser);
  const selectFromWork = useCallback(
    (snapshot: HostSnapshot) => waitingFromWork(snapshot, threadId),
    [threadId],
  );
  const fromWork = useHostSelector(hostClient, selectFromWork, sameWaitingFromWork);
  return useMemo(() => {
    if (held) return [];
    const own = requests
      .filter((request) => request.status === "pending")
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
      );
    const first = own.find((request) => request.mode === "live") ?? own[0];
    const ordered = first ? [first, ...own.filter((request) => request !== first)] : [];
    const docked: DockedRequest[] = [];
    for (const request of ordered) {
      const surface = deriveSurface([request], user);
      if (surface) docked.push({ source: null, surface });
    }
    for (const { entry, source } of fromWork) {
      const surface = deriveSurface([entry.request], user);
      if (surface) docked.push({ source, surface });
    }
    return docked;
  }, [fromWork, held, requests, user]);
}

const selectUser = (snapshot: HostSnapshot) => snapshot.user;
const selectQuietTasksAvailable = (snapshot: HostSnapshot) => snapshot.quietTasksAvailable === true;

/** A question from work a Thread handed out, with the task it arrived through. */
interface WaitingFromWork {
  readonly entry: WaitingRequestView;
  readonly source: DockedRequest["source"];
}

function waitingFromWork(snapshot: HostSnapshot, threadId: string): readonly WaitingFromWork[] {
  return requestsWaitingOn(snapshot.waitingRequests, threadId).flatMap((entry) => {
    if (entry.request.originatingThreadId === threadId) return [];
    const task = waitingRequestSource(entry, threadId);
    const worker = waitingRequestPresentationSource(entry, threadId);
    const source = worker
      ? { threadId: worker.id, title: worker.title, mark: threadMark(worker.id, snapshot) }
      : task
        ? {
            threadId: task.workerThread.id,
            title: assignmentTitle(task, snapshot),
            mark: threadMark(task.workerThread.id, snapshot),
          }
        : null;
    return [{ entry, source }];
  });
}

function sameWaitingFromWork(
  left: readonly WaitingFromWork[],
  right: readonly WaitingFromWork[],
): boolean {
  return (
    left.length === right.length &&
    left.every(({ entry, source }, index) => {
      const other = right[index]!;
      return (
        entry === other.entry &&
        (source === other.source ||
          (source !== null &&
            other.source !== null &&
            source.threadId === other.source.threadId &&
            source.title === other.source.title &&
            sameTaskMark(source.mark, other.source.mark)))
      );
    })
  );
}

const noRequests: readonly Request[] = [];

/** Which docked request is open: the reader's choice while it stands, else the first. */
export function useRequestDock(
  hostClient: HostClient,
  threadId: string,
  requests: readonly Request[],
  held = false,
) {
  const items = useDockedRequests(hostClient, threadId, requests, held);
  const [chosen, setOpenId] = useState<string | null>(null);
  const open = items.find((item) => item.surface.request.id === chosen) ?? items[0] ?? null;
  return {
    // A form collecting its own answers takes the field's place while it is open.
    composerHidden: open?.source === null && open.surface.textRole === "hidden",
    /** The open request when it's a question the composer answers. */
    question: open?.surface.textRole === "answer" ? open : null,
    items,
    openId: open?.surface.request.id ?? null,
    setOpenId,
  };
}

/** Escape from the field lands on the open request's first answer. */
export function focusOpenRequest(scope: ParentNode | null) {
  // An answer first, then any control the request itself holds, before the line naming who asks.
  const target = [
    ".request-card .action-rows button:not(:disabled)",
    ".request-card fieldset button:not(:disabled)",
    ".request-card button:not(:disabled)",
  ]
    .map((selector) => scope?.querySelector<HTMLElement>(selector))
    .find(Boolean);
  target?.focus();
}

/**
 * The requests above the composer. The one in focus is shown whole — its
 * title, detail, every answer and where it is approved — never inside a
 * scroller of its own; each other one is a single row naming it, which opens
 * it in turn. One is open at a time. Docked, they are the composer's top
 * drawer: inset from its sides and tucked under its top edge.
 */
export function RequestStack({
  asker = true,
  composer = false,
  disabled,
  docked = false,
  folded = false,
  items,
  onOpen,
  onUnfold,
  openId,
  scope,
}: {
  /** Names the subagent that asked; its own view already is that subagent. */
  readonly asker?: boolean;
  /** A composer below takes a question's typed answer; without one its card brings a field. */
  readonly composer?: boolean;
  readonly disabled: boolean;
  /** The composer is drawn right below: the requests are its top drawer. */
  readonly docked?: boolean;
  /** Something else above the composer is open, so the request shows only its title line. */
  readonly folded?: boolean;
  readonly items: readonly DockedRequest[];
  readonly onOpen: (requestId: string) => void;
  /** The folded title line was pressed: open the request whole again. */
  readonly onUnfold?: () => void;
  /** The request the reader opened, or was sent to; the first one otherwise. */
  readonly openId: string | null;
  /**
   * The view the stack sits in, as its drafts are kept: a task's id, or a connected
   * agent's view or Home (`requestScope`).
   */
  readonly scope: string;
}) {
  const index = Math.max(
    0,
    items.findIndex((item) => item.surface.request.id === openId),
  );
  const open = items[index];
  useShowsAsks(useMemo(() => items.map(({ surface }) => surface.request.id), [items]));
  const className = docked ? "request-stack request-stack--docked" : "request-stack";
  if (!open) return null;
  if (folded)
    return (
      <div className={className}>
        <RequestRow item={open} onOpen={() => onUnfold?.()} />
      </div>
    );
  return (
    <div className={className}>
      <RequestCard
        asker={asker}
        composer={composer}
        disabled={disabled}
        index={index}
        item={open}
        key={open.surface.request.id}
        onPage={(next) => {
          const target = items[next];
          if (target) onOpen(target.surface.request.id);
        }}
        scope={scope}
        total={items.length}
      />
    </div>
  );
}

/**
 * The open request: one line naming who asks (and the way to the others when
 * more than one waits), then the request itself.
 */
function RequestCard({
  asker: named,
  composer,
  disabled,
  index,
  item,
  onPage,
  scope,
  total,
}: {
  readonly asker: boolean;
  readonly composer: boolean;
  readonly disabled: boolean;
  readonly index: number;
  readonly item: DockedRequest;
  readonly onPage: (index: number) => void;
  /** The view the card sits in (`RequestStack`'s `scope`). */
  readonly scope: string;
  readonly total: number;
}) {
  const { hostClient } = useShell();
  const workspace = useOptionalWorkspace();
  const { request } = item.surface;
  const asker = useRequestAsker(hostClient, request);
  const who = item.source ? (
    <AreaLink
      className="request-card__who"
      to={`/tasks/${encodeURIComponent(item.source.threadId)}`}
    >
      <TaskMark size={16} mark={item.source.mark} />
      <span className="request-card__name">{item.source.title}</span>
      <Icon className="request-card__go" name="chevron-right" />
    </AreaLink>
  ) : named && asker ? (
    <button
      aria-label={`Asked by subagent ${asker.title}. Open it`}
      className="request-card__who"
      onClick={() =>
        workspace?.nav.openConversation(workspace.nav.threadPath(asker.threadId), {
          subagent: asker.nodeId,
        })
      }
      type="button"
    >
      <EngineDotMark dot="needs" />
      <span className="request-card__name">{asker.title}</span>
      <span className="request-card__relation">{asker.byline}</span>
    </button>
  ) : null;
  const extras = (
    <>
      <RequestPageLink request={request} />
      {total > 1 ? <RequestPager index={index} onOpen={onPage} total={total} /> : null}
    </>
  );
  return (
    <div className={riskClass("request-card", item.surface)}>
      {/* With someone named, the line above the title holds the extras too; else the title's line does. */}
      {who ? (
        <div className="request-card__head">
          {who}
          {extras}
        </div>
      ) : null}
      <RequestExtras value={who ? null : extras}>
        <DockedRequestPanel
          composer={composer}
          disabled={disabled}
          marked={who !== null}
          scope={scope}
          surface={item.surface}
        />
      </RequestExtras>
    </div>
  );
}

/** A question or a sign-in, which is answered in a page: its page is one click away. */
function aboutAPage(request: Request): boolean {
  return (
    isQuestionRequest(request) ||
    request.payload.kind === "browser.sign-in" ||
    request.payload.kind === "browser.password-sign-in"
  );
}

/**
 * "Open the page": the Request's own tab, or its task's only page, for a Request answered
 * in a page, such as signing in to a site. Nothing when that is not one page, or while that
 * page is already shown.
 */
function RequestPageLink({ request }: { readonly request: Request }) {
  const { hostClient } = useShell();
  const workspace = useOptionalWorkspace();
  const page = useRequestPageTab(hostClient, aboutAPage(request) ? request : null);
  const shown =
    workspace?.selection.kind === "place" &&
    workspace.selection.destination.kind === "tab" &&
    workspace.selection.destination.tabId === page?.tabId;
  if (!workspace || !page || shown) return null;
  return (
    <button
      className="request-card__page"
      onClick={() =>
        workspace.nav.showPlace({ kind: "tab", tabId: page.tabId }, { byPerson: true })
      }
      type="button"
    >
      <Icon name="globe" />
      {workWords("ask.openPage")}
    </button>
  );
}

/** "1/2", with the way to each: one request is shown whole at a time. */
function RequestPager({
  index,
  onOpen,
  total,
}: {
  readonly index: number;
  readonly onOpen: (index: number) => void;
  readonly total: number;
}) {
  return (
    <span className="request-card__pager">
      <button
        aria-label="Previous request"
        className="icon-btn"
        disabled={index === 0}
        onClick={() => onOpen(index - 1)}
        type="button"
      >
        <Icon name="chevron-left" />
      </button>
      <span aria-live="polite">
        <span aria-hidden>
          {index + 1}/{total}
        </span>
        <span className="visually-hidden">
          Request {index + 1} of {total}
        </span>
      </span>
      <button
        aria-label="Next request"
        className="icon-btn"
        disabled={index === total - 1}
        onClick={() => onOpen(index + 1)}
        type="button"
      >
        <Icon name="chevron-right" />
      </button>
    </span>
  );
}

/** A request folded to one line: who or what asks, its title, and how many answers it hides. */
function RequestRow({
  item,
  onOpen,
}: {
  readonly item: DockedRequest;
  readonly onOpen: (requestId: string) => void;
}) {
  const { hostClient } = useShell();
  const { request } = item.surface;
  const asker = useRequestAsker(hostClient, request);
  const titleParts = useAgentQuestionTitle(request);
  const title = titleParts ? isolatedPlainSentence(titleParts) : requestTitle(request);
  const choices = request.presentation.kind === "choice" ? request.presentation.options.length : 0;
  const count = choices > 0 ? `${choices} ${choices === 1 ? "choice" : "choices"}` : null;
  const icon = requestIcon(request);
  return (
    <button
      aria-expanded={false}
      aria-label={[item.source?.title, title, count].filter(Boolean).join(", ")}
      className={riskClass("request-row", item.surface)}
      data-request-id={request.id}
      onClick={() => onOpen(request.id)}
      title={item.source ? `${item.source.title}: ${title}` : title}
      type="button"
    >
      {item.source ? (
        <TaskMark size={16} mark={item.source.mark} />
      ) : asker ? (
        <EngineDotMark dot="needs" />
      ) : icon ? (
        <Icon className="request-row__icon" name={icon} />
      ) : null}
      <span className="request-row__title">
        {titleParts ? <SentenceText parts={titleParts} /> : title}
      </span>
      {count ? <span className="request-row__count">{count}</span> : null}
      <Icon className="request-row__chevron" name="chevron-down" />
    </button>
  );
}

/** A risky choice tints its card, or its folded row, amber or red. */
function riskClass(base: string, surface: SurfaceModel): string {
  const risk =
    surface.request.presentation.kind === "choice" ? surface.request.presentation.risk : undefined;
  return risk === "medium" || risk === "high" ? `${base} ${base}--${risk}` : base;
}

/** A connected agent's own question names the agent; the connections are read only for one. */
function useAgentQuestionTitle(request: Request) {
  const { hostClient } = useShell();
  const connectionId = request.kind === "person.question" ? requestAgentId(request) : null;
  const { connections } = useConnectedAgents(connectionId === null ? null : hostClient);
  return connectionId === null
    ? null
    : agentQuestionTitleParts(request, connections?.find(({ id }) => id === connectionId) ?? null);
}

/** A request's name as the reader answers it; a sign-in names its site, whatever the wording. */
function requestTitle(request: Request): string {
  if (request.payload.kind === "browser.password-sign-in" && request.payload.credential === "card")
    return cardUseTitle(request.payload.site);
  if (request.payload.kind === "device.access") return deviceAccessRequestTitle(request.payload);
  // An engine's lone question is its own heading; the stock title adds nothing.
  if (
    request.presentation.kind === "form" &&
    request.presentation.title === untitledQuestion &&
    request.presentation.fields.length === 1 &&
    request.presentation.fields[0]!.prompt.trim() !== ""
  )
    return request.presentation.fields[0]!.prompt.trim();
  return request.payload.kind === "browser.sign-in" ||
    request.payload.kind === "browser.password-sign-in"
    ? `Sign in to ${browserSiteLabel(request.payload.site)}`
    : request.presentation.title;
}

/* ---- The focused Request ---- */

/**
 * A command an agent proposed and a connected agent's direct operation each get their own card;
 * every other request, the panel.
 */
function DockedRequestPanel(props: Parameters<typeof RequestPanel>[0]) {
  const operation = useOperationRequest(props.surface.request);
  const command = commandRequestView(props.surface.request);
  if (command)
    return (
      <CommandRequestPanel
        disabled={props.disabled}
        request={props.surface.request}
        view={command}
      />
    );
  return operation ? (
    <OperationRequestPanel
      disabled={props.disabled}
      request={props.surface.request}
      view={operation}
    />
  ) : (
    <RequestPanel {...props} />
  );
}

function RequestPanel({
  composer,
  disabled,
  marked,
  scope,
  surface,
}: {
  composer: boolean;
  disabled: boolean;
  /** The line above already shows who asks: the title stands without a kind icon. */
  marked: boolean;
  /** The view on screen, whose composer (if any) sits below (`RequestStack`'s `scope`). */
  scope: string;
  surface: SurfaceModel;
}) {
  const { hostClient } = useShell();
  const { request } = surface;
  const asker = useRequestAsker(hostClient, request);
  // An agent's app request reads as the title and the model's own reason; the
  // card below says where it is answered.
  // A sign-in card names the site itself, whatever wording the Request carries.
  // A saved-password card labels the reason as the agent's inside the card.
  const detail =
    request.payload.kind === "browser.password-sign-in"
      ? undefined
      : request.payload.kind === "computer.app.access" ||
          request.payload.kind === "browser.sign-in" ||
          request.payload.kind === "device.access"
        ? request.payload.reason
        : request.presentation.detail;
  const titleParts = useAgentQuestionTitle(request);
  const title = titleParts ? isolatedPlainSentence(titleParts) : requestTitle(request);
  // An access card names the app and the reason itself, and a Chrome sign-in
  // card names the site with its own icon, so the panel's own head would only
  // say them twice.
  const ownHead =
    (request.kind === "integration.access" || request.kind === "browser.sign-in") &&
    !surface.denied;
  const icon = ownHead || marked ? null : requestIcon(request);
  const contentRef = useRef<HTMLDivElement | null>(null);
  useScrollEdges(contentRef);
  return (
    <fieldset
      aria-label={asker ? `${asker.title} asks: ${title}` : title}
      className={icon ? "action-panel action-panel--icon" : "action-panel"}
      data-request-id={request.id}
      disabled={disabled}
      tabIndex={-1}
    >
      {ownHead ? (
        <RequestExtrasSlot />
      ) : (
        <div className="action-panel__head">
          {icon ? (
            <span aria-hidden className="action-panel__icon">
              <Icon name={icon} />
            </span>
          ) : null}
          <span className="action-panel__title">
            {titleParts ? <SentenceText parts={titleParts} /> : title}
          </span>
          <RequestExtrasSlot />
        </div>
      )}
      <div className="action-panel__content" data-scroll-edges="" ref={contentRef}>
        {detail && !ownHead && (request.kind !== "plugin.input" || surface.denied) ? (
          <RequestDetail
            fold
            key={request.id}
            markdown={
              request.kind === "person.question" &&
              !(
                request.presentation.kind === "form" &&
                request.presentation.detailFormat === "plain"
              )
            }
            mono={request.kind === "harness.approval"}
            text={detail}
          />
        ) : null}
        {isQuestionRequest(request) && !surface.denied ? (
          <QuestionBody
            composer={composer}
            disabled={disabled}
            request={request}
            scope={scope}
            title={title}
          />
        ) : (
          <ActionBody disabled={disabled} surface={surface} />
        )}
      </div>
    </fieldset>
  );
}

function ActionBody({ disabled, surface }: { disabled: boolean; surface: SurfaceModel }) {
  const { hostClient } = useShell();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const { request } = surface;
  // Approve and deny stay enabled offline; the answer says it wasn't sent, under the buttons.
  const answer = useAction(
    hostClient,
    {
      ...requestAnswer,
      execute: (response: RequestResponse) =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`request:${request.id}`),
          ...requestDecision(request),
          response,
          type: "request.respond",
        }),
    },
    `request:${request.id}`,
  );

  if (surface.denied) {
    return <DeniedRequestBody denied={surface.denied} />;
  }
  if (request.kind === "browser.access") {
    return <ThreadBrowserRequestAction disabled={disabled} request={request} />;
  }
  if (request.kind === "browser.sign-in") {
    return <ThreadBrowserSignInAction disabled={disabled} request={request} />;
  }
  if (request.kind === "browser.password-sign-in") {
    return <ThreadPasswordSignInAction disabled={disabled} request={request} />;
  }
  if (request.kind === "integration.access") {
    return <ThreadIntegrationAction disabled={disabled} request={request} />;
  }
  if (request.kind === "device.access") {
    return <ThreadDeviceAccessAction disabled={disabled} request={request} />;
  }
  if (request.kind === "computer.app.access") {
    return <ThreadComputerAppAccessAction disabled={disabled} request={request} />;
  }
  if (isPluginRequest(request)) {
    return <ThreadPluginAction disabled={disabled} request={request} />;
  }
  if (request.settlement?.subjectKind === "home-auth") {
    return (
      <PausedTaskAction disabled={disabled} request={request} settlement={request.settlement} />
    );
  }
  if (request.settlement?.subjectKind === "device-needs") {
    return (
      <UnifiedRequestAction disabled={disabled} request={request} settlement={request.settlement} />
    );
  }

  const respond = (response: RequestResponse, busyId: string) => {
    if (pendingId || disabled) return;
    setPendingId(busyId);
    void answer.run(response).finally(() => setPendingId(null));
  };
  const line = answer.line ? <ActionLine line={answer.line} wrap /> : null;

  if (request.presentation.kind === "choice") {
    return (
      <>
        <ChoiceRows
          autoFocus
          onSelect={(option) => respond({ kind: "choice", optionId: option.id }, option.id)}
          options={request.presentation.options}
          pendingId={pendingId}
        />
        {line}
      </>
    );
  }
  return (
    <>
      <ActionForm
        request={request}
        onRespond={(response) => respond(response, "form")}
        pending={disabled || pendingId !== null}
      />
      {line}
    </>
  );
}

/** Only the decision is withheld from a viewer who cannot make it. */
export function DeniedRequestBody({ denied }: { denied: NonNullable<SurfaceModel["denied"]> }) {
  return (
    <p className="request-card__locked">
      <Icon name="lock" />
      {denied === "administrator"
        ? "Only a Host administrator can complete this."
        : "Only the person who started this task can answer."}
    </p>
  );
}

/** What kind of request it is, for one whose title alone doesn't say: a question's title is the question. */
function requestIcon(request: Request): IconName | null {
  if (request.settlement?.subjectKind === "device-needs") return "laptop";
  if (request.settlement?.subjectKind === "home-auth") return "lock";
  if (request.kind === "harness.input" || request.kind === "person.question") return null;
  // A phone's access Request asks for the phone itself, so it reads as one.
  if (
    request.payload.kind === "computer.app.access" &&
    isPhoneDisplayDefinitionId(request.payload.definitionId)
  )
    return "phone";
  // Both name one enrolled computer, so both read as one.
  if (request.kind === "computer.app.access" || request.kind === "device.access") return "laptop";
  if (request.kind === "browser.sign-in" || request.kind === "browser.password-sign-in")
    return "key";
  if (request.kind.startsWith("browser.")) return "browser";
  if (request.kind.startsWith("integration.") || request.kind.startsWith("plugin.")) {
    return "puzzle";
  }
  return "shield";
}

/* ---- Forms: the request's own fields are the input ---- */

export function ActionForm({
  request,
  onRespond,
  pending,
}: {
  request: Request;
  onRespond: (response: RequestResponse) => void;
  pending: boolean;
}) {
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  if (request.presentation.kind !== "form") return null;
  const { fields } = request.presentation;

  const setAnswer = (fieldId: string, values: string[]) => {
    setAnswers((current) => ({ ...current, [fieldId]: values }));
  };

  const complete = fields.every(
    (field) => requestFieldAnswerProblem(field, answers[field.id] ?? []) === null,
  );

  const submit = () => {
    if (!complete || pending) return;
    const submitted: Record<string, string[]> = {};
    for (const field of fields) {
      const values = answers[field.id] ?? [];
      if (values.length === 0 && field.required === false) continue;
      Object.defineProperty(submitted, field.id, { enumerable: true, value: values });
    }
    onRespond({ answers: submitted, kind: "form" });
  };

  const submitOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <>
      {fields.map((field, fieldIndex) => (
        <div className="action-form__field" key={field.id}>
          {field.prompt ? (
            <p className="action-form__prompt" id={`question-${field.id}-prompt`}>
              {field.prompt}
              {field.required === false ? (
                <span className="plugin-form__optional"> (optional)</span>
              ) : null}
            </p>
          ) : null}
          {field.choices && field.choices.length > 0 ? (
            <div
              aria-labelledby={field.prompt ? `question-${field.id}-prompt` : undefined}
              className="action-rows"
              role="group"
            >
              {field.choices.map((choice) => (
                <label
                  className={
                    answers[field.id]?.includes(choice.value)
                      ? "action-row action-row--selected"
                      : "action-row"
                  }
                  key={choice.value}
                >
                  <input
                    checked={answers[field.id]?.includes(choice.value) ?? false}
                    name={`question-${field.id}`}
                    onChange={(event) => {
                      if (field.multiSelect) {
                        const current = answers[field.id] ?? [];
                        setAnswer(
                          field.id,
                          event.target.checked
                            ? [...current, choice.value]
                            : current.filter((value) => value !== choice.value),
                        );
                      } else {
                        setAnswer(field.id, [choice.value]);
                      }
                    }}
                    type={field.multiSelect ? "checkbox" : "radio"}
                  />
                  <span className="action-row__text">
                    <span className="action-row__label">{choice.label}</span>
                    {choice.description ? (
                      <span className="action-row__desc">{choice.description}</span>
                    ) : null}
                  </span>
                </label>
              ))}
            </div>
          ) : (
            /* The prompt is the label. Without a prompt the field still needs
               a name, and "Your answer" is the honest one. */
            <input
              aria-label={field.prompt ? undefined : "Your answer"}
              aria-labelledby={field.prompt ? `question-${field.id}-prompt` : undefined}
              autoFocus={fieldIndex === 0}
              className="text-input"
              onChange={(event) =>
                setAnswer(field.id, event.target.value ? [event.target.value] : [])
              }
              onKeyDown={submitOnEnter}
              placeholder="Type your answer…"
              type={field.secret ? "password" : "text"}
              value={answers[field.id]?.[0] ?? ""}
            />
          )}
        </div>
      ))}
      <div className="action-buttons">
        <button
          className="btn btn--primary"
          disabled={!complete || pending}
          onClick={submit}
          type="button"
        >
          {pending ? "Sending…" : "Send"}
        </button>
      </div>
    </>
  );
}
