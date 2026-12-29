import { RequestExtrasSlot } from "./request-extras.js";
import {
  connectedAgentDistinctions,
  isolatedPlainSentence,
  mutationIdempotencyKey,
  agentActionParts,
  operationRequestView,
  requestAgentId,
  requestDecision,
  type OperationRequestView,
  type RequestView,
  type NamedAgent,
  type HostClient,
  agentClockTime,
  type WorkTraceStep,
  type WorkTraceStretch,
  type SentencePart,
} from "@opensteer/client/host";
import { useConnectedAgents, useOperationCalls } from "@opensteer/client/react";
import type { Request } from "@opensteer/core";
import { useWebAnswer, type ReviewedAnswer } from "./answer-place.js";
import { useState } from "react";
import { ActionLine } from "./action-line.js";
import { TraceLine } from "./trace.js";
import { useShell } from "./app-shell.js";
import { Icon } from "./icon.js";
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

interface HistorySource {
  readonly client: HostClient;
  readonly connectionId: string;
}

export function TraceStretch({
  stretch,
  ...source
}: HistorySource & { readonly stretch: WorkTraceStretch }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="work-trace__stretch">
      <TraceLine
        className="work-trace__place"
        icon={<Icon name={stretch.place.icon} />}
        label={<SentenceText parts={stretch.place.parts} quoteNames={false} />}
        detail={stretch.reason && <SentenceText parts={stretch.reason} />}
        live={stretch.live}
        duration={
          <>
            {stretch.status && (
              <span
                className={`work-trace__status${stretch.alert ? " work-trace__status--alert" : ""}`}
              >
                {stretch.status}
              </span>
            )}
            {stretch.now ? (
              <span className="work-trace__now">{stretch.now}</span>
            ) : (
              !stretch.status && <time dateTime={stretch.steps[0]!.startedAt}>{stretch.time}</time>
            )}
          </>
        }
        open={open}
        onToggle={() => setOpen(!open)}
      />
      {open && (
        <div className="work-trace__steps">
          {stretch.steps.map((step) => (
            <WorkStep key={step.id} {...source} step={step} />
          ))}
        </div>
      )}
    </div>
  );
}

function WorkStep({
  client,
  connectionId,
  step,
}: HistorySource & { readonly step: WorkTraceStep }) {
  const calls = useOperationCalls(client, connectionId, step.callsId);
  return (
    <div className={`work-step work-step--${step.state}`}>
      <time dateTime={step.startedAt}>{agentClockTime(step.startedAt)}</time>{" "}
      <SentenceText parts={step.headlineParts} quoteNames={false} />
      {step.reason && (
        <blockquote>
          <SentenceText parts={step.reason} />
        </blockquote>
      )}
      {step.detailParts && (
        <p className="work-step__why">
          <SentenceText parts={step.detailParts} quoteNames={false} />
        </p>
      )}
      {calls && <pre className="operation-request__code">{calls}</pre>}
    </div>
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
    distinction: connectionId
      ? connectedAgentDistinctions(connections ?? []).get(connectionId)
      : undefined,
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
          <SentenceText parts={view.by} quoteNames />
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
