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
  workWords,
} from "@opensteer/client/host";
import { useConnectedAgents } from "@opensteer/client/react";
import { type Request, type RequestResponse } from "@opensteer/core";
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
      />
      {stretch.steps.map((step) => (
        <WorkStep key={step.id} step={step} />
      ))}
    </div>
  );
}

/** A step that did not go as asked says why on the line under it, not squeezed beside it. */
const saysWhyBelow: ReadonlySet<WorkStepState> = new Set(["failed", "refused", "unknown"]);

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
  const below = saysWhyBelow.has(step.state) && step.detailParts !== null;
  const times = step.count > 1 ? workWords("op.times", { count: step.count }) : "";
  const head = below ? { ...step.head, detail: times } : step.head;
  return (
    <TraceLine
      className={`work-step work-step--${step.state}`}
      detail={head.detail}
      detailKind={head.detailKind}
      failed={step.state === "failed"}
      icon={<Icon name={stepMark(step.state)} />}
      label={head.label}
      live={step.state === "active"}
    >
      {below ? (
        <p className="work-step__why">
          {step.explanation ?? <SentenceText parts={step.detailParts!} quoteNames={false} />}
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
