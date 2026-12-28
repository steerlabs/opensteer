import { useWebAnswer, type ReviewedAnswer } from "../answer-place.js";
import { memo, useState } from "react";
import ReactMarkdown from "react-markdown";
import type { Request, RequestResponse } from "@opensteer/core";
import {
  pluginAuthorText,
  pluginConsentLines,
  pluginInputApprovalField,
  pluginInputContent,
  pluginRequestResponses,
  pluginRequestView,
  respondToPluginRequest,
  type PluginRequestView,
} from "@opensteer/client/plugins";
import { agentAskAnswers, requestStillPending } from "@opensteer/client/host";
import { ActionLine } from "../action-line.js";
import { requestAnswer, useAction } from "../use-action.js";
import { ActionNote } from "../action-rows.js";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { ConnectFact } from "./plugin-connect.js";
import { PluginFormFields } from "./plugin-form-fields.js";

/**
 * The card for `plugin.account`, `plugin.approval` and `plugin.input`, under
 * the task that asked. Answers go through the ordinary Request reply; an
 * account is answered by linking one.
 */
export function ThreadPluginAction({
  disabled,
  request,
}: {
  readonly disabled: boolean;
  readonly request: Request;
}) {
  const view = pluginRequestView(request);
  const message =
    request.kind === "plugin.input" && request.presentation.detail ? (
      <ElicitationMessage text={request.presentation.detail} />
    ) : null;
  if (!view)
    return (
      <>
        {message}
        <ActionNote>This Request needs a newer Opensteer to answer.</ActionNote>
      </>
    );
  return (
    <>
      {message}
      <p className="plugin-request__who">
        <Icon name="puzzle" />
        {view.plugin.name} · {pluginAuthorText(view.plugin.author)}
      </p>
      {view.kind === "account" ? (
        <AccountAction disabled={disabled} request={request} view={view} />
      ) : view.kind === "approval" ? (
        <ApprovalAction disabled={disabled} request={request} view={view} />
      ) : (
        <InputAction disabled={disabled} request={request} view={view} />
      )}
    </>
  );
}

const ElicitationMessage = memo(function ElicitationMessage({ text }: { readonly text: string }) {
  return (
    <div className="plugin-elicitation-message">
      <ReactMarkdown
        allowedElements={["p", "strong", "em", "code", "ul", "ol", "li", "br"]}
        skipHtml
        unwrapDisallowed
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

function useRespond(request: Request) {
  const delay = useWebAnswer(request);
  const { hostClient } = useShell();
  const [pending, setPending] = useState<string | null>(null);
  const action = useAction(
    hostClient,
    {
      ...requestAnswer,
      execute: async ({ response, reviewed }: ReviewedAnswer) => {
        await respondToPluginRequest(hostClient, reviewed, response);
      },
      reconcile: async () =>
        (await requestStillPending(hostClient, request))
          ? null
          : { kind: "confirmed", value: undefined },
    },
    request.id,
  );
  const respond = (key: string, response: RequestResponse) => {
    const reviewed = delay.read();
    if (!reviewed || pending) return;
    setPending(key);
    void action.run({ response, reviewed }).finally(() => setPending(null));
  };
  return {
    pending,
    respond,
    bind: delay.bind,
    line: action.line ? <ActionLine line={action.line} wrap /> : null,
  };
}

function AccountAction({
  disabled,
  request,
  view,
}: {
  readonly disabled: boolean;
  readonly request: Request;
  readonly view: Extract<PluginRequestView, { kind: "account" }>;
}) {
  const { openPluginConnect } = useShell();
  const { pending, respond, line, bind } = useRespond(request);
  return (
    <>
      <ul className="connect-window__facts connect-window__facts--card">
        {pluginConsentLines({ consent: view.consent, author: view.plugin.author })
          // Who wrote it is over this list, and Connect opens the window that says the rest.
          .filter(({ key }) => key === "credential")
          .map((fact) => (
            <ConnectFact fact={fact} key={fact.key} />
          ))}
      </ul>
      <div {...bind} className="action-buttons">
        <button
          className="btn btn--ghost"
          disabled={disabled || pending !== null}
          onClick={() => respond("decline", pluginRequestResponses.accountDeclined)}
          type="button"
        >
          {pending ? agentAskAnswers.notNowBusy : agentAskAnswers.notNow}
        </button>
        <button
          className="btn btn--primary"
          disabled={disabled || pending !== null}
          onClick={() => openPluginConnect({ target: view.target })}
          type="button"
        >
          Connect
        </button>
      </div>
      {line}
    </>
  );
}

function ApprovalAction({
  disabled,
  request,
  view,
}: {
  readonly disabled: boolean;
  readonly request: Request;
  readonly view: Extract<PluginRequestView, { kind: "approval" }>;
}) {
  const { pending, respond, line, bind } = useRespond(request);
  return (
    <>
      <p className="plugin-request__tool">
        Runs <code>{view.tool}</code> with exactly:
      </p>
      <pre className="plugin-arguments" tabIndex={0}>
        {view.argumentsText}
      </pre>
      <div {...bind} className="action-buttons">
        <button
          className="btn btn--ghost"
          disabled={disabled || pending !== null}
          onClick={() => respond("decline", pluginRequestResponses.decline)}
          type="button"
        >
          {pending === "decline" ? agentAskAnswers.notNowBusy : agentAskAnswers.notNow}
        </button>
        <button
          className="btn btn--primary"
          disabled={disabled || pending !== null}
          onClick={() => respond("approve", pluginRequestResponses.approve)}
          type="button"
        >
          {pending === "approve" ? agentAskAnswers.allowing : agentAskAnswers.allow}
        </button>
      </div>
      {line}
    </>
  );
}

function InputAction({
  disabled,
  request,
  view,
}: {
  readonly disabled: boolean;
  readonly request: Request;
  readonly view: Extract<PluginRequestView, { kind: "input" }>;
}) {
  const { pending, respond, line, bind } = useRespond(request);
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const content = pluginInputContent(view.form, answers);
  const decision = pluginInputApprovalField(view.form);
  return (
    <>
      <ActionNote>
        {decision
          ? "Your choice is sent to the MCP server."
          : "Only this plugin receives your answer. Opensteer doesn’t pass it to the agent."}
      </ActionNote>
      {view.argumentsText === undefined ? null : (
        <pre className="plugin-arguments" tabIndex={0}>
          {view.argumentsText}
        </pre>
      )}
      {decision ? (
        <>
          <p className="plugin-request__tool">{decision.prompt}</p>
          {decision.description ? <ElicitationMessage text={decision.description} /> : null}
        </>
      ) : (
        <PluginFormFields
          answers={answers}
          disabled={disabled || pending !== null}
          form={view.form}
          onChange={setAnswers}
        />
      )}
      <div {...bind} className="action-buttons">
        <button
          className="btn btn--ghost"
          disabled={disabled || pending !== null}
          onClick={() => respond("cancel", pluginRequestResponses.inputCancelled)}
          type="button"
        >
          {pending === "cancel" ? "Cancelling…" : "Cancel"}
        </button>
        {decision ? (
          decision.choices.map(({ value, label }) => (
            <button
              className={value === "ALLOW_ONCE" ? "btn btn--primary" : "btn btn--ghost"}
              disabled={disabled || pending !== null}
              key={value}
              onClick={() => respond(value, pluginRequestResponses.input({ [decision.id]: value }))}
              type="button"
            >
              {pending === value ? `${label}…` : label}
            </button>
          ))
        ) : (
          <button
            className="btn btn--primary"
            disabled={disabled || pending !== null || "problem" in content}
            onClick={() =>
              "content" in content && respond("send", pluginRequestResponses.input(content.content))
            }
            title={"problem" in content ? content.problem : undefined}
            type="button"
          >
            {pending === "send" ? "Sending…" : "Send"}
          </button>
        )}
      </div>
      {line}
    </>
  );
}
