import { RequestExtrasSlot } from "./request-extras.js";
import {
  connectedAgentNamePart,
  isolatedPlainSentence,
  mutationIdempotencyKey,
  agentActionParts,
  operationRequestView,
  requestAgentId,
  requestDecision,
  type OperationRequestView,
  type RequestView,
  type NamedAgent,
  type WorkStepState,
  type WorkTraceStep,
  type WorkTraceStretch,
  type SentencePart,
  type WorkTraceRun,
  workStepReason,
} from "@opensteer/client/host";
import { useConnectedAgents } from "@opensteer/client/react";
import type { Request } from "@opensteer/core";
import { useWebAnswer, type ReviewedAnswer } from "./answer-place.js";
import { useState } from "react";
import { ActionLine } from "./action-line.js";
import { TraceLine } from "./trace.js";
import { useShell } from "./app-shell.js";
import { Icon, type IconName } from "./icon.js";
import { SentenceText } from "../ui/address-text.js";
import { AgentMark } from "./settings/agent-mark.js";
import { requestAnswer, useAction } from "./use-action.js";

/** Stop, Resume or Watch, naming the agent, and told apart from a namesake. */
export function agentActionLabel(
  key: "work.stop" | "work.resume" | "work.watch",
  agent: NamedAgent,
  distinction?: string,
) {
  return isolatedPlainSentence(agentActionParts(key, agent, distinction));
}

export function TaskOriginLine({ parts }: { readonly parts: readonly SentencePart[] | undefined }) {
  return parts ? (
    <span className="side-task__origin">
      <SentenceText parts={parts} />
    </span>
  ) : null;
}

/** Where a stretch of its work happened, then its steps in order under it. */
export function TraceStretch({ stretch }: { readonly stretch: WorkTraceStretch }) {
  return (
    <div className="work-trace__stretch">
      <TraceLine
        className="work-trace__place"
        icon={<Icon name={stretch.place.icon} />}
        label={<SentenceText parts={stretch.place.parts} quoteNames={false} />}
        duration={<time dateTime={stretch.steps[0]!.startedAt}>{stretch.time}</time>}
        wrap
      />
      <div className="work-trace__steps">
        {stretch.runs.map((run) => (
          <StepRun key={run.key} run={run} />
        ))}
      </div>
    </div>
  );
}

function StepRun({ run }: { readonly run: WorkTraceRun }) {
  const [open, setOpen] = useState(false);
  const { summary, steps } = run;
  return (
    <>
      {summary ? (
        <TraceLine
          className="work-trace__summary"
          icon={<Icon name="list" />}
          label={
            <>
              {summary.completed}
              {summary.completed && summary.failed ? " " : null}
              {summary.failed ? <span className="trace-line__failed">{summary.failed}</span> : null}
            </>
          }
          onToggle={() => setOpen(!open)}
          open={open}
          wrap
        />
      ) : null}
      {!summary || open ? steps.map((step) => <WorkStep key={step.id} step={step} />) : null}
    </>
  );
}

/** How a step went, in its icon slot: an agent's steps read as a sequence of outcomes. */
function stepMark(state: WorkStepState): IconName {
  switch (state) {
    case "failed":
      return "alert-circle";
    case "refused":
    case "unknown":
      return "stop";
    // Waiting on the person's Allow is not yet approved: it reads as under way.
    case "asking":
    case "active":
      return "dot";
    case "done":
      return "check";
  }
}

function WorkStep({ step }: { readonly step: WorkTraceStep }) {
  const reason = workStepReason(step);
  const { head } = step;
  return (
    <TraceLine
      className={`work-step work-step--${step.state}`}
      detail={head.detail}
      detailKind={head.detailKind}
      wrap
      icon={<Icon name={stepMark(step.state)} />}
      label={head.label}
      live={step.state === "active"}
    >
      {reason ? (
        <p className="work-step__why">
          <SentenceText parts={reason} quoteNames={false} />
        </p>
      ) : null}
    </TraceLine>
  );
}

/**
 * The Request a connected agent's direct operation opened, or null for any other Request. The
 * agent is named from the connections list, read only for such a Request.
 */
export function useOperationRequest(
  request: Pick<
    Request,
    | "id"
    | "status"
    | "presentation"
    | "response"
    | "agentOperation"
    | "originatingThreadId"
    | "originatingConnectionId"
  >,
): OperationRequestView | null {
  const { hostClient } = useShell();
  const connectionId = requestAgentId(request);
  const { connections } = useConnectedAgents(connectionId === null ? null : hostClient);
  if (connectionId === null) return null;
  return operationRequestView({
    request,
    connection: connections?.find(({ id }) => id === connectionId) ?? null,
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
  const delay = useWebAnswer(request);
  const [showCalls, setShowCalls] = useState(false);
  const answer = useAction(
    hostClient,
    {
      ...requestAnswer,
      execute: ({ response, reviewed }: ReviewedAnswer) =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`request:${request.id}`),
          ...requestDecision(reviewed),
          response,
          type: "request.respond",
        }),
    },
    `request:${request.id}`,
  );
  const respond = (value: string) => {
    const reviewed = delay.read();
    if (!reviewed || !view.answers || disabled || answer.running) return;
    void answer.run({
      response: { kind: "form", answers: { [view.answers.fieldId]: [value] } },
      reviewed,
    });
  };
  return (
    <fieldset
      aria-label={isolatedPlainSentence(view.listTitleParts)}
      className="action-panel operation-request"
      data-request-id={request.id}
      disabled={disabled}
    >
      <div className="operation-request__by">
        <AgentMark identity={view.agent} size={16} />
        <strong>
          <SentenceText parts={[connectedAgentNamePart(view.agent)]} quoteNames />
        </strong>
        <RequestExtrasSlot />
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
          <div {...delay.bind} className="operation-request__answers">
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
