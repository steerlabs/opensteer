import {
  connectedAgentNamePart,
  formatTimeAgo,
  isolatedPlainSentence,
  joinSentenceParts,
  mutationIdempotencyKey,
  sessionActionParts,
  sessionClock,
  sessionSlotFromHome,
  operationRequestView,
  requestDecision,
  sessionActingIn,
  sessionTaskView,
  taskActivityKey,
  watchPage,
  watchSessionPlace,
  threadInDirectory,
  type OperationRequestView,
  type RequestView,
  type SessionAgent,
  type SessionStepState,
  type SessionTraceStep,
  type SessionTraceStretch,
  type SentencePart,
  type HostClient,
  type SessionTaskView,
  workWords,
} from "@opensteer/client/host";
import {
  useHostSelector,
  useMinuteClock,
  useSessionStop,
  useSyncingPlaceholder,
  useTaskActivityRead,
} from "@opensteer/client/react";
import { type Request, type RequestResponse } from "@opensteer/core";
import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { followWatch } from "./workspace/watch-follow.js";
import { ActionLine } from "./action-line.js";
import { StepHead } from "./agent-activity.js";
import { useOptionalShell, useShell } from "./app-shell.js";
import { Icon } from "./icon.js";
import { Unavailable } from "./references/unavailable.js";
import { SentenceText } from "../ui/address-text.js";
import { AgentMark } from "./settings/agent-mark.js";
import { taskAppWatch } from "./workspace/task-app-watch.js";
import { useOptionalWorkspace } from "./workspace/workspace-context.js";
import { actionLine, requestAnswer, useAction } from "./use-action.js";

/** How reading a session's steps went: a failed read offers to try again. */
export interface SessionTraceRead {
  readonly failed: boolean;
  readonly retry: () => void;
}

/** A connected agent's own task: its view, and how reading its steps went. */
export interface SessionTask {
  readonly view: SessionTaskView;
  readonly read: SessionTraceRead;
}

/** The view for a connected agent's own task, or null for any other task. */
export function useSessionTask(hostClient: HostClient, threadId: string): SessionTask | null {
  const thread = useHostSelector(
    hostClient,
    useCallback((current) => threadInDirectory(threadId, current), [threadId]),
  );
  const { operations, failed, retry } = useTaskActivityRead(
    hostClient,
    threadId,
    taskActivityKey(thread),
  );
  // Working only while the Home says its session works: an open session is a lease.
  const acting = useHostSelector(
    hostClient,
    useCallback((current) => sessionActingIn(current, threadId), [threadId]),
  );
  if (!thread) return null;
  const slot = sessionSlotFromHome(thread.externalWork, operations);
  const view = sessionTaskView({
    thread,
    slot,
    acting,
  });
  return view ? { view, read: { failed, retry } } : null;
}

export function useStopSession(threadId: string, sessionId: string | null) {
  const { hostClient } = useShell();
  const stop = useSessionStop(hostClient, threadId, sessionId);
  return { ...stop, line: stop.issue ? actionLine(stop.issue, () => void stop.reconcile()) : null };
}

export function sessionActionLabel(
  key: "work.stop" | "work.watch" | "work.review",
  agent: SessionAgent,
  distinction?: string,
) {
  return isolatedPlainSentence(sessionActionParts(key, agent, distinction));
}

export function TaskOriginLine({ parts }: { readonly parts: readonly SentencePart[] | undefined }) {
  return parts ? (
    <span className="side-task__origin">
      <SentenceText parts={parts} />
    </span>
  ) : null;
}

/** Watch a session in its existing task view, or focus its Request when reviewing it there. */
export function useOpenSessionTask() {
  const workspace = useOptionalWorkspace();
  const shell = useOptionalShell();
  const navigate = useNavigate();
  return (
    threadId: string,
    waiting?: {
      readonly request: Pick<Request, "id" | "originatingThreadId">;
      readonly presentation?: { readonly threadId: string } | null | undefined;
    } | null,
  ) => {
    const id = waiting?.presentation?.threadId ?? waiting?.request.originatingThreadId ?? threadId;
    // Watch lands where the task's agent is working, by the person's click only. A Mac app it is
    // acting in right now comes first. Then the tab the Home says its connected agent is working
    // in (or, naming none, the page it holds), then a Mac app it holds, then the task alone.
    const snapshot = workspace ? shell?.hostClient.getSnapshot() : undefined;
    const current = snapshot && !waiting ? watchSessionPlace(snapshot, id) : null;
    const computerId = current?.computerId ?? null;
    const app = snapshot
      ? taskAppWatch({
          hostConnected: snapshot.connection === "connected",
          machines: snapshot.machines,
          threadId: id,
          computerId,
        })
      : null;
    // Review opens the Request it is about; only Watch lands on a page.
    const page = snapshot && !waiting ? watchPage(snapshot, id) : null;
    const opensPage = !!page && (!!current || !app?.acting);
    if (workspace && opensPage && page) {
      workspace.nav.showPlaceWithConversation(
        { kind: "tab", tabId: page.tabId },
        workspace.nav.threadPath(id),
      );
    } else if (workspace) {
      workspace.nav.openConversation(workspace.nav.threadPath(id), {
        ...(waiting ? { focusRequest: waiting.request.id } : {}),
        ...(!waiting || app ? { watch: true } : {}),
      });
    }
    // Watch's click lasts: it lands on the task's page when that reaches this client, and moves
    // with the task's work from page to page while the person chooses nothing else. A Mac app
    // the task holds is watched as before.
    if (workspace && shell && !waiting && (current || !app || opensPage))
      followWatch({
        client: shell.hostClient,
        nav: workspace.nav,
        threadId: id,
        shown: opensPage ? (page?.tabId ?? null) : null,
        computerId,
      });
    if (!workspace) {
      void navigate(`/tasks/${encodeURIComponent(id)}`);
    }
  };
}

/** The time, each second while `active`: for a clock that counts a step under way. */
function useSecondClock(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * Where a task's composer would be: one thin line saying how the agent stands, how long its step
 * has run (or when it last worked), and Stop. The person steers that agent from its own app, so
 * there is nothing to type here; that is said to assistive technology, not drawn.
 */
export function SessionTaskBar({
  threadId,
  view,
}: {
  readonly threadId: string;
  readonly view: SessionTaskView;
}) {
  const stop = useStopSession(threadId, view.stop?.sessionId ?? null);
  const { status } = view;
  const since = status.tone === "working" || status.tone === "asking" ? status.since : null;
  const second = useSecondClock(since !== null);
  const minute = useMinuteClock(since === null && status.at !== null);
  const time =
    since !== null
      ? sessionClock(since, new Date(second))
      : status.at
        ? formatTimeAgo(status.at, new Date(minute))
        : null;
  return (
    <div aria-description={view.noComposer} className="session-bar" title={view.noComposer}>
      <div className="session-bar__row">
        <span aria-hidden className={`session-bar__dot session-bar__dot--${status.tone}`} />
        <span aria-live="polite" className="session-bar__status" role="status">
          {/* The task's own line names the agent in a sentence; a step names its place plainly. */}
          <SentenceText
            parts={status.parts}
            {...(status.parts === view.statusLineParts ? {} : { quoteNames: false })}
          />
        </span>
        {time ? (
          <span className="session-bar__time" {...(since === null ? {} : { "aria-hidden": true })}>
            {time}
          </span>
        ) : null}
        {view.stop ? (
          <button
            aria-label={view.stop.label}
            className="btn btn--small btn--ghost session-bar__stop"
            disabled={stop.running}
            onClick={() => void stop.run()}
            title={view.stop.detail}
            type="button"
          >
            <Icon name="stop" />
            {workWords("tab.stop")}
          </button>
        ) : null}
      </div>
      {stop.line ? <ActionLine line={stop.line} wrap /> : null}
    </div>
  );
}

/**
 * A connected agent's session read as a task's own trace: each stretch under the place it worked
 * in, each step a frameless row with its mark, the step under way shimmering, a failure's reason on
 * the line under it. Stretches before the latest fold behind the session's summary, as a finished
 * stretch of a task's own work does. While its operations are being read nothing is drawn, and
 * only a slow read says so, as a task's own transcript does; a read that failed says so and
 * offers to try again.
 */
export function SessionTrace({
  read,
  view,
}: {
  readonly read?: SessionTraceRead;
  readonly view: SessionTaskView;
}) {
  const [open, setOpen] = useState(false);
  const trace = view.trace;
  const failed = !trace && read?.failed === true;
  const loading = useSyncingPlaceholder(!trace && !failed, 0);
  if (failed)
    return <Unavailable inline onRetry={read!.retry} unloaded={workWords("work.activityName")} />;
  if (!trace)
    return loading ? (
      <p className="session-trace__empty" role="status">
        {workWords("work.activityLoading")}
      </p>
    ) : null;
  const { stretches, summary } = trace;
  if (stretches.length === 0 || !summary)
    return <p className="session-trace__empty">{workWords("work.activityEmpty")}</p>;
  const earlier = stretches.slice(0, -1);
  const latest = stretches.at(-1)!;
  const foldable = earlier.length > 0;
  const head = (
    <>
      <span
        className={`trace-step__icon trace-step__icon--${summary.live ? "neutral" : summary.tone}`}
      >
        <Icon name={summary.icon} />
      </span>
      <span className="work-group__label">{summary.settledLabel}</span>
      <span className="trace-step__detail trace-step__detail--prose">
        <SentenceText
          parts={joinSentenceParts([summary.placesParts, [summary.stepsLabel]])}
          quoteNames={false}
        />
      </span>
      {summary.errors > 0 ? (
        <span className="trace-errors">{`· ${summary.errors} failed`}</span>
      ) : null}
      {foldable ? (
        <span aria-hidden className="trace-step__chevron">
          <Icon name="chevron-right" />
        </span>
      ) : null}
    </>
  );
  return (
    <section aria-label={view.header} className="session-trace">
      <div className={open && foldable ? "work-group work-group--open" : "work-group"}>
        <div className="trace-step__row">
          {foldable ? (
            <button
              aria-expanded={open}
              className="trace-step__head work-group__head"
              onClick={() => setOpen(!open)}
              type="button"
            >
              {head}
            </button>
          ) : (
            <div className="trace-step__head work-group__head">{head}</div>
          )}
        </div>
        {open && foldable ? (
          <div className="work-group__list">
            {earlier.map((stretch) => (
              <SessionStretch key={stretch.key} stretch={stretch} />
            ))}
          </div>
        ) : null}
      </div>
      <SessionStretch stretch={latest} />
    </section>
  );
}

/** Where a stretch of the session happened, then its steps in order on one guide. */
function SessionStretch({ stretch }: { readonly stretch: SessionTraceStretch }) {
  return (
    <div className="session-trace__stretch">
      <div className="trace-place session-trace__place">
        <span className="trace-place__stop">
          <Icon name={stretch.place.icon} />
        </span>
        <span className="trace-place__title">
          <SentenceText parts={stretch.place.parts} quoteNames={false} />
        </span>
      </div>
      <div className="trace-step__lines trace-step__lines--timeline session-trace__steps">
        {stretch.steps.map((step) => (
          <SessionStep key={step.id} step={step} />
        ))}
      </div>
    </div>
  );
}

/** A step that did not go as asked says why on the line under it, not squeezed beside it. */
const saysWhyBelow: ReadonlySet<SessionStepState> = new Set(["failed", "refused", "unknown"]);

function SessionStep({ step }: { readonly step: SessionTraceStep }) {
  const below = saysWhyBelow.has(step.state) && step.detailParts !== null;
  const times = step.count > 1 ? workWords("op.times", { count: step.count }) : "";
  return (
    <div className={`trace-step trace-step--compact session-step session-step--${step.state}`}>
      <StepHead head={below ? { ...step.head, detail: times } : step.head} listed mark />
      {below ? (
        <p className="session-step__why">
          {step.explanation ?? <SentenceText parts={step.detailParts!} quoteNames={false} />}
        </p>
      ) : null}
    </div>
  );
}

/** The Request a direct operation opened, or null for any other Request. */
export function useOperationRequest(
  request: Pick<
    Request,
    | "id"
    | "status"
    | "presentation"
    | "originatingAgentSessionId"
    | "response"
    | "agentOperation"
    | "originatingThreadId"
  >,
): OperationRequestView | null {
  const { hostClient } = useShell();
  const work = useHostSelector(
    hostClient,
    useCallback(
      (current) => threadInDirectory(request.originatingThreadId, current)?.externalWork,
      [request.originatingThreadId],
    ),
  );
  return operationRequestView({
    request,
    session: sessionSlotFromHome(work),
  });
}

/**
 * A direct operation waiting on the person: the Home's question and where it acts, the agent's
 * own words apart and labelled, the exact calls behind one tap, and two answers.
 */
export function OperationRequestPanel({
  disabled,
  request,
  view,
}: {
  readonly disabled: boolean;
  readonly request: RequestView;
  readonly view: OperationRequestView;
}) {
  const { hostClient } = useShell();
  const [showCalls, setShowCalls] = useState(false);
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
  const respond = (value: string) => {
    if (!view.answers || disabled || answer.running) return;
    void answer.run({ kind: "form", answers: { [view.answers.fieldId]: [value] } });
  };
  return (
    <fieldset
      aria-label={isolatedPlainSentence(view.listTitleParts)}
      className="action-panel operation-request"
      data-request-id={request.id}
      disabled={disabled}
    >
      <div className="operation-request__by">
        <AgentMark identity={view.agent} />
        <strong>
          <SentenceText parts={[connectedAgentNamePart(view.agent)]} quoteNames />
        </strong>
      </div>
      <p className="action-panel__title">{view.question}</p>
      {(view.context ?? view.summary) ? (
        <p className="operation-request__summary">
          {view.contextParts ? (
            <SentenceText parts={view.contextParts} quoteNames={false} />
          ) : (
            view.summary
          )}
        </p>
      ) : null}
      {view.agentWords ? (
        <blockquote className="operation-request__says">
          <span className="operation-request__says-label">
            <SentenceText parts={view.agentWords.labelParts} />
          </span>
          <span className="operation-request__says-text">{view.agentWords.text}</span>
        </blockquote>
      ) : null}
      {view.calls ? (
        <div className="operation-request__calls">
          <button
            aria-expanded={showCalls}
            className="link-button"
            onClick={() => setShowCalls(!showCalls)}
            type="button"
          >
            {showCalls ? view.calls.hide : view.calls.show}
          </button>
          {showCalls ? <pre className="operation-request__code">{view.calls.text}</pre> : null}
        </div>
      ) : null}
      {view.answers ? (
        <>
          <div className="operation-request__answers">
            <button
              className="btn"
              disabled={answer.running}
              onClick={() => respond(view.answers!.deny.value)}
              type="button"
            >
              {view.answers.deny.label}
            </button>
            <button
              className="btn btn--primary"
              disabled={answer.running}
              onClick={() => respond(view.answers!.allow.value)}
              type="button"
            >
              {view.answers.allow.label}
            </button>
          </div>
          <p className="operation-request__after">
            <SentenceText parts={view.afterParts} />
          </p>
        </>
      ) : (
        <p className="operation-request__settled" role="status">
          {view.settledParts ? <SentenceText parts={view.settledParts} /> : null}
        </p>
      )}
      {answer.line ? <ActionLine line={answer.line} wrap /> : null}
    </fieldset>
  );
}
