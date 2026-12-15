import { deviceRoute } from "./devices/device-routes.js";
import { useHereId } from "./computers/here.js";
import { RequestExtrasSlot } from "./request-extras.js";
import { ConnectChrome } from "./chrome/connect-chrome.js";
import { useShellChromeEnvironment } from "./chrome/use-shell-chrome-environment.js";
import { WebhookSetup } from "./plugins/plugin-page.js";
import { PluginConnectDialog } from "./plugins/plugin-connect.js";
import {
  chatLinkAction,
  commandApproval,
  commandApprovalRefusal,
  commandApproveArmMs,
  commandDecline,
  commandDoneMyself,
  commandRequestView,
  commandRequestWords,
  mutationIdempotencyKey,
  requestedSignIn,
  type CommandRequestView,
  type PersonalCommandAction,
  type RequestView,
} from "@opensteer/client/host";
import type { CommandRequestOutcome } from "@opensteer/core";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { ActionLine } from "./action-line.js";
import { useShell } from "./app-shell.js";
import { InterfaceRequestAction } from "./settings/sections/interface.js";
import { Refusal, requestAnswer, useAction } from "./use-action.js";

const approveAction = {
  label: "approve it",
  done: "approved",
  happened: "your approval was sent",
} as const;

/** Where each screen that performs a command is, in this app. */
const screenPaths: Readonly<Record<string, string>> = {
  "account-link": "/settings/account",
  "add-device": "/settings/devices",
  "ai-engines": "/settings/ai",
  automation: "/automations",
  "browser-profiles": "/settings/sign-ins/browsers",
  chrome: "/settings/sign-ins/chrome",
  "connected-agent": "/settings/external-agents",
  "device-access": "/settings/devices",
  "device-apps": "/settings/devices",
  "general-settings": "/settings/general",
  messaging: "/settings/messaging",
  plugin: "/settings/plugins",
  "remote-access": "/settings/devices",
};

/**
 * What an agent proposed, all of it: the Home's sentence, who asked, every argument of the
 * command whole with what the Home knows beside it, the agent's words kept as its own, then
 * Approve or Decline. The sentence and the buttons stay in view while everything else scrolls
 * inside the card. Approve waits until the arguments were seen to their end and for a moment
 * after this revision of the card appears, so a click meant for something else never approves
 * it; a new revision starts at its top, unarmed. After Approve it says what the command came to.
 */
export function CommandRequestPanel({
  disabled,
  request,
  view,
}: {
  readonly disabled: boolean;
  readonly request: RequestView;
  readonly view: CommandRequestView;
}) {
  const { hostClient, snapshot, placements, openHarnessAuthentication } = useShell();
  const hereId = useHereId();
  const navigate = useNavigate();
  const identity = view.identity;
  const notesId = useId();
  // Every local fact of the card is this revision's own: a new one reads none of the last.
  const [result, setResult] = useState<{
    readonly identity: string;
    readonly outcome: CommandRequestOutcome;
  } | null>(null);
  const [armedFor, setArmedFor] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setArmedFor(identity), commandApproveArmMs);
    return () => clearTimeout(timer);
  }, [identity]);
  const armed = armedFor === identity;
  const scroller = useRef<HTMLDivElement>(null);
  const [seenFor, setSeenFor] = useState<string | null>(null);
  const check = useCallback(() => {
    const list = scroller.current;
    if (list && list.scrollTop + list.clientHeight >= list.scrollHeight - 2) setSeenFor(identity);
  }, [identity]);
  useLayoutEffect(() => {
    // A new revision starts at its top; one short enough to show whole is seen at once.
    if (scroller.current) scroller.current.scrollTop = 0;
    check();
  }, [identity, check]);
  const seenEnd = seenFor === identity;
  const approve = useAction(
    hostClient,
    {
      ...approveAction,
      execute: async () => {
        try {
          const answered = (await hostClient.dispatch(commandApproval(request))) as {
            readonly outcome?: CommandRequestOutcome;
          };
          if (answered.outcome) setResult({ identity, outcome: answered.outcome });
          return answered;
        } catch (error) {
          // The Home's reason, where it says one: changed since it was read, or no longer asked.
          const refused = commandApprovalRefusal(error);
          if (refused) throw new Refusal(refused.words);
          throw error;
        }
      },
    },
    `command-approve:${identity}`,
  );
  const answer = useAction(
    hostClient,
    {
      ...requestAnswer,
      execute: (done: boolean) =>
        hostClient.dispatch(
          (done ? commandDoneMyself : commandDecline)(
            request,
            mutationIdempotencyKey(`request:${request.id}`),
          ),
        ),
    },
    `request:${request.id}`,
  );
  // What the approval came to, as soon as the Home answers it, before the Request is read again.
  const shown =
    result?.identity === identity
      ? commandRequestView({
          ...request,
          status: "fulfilled",
          command: { ...request.command!, outcome: result.outcome },
        })!
      : view;
  const busy = disabled || approve.running || answer.running;
  const ready = armed && seenEnd;
  const screen = shown.personOnly?.screen;
  const action = shown.personOnly?.action;
  const addMac =
    action?.type === "iphone.screen.attach"
      ? { driverRunnerId: action.driverRunnerId, deviceId: action.target.deviceId }
      : null;
  const signIn =
    action?.type === "harness.authentication.begin" ? requestedSignIn(placements, action) : null;
  const triggerId = (request.command?.command as { readonly triggerId?: unknown } | undefined)
    ?.triggerId;
  const screenPath =
    screen?.id === "automation-secrets" && typeof triggerId === "string"
      ? `/automations/${encodeURIComponent(triggerId)}#secrets`
      : screen
        ? screenPaths[screen.id]
        : undefined;
  return (
    <fieldset
      aria-label={shown.sentence}
      className="action-panel operation-request command-request"
      data-request-id={request.id}
      disabled={disabled}
    >
      <div className="action-panel__head">
        <p className="action-panel__title">{shown.sentence}</p>
        <RequestExtrasSlot />
      </div>
      <p className="operation-request__summary">
        {shown.asked ? `${shown.askedBy} · ${shown.asked}` : shown.askedBy}
      </p>
      <div
        className="command-request__scroll"
        onScroll={check}
        ref={scroller}
        role="region"
        aria-label={shown.rowsHeading}
        tabIndex={0}
      >
        {shown.gives ? <p className="command-request__gives">{shown.gives}</p> : null}
        {shown.personOnly ? (
          <p className="command-request__gives">
            {commandRequestWords.needs}: {shown.personOnly.needs}
          </p>
        ) : null}
        {shown.agentWords ? (
          <blockquote className="operation-request__says">
            <span className="operation-request__says-label">{shown.agentWords.label}</span>
            <span className="operation-request__says-text">{shown.agentWords.text}</span>
          </blockquote>
        ) : null}
        <p className="command-request__heading">{shown.rowsHeading}</p>
        <dl className="command-request__rows">
          {shown.rows.map((row, index) => (
            <div
              className="command-request__row"
              data-depth={row.depth}
              data-path={row.path}
              key={`${index}:${row.path}`}
              style={{ paddingInlineStart: `${row.depth * 12}px` }}
            >
              <dt className="command-request__label">{row.label}</dt>
              {row.value === null ? null : (
                <dd className="command-request__value">
                  <span className="command-request__proposed">{row.value}</span>
                  {row.meaning ? (
                    <span className="command-request__name">{row.meaning}</span>
                  ) : null}
                  {row.name ? <span className="command-request__name">{row.name}</span> : null}
                </dd>
              )}
              {row.current === null ? null : (
                <dd className="command-request__current">
                  <span className="command-request__now">{commandRequestWords.now}</span>
                  <span className="command-request__proposed">{row.current}</span>
                </dd>
              )}
            </div>
          ))}
        </dl>
      </div>
      {shown.approve && !seenEnd ? (
        <p className="command-request__more" id={`${notesId}-more`}>
          {commandRequestWords.more}
        </p>
      ) : null}
      {shown.approve && !armed ? (
        <p className="command-request__more" id={`${notesId}-arming`}>
          {commandRequestWords.arming}
        </p>
      ) : null}
      <p
        className="operation-request__after"
        role={shown.approve || shown.doneMyself ? undefined : "status"}
      >
        {shown.line}
      </p>
      {shown.next ? <p className="command-request__next">{shown.next}</p> : null}
      {shown.decline ? (
        <div className="operation-request__answers">
          {action?.type === "harness.authentication.begin" ? (
            signIn && openHarnessAuthentication ? (
              <button
                className="btn btn--primary"
                disabled={busy}
                type="button"
                onClick={() =>
                  openHarnessAuthentication(signIn.placement, { request: signIn.request })
                }
              >
                {signIn.label}
              </button>
            ) : (
              <p role="status">
                Sign-in is unavailable for this account here. Check the account in AI settings.
              </p>
            )
          ) : null}
          {action?.type === "ui.activate" ? (
            <InterfaceRequestAction key={identity} goal={action} disabled={busy} />
          ) : null}
          {action?.type === "browser.source.pair" ? (
            <ChromeAction key={identity} goal={action} disabled={busy} />
          ) : null}
          {action?.type === "plugins.account.link" ||
          action?.type === "plugins.webhook.setup.complete" ? (
            <PluginAction key={identity} goal={action} disabled={busy} />
          ) : null}
          {action?.type === "channel.me.link" ? (
            <ChatAction key={identity} goal={action} disabled={busy} />
          ) : null}
          {addMac && hereId === addMac.driverRunnerId && hostClient.iphoneSetup ? (
            <button
              className="btn btn--primary"
              disabled={busy}
              type="button"
              onClick={() =>
                void navigate(deviceRoute(addMac.deviceId), {
                  state: { addIphoneMac: { ...addMac, deploymentId: snapshot.deploymentId } },
                })
              }
            >
              Add this Mac
            </button>
          ) : null}
          {screen && screenPath ? (
            <button className="btn" onClick={() => void navigate(screenPath)} type="button">
              {`Open ${screen.label}`}
            </button>
          ) : null}
          <button
            className="btn"
            disabled={busy}
            onClick={() => void answer.run(false)}
            type="button"
          >
            {shown.decline.label}
          </button>
          {shown.doneMyself ? (
            <button
              className="btn"
              disabled={busy}
              onClick={() => void answer.run(true)}
              type="button"
            >
              {shown.doneMyself.label}
            </button>
          ) : null}
          {shown.approve ? (
            <button
              aria-describedby={
                [!seenEnd ? `${notesId}-more` : null, !armed ? `${notesId}-arming` : null]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
              className="btn btn--primary"
              disabled={busy || !ready}
              onClick={() => {
                if (ready) void approve.run();
              }}
              type="button"
            >
              {shown.approve.label}
            </button>
          ) : null}
        </div>
      ) : null}
      {approve.line ? <ActionLine line={approve.line} wrap /> : null}
      {answer.line ? <ActionLine line={answer.line} wrap /> : null}
    </fieldset>
  );
}

interface ActionProps<Type extends PersonalCommandAction["type"]> {
  readonly goal: Extract<PersonalCommandAction, { type: Type }>;
  readonly disabled: boolean;
}

function PluginAction({
  goal,
  disabled,
}: ActionProps<"plugins.account.link" | "plugins.webhook.setup.complete">) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <>
      <button
        className="btn btn--primary"
        type="button"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {goal.type === "plugins.account.link" ? "Connect account" : "Set up webhook"}
      </button>
      {open &&
        (goal.type === "plugins.account.link" ? (
          <PluginConnectDialog
            target={{ pluginId: goal.pluginId, requirement: goal.requirement, scope: goal.scope }}
            onClose={close}
            onLinked={close}
          />
        ) : (
          <WebhookSetup pluginId={goal.pluginId} webhookId={goal.webhookId} onClose={close} />
        ))}
    </>
  );
}

function ChromeAction({ goal, disabled }: ActionProps<"browser.source.pair">) {
  const { hostClient } = useShell();
  const environment = useShellChromeEnvironment();
  const [open, setOpen] = useState(false);
  return open ? (
    <ConnectChrome
      requestOwned
      compact
      client={hostClient}
      environment={environment}
      replaceSourceId={goal.replaceSourceId ?? null}
    />
  ) : (
    <button
      className="btn btn--primary"
      type="button"
      disabled={disabled}
      onClick={() => setOpen(true)}
    >
      {goal.replaceSourceId ? "Reconnect Chrome" : "Pair Chrome"}
    </button>
  );
}

function ChatAction({ goal, disabled }: ActionProps<"channel.me.link">) {
  const { hostClient } = useShell();
  const [code, setCode] = useState("");
  const action = useAction(
    hostClient,
    chatLinkAction(hostClient, goal, setCode),
    `chat-link:${goal.accountId}`,
  );
  return (
    <>
      {code ? <p role="status">{code}</p> : null}
      <button
        className="btn btn--primary"
        type="button"
        disabled={disabled || action.running}
        onClick={() => void action.run(undefined)}
      >
        {code ? "Get a new code" : "Get code"}
      </button>
      {action.line ? <ActionLine line={action.line} wrap /> : null}
    </>
  );
}
