import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  accessTokenIdempotencyKey,
  accessTokenSetup,
  addMcpCommand,
  agentBrowserOptions,
  agentHomeName,
  agentSentence,
  agentSignInRow,
  agentWords,
  arrivedConnection,
  arrivedSignIn,
  attemptAgentName,
  connectAddress,
  connectAgent,
  connectBlocked,
  connectionAccessModeOptions,
  connectionModeDescriptions,
  connectTiles,
  createAccessToken,
  createDedicatedProfile,
  expectAgentConnection,
  genericConnectAddress,
  grantDevices,
  grantFromDraft,
  grantSummaryParts,
  moreAgents,
  quietAttempt,
  remoteAccessFailureMessage,
  requestPersonalRemoteAccess,
  setupCard,
  setupPrompt,
  tokenConnectAddress,
  tryItPrompt,
  type AgentGrantDraft,
  type ConnectAgent,
  type ConnectAgentId,
  type ExternalAgentsReach,
  type HostClient,
  type SetupCard,
} from "@opensteer/client/host";
import { useConnectionAttempts, type RemoteAccessController } from "@opensteer/client/react";
import type { ThreadAccessMode } from "@opensteer/core";
import type { AgentConnection, AgentConnectionPendingSignIn } from "@opensteer/protocol";
import { useShell } from "../../app-shell.js";
import { AgentLogo } from "../../agent-logo.js";
import { CopyBlock } from "../../copy-block.js";
import { Dialog } from "../../dialog.js";
import { ExternalLink } from "../../external-link.js";
import { Icon } from "../../icon.js";
import { AgentConsent } from "../../mcp-authorization.js";
import { SentenceText } from "../../../ui/address-text.js";
import { AgentGrantEditor } from "../agent-grant-editor.js";
import { SettingsError } from "../primitives.js";

export type ConnectTab = "agent" | "prompt" | "command" | "url" | "token";
const tabs: readonly ConnectTab[] = ["agent", "prompt", "command", "url", "token"];

/** Where the Agent tab is: its tiles, the agents behind Other, or one agent's setup card. */
type Picked = null | "more" | ConnectAgentId;

/**
 * Connect an agent, in one dialog: pick how (an agent's own setup, a prompt, a command, the
 * address, or an access token), and watch it arrive. The first action of a setup card tells the
 * Home that agent's sign-in is expected; that sign-in then opens its consent right here, and
 * the dialog ends on the agent connected. Nothing here offers an address while Remote access
 * isn't live, since a dead one would only fail later.
 */
export function ConnectAgentDialog({
  client,
  connections,
  initialAgent,
  onClose,
  reach,
  remoteAccess,
  repairRunning,
  signIns,
}: {
  readonly client: HostClient;
  readonly connections: readonly AgentConnection[] | null;
  /** A tile chosen before the dialog opened (the hero's, or `?connect=`). */
  readonly initialAgent: string | null;
  readonly onClose: () => void;
  readonly reach: ExternalAgentsReach;
  readonly remoteAccess: RemoteAccessController;
  /** A Try again the Home admitted is still being carried out (`remoteRepairRunning`). */
  readonly repairRunning: boolean;
  readonly signIns: readonly AgentConnectionPendingSignIn[] | null;
}) {
  const tabsId = useId();
  const [openedAt] = useState(() => new Date());
  const [tab, setTab] = useState<ConnectTab>("agent");
  const [picked, setPicked] = useState<Picked>(() => {
    if (initialAgent === "more") return "more";
    const agent = initialAgent ? connectAgent(initialAgent) : null;
    return agent ? (agent.id as ConnectAgentId) : null;
  });
  // Something was copied or opened: from then on the dialog watches for the agent.
  const [asked, setAsked] = useState(false);
  const [review, setReview] = useState<string | null>(null);
  const [consented, setConsented] = useState<string | null>(null);
  // The token being written: held by the dialog, so switching tabs neither loses nor reopens it.
  const [tokenForm, setTokenForm] = useState<TokenForm>(emptyTokenForm);
  const [tokenError, setTokenError] = useState<string | null>(null);
  // The token made here, shown once: held by the dialog, so nothing but Done or closing loses it.
  const [made, setMade] = useState<MadeToken | null>(null);
  const madeRef = useRef<MadeToken | null>(null);
  // A token is being made: its answer is shown once, so the dialog stays to receive it, and no
  // other create starts (nor does its form change) until that answer settles.
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  // One key per token the person is making: a retry, even after switching tabs, returns the same.
  const tokenKey = useRef<string | null>(null);
  // The browser profile a token's grant made, kept so a retry doesn't make another.
  const createdProfile = useRef<string | null>(null);
  // An answer arriving after the dialog closed has nowhere to go.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  // The connections and sign-ins there when it opened: one not among them arrived since.
  const baseline = useRef<Set<string> | null>(null);
  if (baseline.current === null && connections)
    baseline.current = new Set(connections.map(({ id }) => id));
  const waitingBefore = useRef<ReadonlySet<string> | null>(null);
  if (waitingBefore.current === null && signIns)
    waitingBefore.current = new Set(signIns.map(({ requestId }) => requestId));
  const arrivedRow = arrivedConnection(connections, baseline.current);
  const connected =
    (consented !== null ? connections?.find(({ id }) => id === consented) : null) ?? arrivedRow;
  const arrived = arrivedSignIn(signIns, waitingBefore.current);
  // The sign-in the person just started here opens its consent at once; any other waits to be
  // reviewed, and says so.
  const consentFor =
    review ?? (asked && arrived?.expected && !connected ? arrived.requestId : null);
  const watching = asked && !arrived && !connected && consentFor === null;
  const attempts = useConnectionAttempts(client, watching, openedAt);
  const quiet = watching
    ? quietAttempt({
        attempts,
        openedAt,
        arrived: false,
        now: new Date(),
        selectedAgent: tab === "agent" && picked !== "more" ? picked : null,
      })
    : null;
  const address = genericConnectAddress(reach);
  // A token made here lists a connection too: that is not an agent arriving.
  const done = connected !== null && made === null && tab !== "token" ? connected : null;
  const expect = (card: SetupCard | null, id: string | null) => {
    setAsked(true);
    if (card?.expectsSignIn && id) void expectAgentConnection(client, id).catch(() => undefined);
  };
  const changeToken = (next: TokenForm) => {
    // The token being made is the one asked for: nothing changes it until its answer settles.
    if (creatingRef.current || madeRef.current !== null) return;
    if (next.draft !== tokenForm.draft) createdProfile.current = null;
    tokenKey.current = null;
    setTokenForm(next);
    setTokenError(null);
  };
  const switchToToken = (name: string | null) => {
    if (name !== null && name !== tokenForm.name) changeToken({ ...tokenForm, name });
    setTab("token");
  };
  const tokenAddress = tokenConnectAddress(reach);
  const createToken = async () => {
    const form = tokenForm;
    const address = tokenAddress;
    if (creatingRef.current || madeRef.current !== null || creating || made !== null) return;
    if (!address || !form.name.trim()) return;
    creatingRef.current = true;
    setCreating(true);
    setTokenError(null);
    const idempotencyKey = (tokenKey.current ??= accessTokenIdempotencyKey());
    const newProfile = form.draft.scope === "selected" ? form.draft.newProfile : null;
    try {
      if (newProfile && !createdProfile.current)
        createdProfile.current = await createDedicatedProfile(client, {
          name: form.name,
          homeRunnerId: newProfile.homeRunnerId,
        });
      const created = await createAccessToken(client, {
        idempotencyKey,
        label: form.name,
        accessMode: form.mode,
        grant: grantFromDraft(
          form.draft,
          newProfile ? (createdProfile.current ?? undefined) : undefined,
        ),
      });
      // A late answer never replaces a token already shown, nor reaches a closed dialog.
      if (!open.current || madeRef.current !== null) return;
      baseline.current?.add(created.connection.id);
      madeRef.current = {
        id: created.connection.id,
        label: created.connection.label,
        token: created.token,
        url: address,
      };
      setMade(madeRef.current);
    } catch {
      if (open.current) setTokenError(agentWords("agents.token.failed"));
    } finally {
      creatingRef.current = false;
      if (open.current) setCreating(false);
    }
  };
  const madeConnection =
    made !== null ? (connections?.find(({ id }) => id === made.id) ?? null) : null;
  const madeConnected =
    madeConnection !== null && madeConnection.lastUsedAt !== null ? madeConnection.label : null;
  const body =
    made !== null ? (
      // Until Done, nothing replaces the token: no tab, sign-in or arrival takes its place.
      <TokenReveal connected={madeConnected} token={made.token} url={made.url} />
    ) : consentFor !== null && done === null ? (
      <div className="connect-consent">
        <AgentConsent
          client={client}
          key={consentFor}
          onConnected={(id) => setConsented(id)}
          requestId={consentFor}
          variant="embedded"
        />
      </div>
    ) : done !== null ? (
      <ConnectedDone connection={done} />
    ) : reach.kind === "unavailable" ? (
      <SettingsError message={reach.detail} />
    ) : reach.kind === "off" && reach.thisComputer === null ? (
      <TurnOnPanel remoteAccess={remoteAccess} />
    ) : (
      <>
        <div
          aria-label={agentWords("agents.connect.tabs")}
          className="segmented connect-tabs"
          role="tablist"
        >
          {tabs.map((id) => (
            <button
              aria-controls={`${tabsId}-${id}`}
              aria-label={id === "token" ? agentWords("agents.connect.tab.tokenLabel") : undefined}
              aria-selected={tab === id}
              className="segmented__option"
              id={`${tabsId}-${id}-tab`}
              key={id}
              onClick={() => setTab(id)}
              role="tab"
              type="button"
            >
              {agentWords(`agents.connect.tab.${id}`)}
            </button>
          ))}
        </div>
        <div
          aria-labelledby={`${tabsId}-${tab}-tab`}
          className="connect-panel"
          id={`${tabsId}-${tab}`}
          role="tabpanel"
        >
          {reach.kind === "connecting" ? (
            <Reconnecting client={client} reach={reach} repairRunning={repairRunning} />
          ) : reach.kind === "off" ? (
            <TurnOnBanner remoteAccess={remoteAccess} />
          ) : null}
          {tab === "agent" ? (
            <AgentTab
              onExpect={expect}
              onPick={setPicked}
              onSwitch={() => remoteAccess.act("use-account")}
              onUseToken={() => switchToToken(null)}
              picked={picked}
              reach={reach}
              remoteAccess={remoteAccess}
            />
          ) : tab === "prompt" ? (
            <CopyPanel
              label={agentWords("agents.connect.copyPrompt")}
              lead={agentWords("agents.connect.prompt.lead")}
              onCopy={() => expect(null, null)}
              value={address ? setupPrompt(address) : null}
              wrap
            />
          ) : tab === "command" ? (
            <CopyPanel
              label={agentWords("agents.connect.command")}
              lead={agentWords("agents.connect.command.lead")}
              onCopy={() => expect(null, null)}
              value={address ? addMcpCommand(address) : null}
            />
          ) : tab === "url" ? (
            <>
              <CopyPanel
                label={agentWords("agents.connect.address")}
                onCopy={() => expect(null, null)}
                value={address}
              />
              <p className="settings-footnote">{agentWords("agents.connect.url.lead")}</p>
              {reach.kind !== "loading" && reach.thisComputer && reach.thisComputer !== address ? (
                <ThisMacOnly onCopy={() => expect(null, null)} url={reach.thisComputer} />
              ) : null}
            </>
          ) : (
            <TokenTab
              address={tokenAddress}
              busy={creating}
              client={client}
              error={tokenError}
              form={tokenForm}
              onChange={changeToken}
              onCreate={() => void createToken()}
            />
          )}
          {tab !== "token" ? (
            <ConnectStatus
              arrived={arrived}
              asked={asked}
              onReview={(requestId) => setReview(requestId)}
              onUseToken={() => switchToToken(quiet ? attemptAgentName(quiet) : null)}
              product={
                tab === "agent" && picked && picked !== "more"
                  ? (connectAgent(picked)?.name ?? null)
                  : null
              }
              quiet={quiet ? { name: attemptAgentName(quiet) } : null}
            />
          ) : null}
        </div>
      </>
    );
  return (
    <Dialog
      footer={
        <button
          className={done !== null || made !== null ? "btn btn--primary" : "btn"}
          onClick={onClose}
          type="button"
        >
          {done !== null || made !== null
            ? agentWords("agents.connect.done")
            : agentWords("common.close")}
        </button>
      }
      holdsSecret={made !== null || creating}
      onClose={onClose}
      title={agentWords("agents.connect.title")}
      wide
    >
      <div className="connect-dialog">{body}</div>
    </Dialog>
  );
}

/** Its tiles, the agents behind Other, or the one agent's setup card. */
function AgentTab({
  onExpect,
  onPick,
  onSwitch,
  onUseToken,
  picked,
  reach,
  remoteAccess,
}: {
  readonly onExpect: (card: SetupCard, id: string) => void;
  readonly onPick: (picked: Picked) => void;
  readonly onSwitch: () => void;
  readonly onUseToken: () => void;
  readonly picked: Picked;
  readonly reach: ExternalAgentsReach;
  readonly remoteAccess: RemoteAccessController;
}) {
  if (picked === null || picked === "more")
    return (
      <>
        {picked === "more" ? (
          <BackLink label={agentWords("agents.connect.back")} onBack={() => onPick(null)} />
        ) : null}
        <ul
          aria-label={picked === "more" ? agentWords("agents.connect.more") : undefined}
          className="connect-tiles"
        >
          {(picked === "more" ? moreAgents : connectTiles).map((agent) => (
            <li key={agent.id}>
              <button
                className="connect-tile"
                disabled={reach.kind === "loading"}
                onClick={() => onPick(agent.id as Picked)}
                type="button"
              >
                <span className="connect-tile__logo">
                  <AgentLogo id={agent.id} />
                </span>
                <span className="connect-tile__name">{agent.name}</span>
                {connectBlocked(agent, reach) ? (
                  <Icon className="connect-tile__lock" name="lock" />
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      </>
    );
  const agent = connectAgent(picked)!;
  const blocked = connectBlocked(agent, reach);
  return (
    <div className="card connect-setup">
      <div className="connect-setup__head">
        <button
          aria-label={agentWords("agents.connect.back")}
          className="btn btn--ghost btn--small connect-setup__back"
          onClick={() => onPick(moreAgents.some(({ id }) => id === picked) ? "more" : null)}
          type="button"
        >
          <Icon name="chevron-left" />
        </button>
        <span className="connect-tile__logo">
          <AgentLogo id={agent.id} />
        </span>
        <h2 className="connect-setup__title">{agent.name}</h2>
      </div>
      {blocked === "remote-off" ? (
        <div className="connect-setup__body">
          <p className="connect-setup__locked">
            <Icon name="lock" />
            <span>{agentWords("agents.connect.lockedOff", { product: agent.name })}</span>
          </p>
          <TurnOnButton
            label={agentWords("remoteAccess.panel.title")}
            remoteAccess={remoteAccess}
            small
          />
        </div>
      ) : blocked === "private-network" ? (
        <div className="connect-setup__body">
          <p className="connect-setup__locked">
            <Icon name="lock" />
            <span>{agentWords("agents.connect.lockedCloud", { product: agent.name })}</span>
          </p>
          <div>
            <button className="btn btn--primary btn--small" onClick={onSwitch} type="button">
              {agentWords("agents.connect.switch")}
            </button>
          </div>
        </div>
      ) : (
        <SetupSteps
          address={connectAddress(agent, reach)}
          agent={agent}
          onExpect={onExpect}
          onUseToken={onUseToken}
        />
      )}
    </div>
  );
}

function SetupSteps({
  address,
  agent,
  onExpect,
  onUseToken,
}: {
  readonly address: string | null;
  readonly agent: ConnectAgent;
  readonly onExpect: (card: SetupCard, id: string) => void;
  readonly onUseToken: () => void;
}) {
  const { desktopBridge } = useShell();
  const card = address ? setupCard(agent.id as ConnectAgentId, address) : null;
  const expect = () => card && onExpect(card, agent.id);
  const action = card?.action;
  return (
    <ol className="connect-steps">
      <li>
        {!action ? (
          <Placeholder />
        ) : action.kind === "link" ? (
          <ExternalLink className="btn btn--primary" href={action.href} onOpen={expect}>
            {action.label}
            <Icon name="external-link" />
          </ExternalLink>
        ) : action.kind === "command" ? (
          <CopyBlock
            className="connect-copy connect-copy--command"
            label={agentWords("agents.connect.command")}
            onCopy={expect}
            value={action.value}
          />
        ) : action.kind === "address" ? (
          <div className="connect-steps__stack">
            <CopyBlock
              className="connect-copy"
              label={agentWords("agents.connect.address")}
              onCopy={expect}
              value={action.value}
            />
            {action.open ? (
              <div>
                <ExternalLink className="btn btn--small" href={action.open.href} onOpen={expect}>
                  {action.open.label}
                  <Icon name="external-link" />
                </ExternalLink>
              </div>
            ) : null}
          </div>
        ) : desktopBridge ? (
          // The desktop app opens only web pages: an app's own link is copied there.
          <div className="connect-steps__stack">
            <CopyBlock
              className="connect-copy"
              label={agentWords("agents.connect.installLink")}
              onCopy={expect}
              value={action.value}
            />
            <p className="settings-footnote">
              {agentWords("agents.connect.installHint", { product: agent.name })}
            </p>
          </div>
        ) : (
          <a className="btn btn--primary" href={action.value} onClick={expect}>
            {action.label}
          </a>
        )}
      </li>
      <li>{card ? card.step : <Placeholder />}</li>
      {card?.note ? (
        <details className="connect-note">
          <summary>{card.note.summary}</summary>
          <p>{card.note.body}</p>
          {card.tokenFallback ? (
            <button className="btn btn--small" onClick={onUseToken} type="button">
              {agentWords("agents.connect.useTokenInstead")}
            </button>
          ) : null}
        </details>
      ) : null}
    </ol>
  );
}

/** One line, at most one button: what the dialog is waiting for, or what arrived. */
function ConnectStatus({
  arrived,
  asked,
  onReview,
  onUseToken,
  product,
  quiet,
}: {
  readonly arrived: AgentConnectionPendingSignIn | null;
  readonly asked: boolean;
  readonly onReview: (requestId: string) => void;
  readonly onUseToken: () => void;
  readonly product: string | null;
  readonly quiet: { readonly name: string | null } | null;
}) {
  let content: ReactNode = null;
  if (arrived)
    content = (
      <>
        <span className="connect-status__text">
          <SentenceText
            parts={agentSentence("agents.connect.arrived", {
              agent: agentSignInRow(arrived).nameParts[0]!,
            })}
            quoteNames
          />
        </span>
        <button
          className="btn btn--small btn--primary"
          onClick={() => onReview(arrived.requestId)}
          type="button"
        >
          {agentWords("agents.connect.review")}
        </button>
      </>
    );
  else if (quiet)
    content = (
      <>
        <span className="connect-status__text">
          {quiet.name
            ? agentWords("agents.connect.quiet", { product: quiet.name })
            : agentWords("agents.connect.quietUnknown")}
        </span>
        <button className="btn btn--small" onClick={onUseToken} type="button">
          {agentWords("agents.connect.useToken")}
        </button>
      </>
    );
  else if (asked)
    content = (
      <>
        <span aria-hidden className="spinner spinner--tiny" />
        <span className="connect-status__text">
          {product
            ? agentWords("agents.connect.waiting", { product })
            : agentWords("agents.connect.waitingAny")}
        </span>
      </>
    );
  return (
    <div className="connect-status" hidden={content === null} role="status">
      {content}
    </div>
  );
}

/** The agent arrived and was allowed: say so, and give it something to try. */
function ConnectedDone({ connection }: { readonly connection: AgentConnection }) {
  return (
    <div className="connect-done">
      <p className="connect-status connect-status--done" role="status">
        <Icon name="check-circle" />
        <span className="connect-status__text">
          <SentenceText
            parts={agentSentence("agents.connect.connected", {
              agent: { name: connection.label },
            })}
          />
        </span>
      </p>
      <CopyPanel
        label={agentWords("agents.connect.tryIt")}
        onCopy={() => undefined}
        value={tryItPrompt}
        wrap
      />
    </div>
  );
}

function CopyPanel({
  label,
  lead,
  onCopy,
  value,
  wrap = false,
}: {
  readonly label: string;
  readonly lead?: string;
  readonly onCopy: () => void;
  /** Null while there is no live address to put in it. */
  readonly value: string | null;
  readonly wrap?: boolean;
}) {
  return (
    <div className="connect-copy-panel">
      {lead ? <p className="connect-lead">{lead}</p> : null}
      {value === null ? (
        <Placeholder tall />
      ) : (
        <CopyBlock
          className={
            wrap ? "connect-copy connect-copy--prose" : "connect-copy connect-copy--command"
          }
          label={label}
          onCopy={onCopy}
          value={value}
        />
      )}
    </div>
  );
}

/** The loopback address, for apps on the computer the Home runs on; collapsed. */
function ThisMacOnly({ onCopy, url }: { readonly onCopy?: () => void; readonly url: string }) {
  return (
    <details className="connect-note">
      <summary>{agentWords("agents.connect.thisMac")}</summary>
      <p>{agentWords("agents.connect.thisMacDetail")}</p>
      <CopyBlock
        className="connect-copy"
        label={agentWords("agents.connect.address")}
        {...(onCopy ? { onCopy } : {})}
        value={url}
      />
      <CopyBlock
        className="connect-copy connect-copy--command"
        label={agentWords("agents.connect.command")}
        {...(onCopy ? { onCopy } : {})}
        value={addMcpCommand(url)}
      />
    </details>
  );
}

/**
 * Sends the person's own Try again for a Connect route that isn't coming back by itself. It is
 * busy from the press until the Home's repair settles (`running`), not only until it is admitted.
 */
function useRepair(client: HostClient, running: boolean) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trying = sending || running;
  const repair = () => {
    if (trying) return;
    setSending(true);
    setError(null);
    void requestPersonalRemoteAccess(client, { action: "repair" })
      .catch((reason: unknown) => setError(remoteAccessFailureMessage(reason)))
      .finally(() => setSending(false));
  };
  return { error, repair, trying };
}

/** Try again, or while that runs, the same place saying it is reconnecting. */
function RepairButton({
  onRepair,
  trying,
}: {
  readonly onRepair: () => void;
  readonly trying: boolean;
}) {
  return (
    <button className="btn btn--small" disabled={trying} onClick={onRepair} type="button">
      {trying ? agentWords("remoteAccess.strip.healing") : agentWords("common.tryAgain")}
    </button>
  );
}

/** Remote access is on but not reachable yet: nothing to copy until it is. */
function Reconnecting({
  client,
  reach,
  repairRunning,
}: {
  readonly client: HostClient;
  readonly reach: Extract<ExternalAgentsReach, { kind: "connecting" }>;
  readonly repairRunning: boolean;
}) {
  const { error, repair, trying } = useRepair(client, repairRunning);
  return (
    <>
      <p className="connect-reach" role="status">
        {reach.stalled ? (
          <>
            <Icon name="cloud-off" />
            <span className="connect-status__text">{agentWords("remoteAccess.strip.stalled")}</span>
            <RepairButton onRepair={repair} trying={trying} />
          </>
        ) : (
          <>
            <span aria-hidden className="spinner spinner--tiny" />
            <span className="connect-status__text">{agentWords("remoteAccess.strip.healing")}</span>
          </>
        )}
      </p>
      <SettingsError message={error} />
    </>
  );
}

/**
 * The one line Connected agents shows about where agents reach Opensteer, and only when they
 * can't: Remote access off (with Turn on, right here), or on and healing.
 */
export function ReachStrip({
  client,
  reach,
  remoteAccess,
  repairRunning,
}: {
  readonly client: HostClient;
  readonly reach: ExternalAgentsReach;
  readonly remoteAccess: RemoteAccessController;
  /** A Try again the Home admitted is still being carried out (`remoteRepairRunning`). */
  readonly repairRunning: boolean;
}) {
  const [pressed, setPressed] = useState(false);
  const { error, repair, trying } = useRepair(client, repairRunning);
  if (reach.kind !== "off" && reach.kind !== "connecting") return null;
  const view = remoteAccess.view;
  const busy = view.tone === "busy";
  const stalled = reach.kind === "connecting" && reach.stalled;
  return (
    <>
      <div className="card reach-strip">
        <div className="card__row">
          <span aria-hidden className="card__row-glyph">
            {reach.kind === "off" ? (
              <Icon name="globe" />
            ) : stalled ? (
              <Icon name="cloud-off" />
            ) : (
              <span className="spinner spinner--tiny" />
            )}
          </span>
          <span className="card__row-body" role="status">
            <span className="card__row-title">
              {reach.kind === "off"
                ? agentWords("remoteAccess.strip.off")
                : stalled
                  ? agentWords("remoteAccess.strip.stalled")
                  : agentWords("remoteAccess.strip.healing")}
            </span>
            {reach.kind === "off" ? (
              <span className="card__row-detail">
                {view.primary || busy ? agentWords("remoteAccess.strip.offDetail") : view.sentence}
              </span>
            ) : null}
          </span>
          {reach.kind === "off" && (view.primary || busy) ? (
            <span className="card__row-actions">
              <button
                className="btn btn--primary btn--small"
                disabled={busy}
                onClick={() => {
                  setPressed(true);
                  remoteAccess.act(view.primary?.id ?? "turn-on");
                }}
                type="button"
              >
                {busy
                  ? agentWords("remoteAccess.strip.turningOn")
                  : view.state === "off-signed-out"
                    ? agentWords("remoteAccess.strip.signIn")
                    : agentWords("remoteAccess.strip.on")}
              </button>
            </span>
          ) : stalled ? (
            <span className="card__row-actions">
              <RepairButton onRepair={repair} trying={trying} />
            </span>
          ) : null}
        </div>
      </div>
      <SettingsError
        message={error ?? (pressed && view.tone === "attention" ? view.sentence : null)}
      />
    </>
  );
}

/** The five agents most people start with; every tile opens Connect preset to it. */
const heroAgents = ["claude", "chatgpt", "claude-code", "codex", "cursor"] as const;

/** Nobody connected yet: the agents people start with, one line, and the one button. */
export function ConnectHero({ onConnect }: { readonly onConnect: (agent: string | null) => void }) {
  return (
    <div className="card connect-hero">
      <ul className="connect-hero__tiles">
        {heroAgents.map((id) => {
          const agent = connectAgent(id)!;
          return (
            <li key={id}>
              <button
                aria-label={agent.name}
                className="connect-tile__logo connect-hero__tile"
                onClick={() => onConnect(id)}
                title={agent.name}
                type="button"
              >
                <AgentLogo id={id} />
              </button>
            </li>
          );
        })}
      </ul>
      <p className="connect-hero__line">{agentWords("agents.connect.hero")}</p>
      <button className="btn btn--primary" onClick={() => onConnect(null)} type="button">
        <Icon name="plus" />
        {agentWords("agents.connect.action")}
      </button>
    </div>
  );
}

/** Turn on Remote access (or sign in to), as the Remote access view offers it right now. */
function useTurnOn(remoteAccess: RemoteAccessController) {
  const [pressed, setPressed] = useState(false);
  const view = remoteAccess.view;
  const busy = view.tone === "busy";
  return {
    busy,
    /** Null when the view offers no way to turn it on from here; its sentence says why. */
    offered: view.primary !== null || busy,
    signedOut: view.state === "off-signed-out",
    sentence: view.sentence,
    press: () => {
      setPressed(true);
      remoteAccess.act(view.primary?.id ?? "turn-on");
    },
    error: pressed && view.tone === "attention" ? view.sentence : null,
  };
}

/** The one button that turns Remote access on, with what went wrong under it. */
function TurnOnButton({
  label,
  remoteAccess,
  small = false,
}: {
  /** What it says when it turns Remote access on; signing in first always says so. */
  readonly label?: string;
  readonly remoteAccess: RemoteAccessController;
  readonly small?: boolean;
}) {
  const turnOn = useTurnOn(remoteAccess);
  return (
    <>
      {turnOn.offered ? (
        <div>
          <button
            className={small ? "btn btn--primary btn--small" : "btn btn--primary"}
            disabled={turnOn.busy}
            onClick={turnOn.press}
            type="button"
          >
            {turnOn.busy
              ? agentWords("remoteAccess.strip.turningOn")
              : turnOn.signedOut
                ? agentWords("remoteAccess.strip.signIn")
                : (label ?? agentWords("remoteAccess.strip.on"))}
          </button>
        </div>
      ) : (
        <p className="settings-footnote">{turnOn.sentence}</p>
      )}
      <SettingsError message={turnOn.error} />
    </>
  );
}

/**
 * Remote access is off and this app runs on the Home's computer: apps here connect through its
 * loopback address now, and one line above the tabs turns Remote access on for the rest.
 */
function TurnOnBanner({ remoteAccess }: { readonly remoteAccess: RemoteAccessController }) {
  const turnOn = useTurnOn(remoteAccess);
  return (
    <>
      <p className="connect-reach connect-reach--off" role="status">
        <Icon name="globe" />
        <span className="connect-status__text">{agentWords("agents.connect.offLocal")}</span>
        {turnOn.offered ? (
          <button
            className="btn btn--small btn--primary"
            disabled={turnOn.busy}
            onClick={turnOn.press}
            type="button"
          >
            {turnOn.busy
              ? agentWords("remoteAccess.strip.turningOn")
              : turnOn.signedOut
                ? agentWords("remoteAccess.strip.signIn")
                : agentWords("remoteAccess.strip.on")}
          </button>
        ) : null}
      </p>
      <SettingsError message={turnOn.error} />
    </>
  );
}

/**
 * Remote access is off and this app is away from the Home's computer, so nothing here can be
 * given an address: one button turns it on, here, without leaving Connect.
 */
function TurnOnPanel({ remoteAccess }: { readonly remoteAccess: RemoteAccessController }) {
  return (
    <div className="connect-turn-on">
      <span className="connect-turn-on__glyph">
        <Icon name="globe" />
      </span>
      <h2 className="connect-turn-on__title">{agentWords("remoteAccess.panel.title")}</h2>
      <p className="connect-lead">{agentWords("remoteAccess.panel.detail")}</p>
      <TurnOnButton remoteAccess={remoteAccess} />
    </div>
  );
}

const selectNone: AgentGrantDraft = {
  scope: "selected",
  tasks: false,
  resources: [],
  newProfile: null,
};

/** What a token is for: a name, what it can use and how freely. */
type TokenForm = {
  readonly name: string;
  readonly draft: AgentGrantDraft;
  readonly mode: ThreadAccessMode;
};
const emptyTokenForm: TokenForm = { name: "", draft: selectNone, mode: "approval-required" };

/**
 * An access token for an agent that can't sign in: a name, what it can use and how freely
 * (the same defaults as a consent), then the token, shown once. The dialog holds the form and
 * the create, so a tab switch while it is being made neither loses it nor starts another.
 */
function TokenTab({
  address,
  busy,
  client,
  error,
  form,
  onChange,
  onCreate,
}: {
  readonly address: string | null;
  /** A token is being made: the form waits for its answer. */
  readonly busy: boolean;
  readonly client: HostClient;
  readonly error: string | null;
  readonly form: TokenForm;
  /** What the token is for changed: the next create is a new token, with a new key. */
  readonly onChange: (next: TokenForm) => void;
  readonly onCreate: () => void;
}) {
  const { snapshot } = useShell();
  const { name, draft, mode } = form;
  const [editing, setEditing] = useState(false);
  const browser = agentBrowserOptions(snapshot);
  const names = { profiles: snapshot.browserProfiles, devices: grantDevices(snapshot.machines) };
  const parts = [
    ...(draft.scope === "selected" && draft.newProfile
      ? [agentWords("consent.browser.newProfile")]
      : []),
    ...grantSummaryParts(grantFromDraft(draft), names),
  ];
  const summary = parts.length ? parts.join(" · ") : agentWords("agents.row.nothing");
  return (
    <div className="connect-token">
      <label className="field">
        <span className="field__label">{agentWords("agents.token.name")}</span>
        <input
          className="text-input"
          disabled={busy}
          maxLength={120}
          onChange={(event) => onChange({ ...form, name: event.target.value })}
          placeholder={agentWords("agents.token.namePlaceholder")}
          value={name}
        />
      </label>
      <div className="card">
        <div className="card__row">
          <span className="card__row-body">
            <span className="card__row-title">{agentWords("agents.token.canUse")}</span>
            <span className="card__row-detail">{summary}</span>
          </span>
          <span className="card__row-actions">
            <button
              aria-expanded={editing}
              className="btn btn--small"
              onClick={() => setEditing(!editing)}
              type="button"
            >
              {editing ? agentWords("agents.token.hide") : agentWords("agents.token.change")}
            </button>
          </span>
        </div>
      </div>
      {editing ? (
        <AgentGrantEditor
          agent={name.trim() ? { name: name.trim() } : agentWords("agents.row.token")}
          browser={browser}
          client={client}
          disabled={busy}
          draft={draft}
          home={agentHomeName(snapshot)}
          onChange={(next) => onChange({ ...form, draft: next })}
        />
      ) : null}
      <div className="field">
        <span className="field__label" id="connect-token-safety">
          {agentWords("agents.token.safety")}
        </span>
        <div
          aria-labelledby="connect-token-safety"
          className="segmented connect-safety"
          role="radiogroup"
        >
          {connectionAccessModeOptions("agent").map((option) => (
            <button
              aria-checked={mode === option.mode}
              className="segmented__option"
              disabled={busy}
              key={option.mode}
              onClick={() => onChange({ ...form, mode: option.mode })}
              role="radio"
              type="button"
            >
              {option.label}
            </button>
          ))}
        </div>
        <span className="field__hint">{connectionModeDescriptions[mode]}</span>
      </div>
      <SettingsError message={error} />
      <div className="form-actions">
        <button
          className="btn btn--primary"
          disabled={busy || !name.trim() || !address}
          onClick={onCreate}
          type="button"
        >
          {busy ? agentWords("agents.token.creating") : agentWords("agents.token.create")}
        </button>
      </div>
    </div>
  );
}

type TokenFormat = "json" | "prompt" | "command" | "raw";
type MadeToken = {
  readonly id: string;
  readonly label: string;
  readonly token: string;
  readonly url: string;
};

/**
 * The token, once: as a config entry, a chat prompt, an installer command, or the bare values.
 * Once the token makes its first authenticated call, a calm connected status appears below it
 * without hiding the token before the person clicks Done.
 */
function TokenReveal({
  connected,
  token,
  url,
}: {
  readonly connected: string | null;
  readonly token: string;
  readonly url: string;
}) {
  const [format, setFormat] = useState<TokenFormat>("json");
  const setup = accessTokenSetup(url, token);
  return (
    <div className="connect-reveal">
      <p className="connect-reveal__once" role="note">
        <Icon name="key" />
        <span>{agentWords("agents.token.once")}</span>
      </p>
      <div aria-label={agentWords("agents.token.formats")} className="segmented" role="radiogroup">
        {(["json", "prompt", "command", "raw"] as const).map((id) => (
          <button
            aria-checked={format === id}
            className="segmented__option"
            key={id}
            onClick={() => setFormat(id)}
            role="radio"
            type="button"
          >
            {agentWords(`agents.token.${id}`)}
          </button>
        ))}
      </div>
      {format === "raw" ? (
        <>
          <CopyBlock className="connect-copy" label={agentWords("agents.token.url")} value={url} />
          <CopyBlock
            className="connect-copy connect-copy--command"
            label={agentWords("agents.token.raw")}
            value={setup.raw}
          />
        </>
      ) : (
        <CopyBlock
          className={
            format === "prompt"
              ? "connect-copy connect-copy--prose"
              : "connect-copy connect-copy--command"
          }
          label={agentWords(`agents.token.${format}`)}
          value={
            format === "json" ? setup.json : format === "prompt" ? setup.prompt : setup.command
          }
        />
      )}
      {connected !== null ? (
        <p className="connect-status connect-status--done" role="status">
          <Icon name="check-circle" />
          <span className="connect-status__text">
            <SentenceText
              parts={agentSentence("agents.connect.connected", { agent: { name: connected } })}
            />
          </span>
        </p>
      ) : (
        <p className="settings-footnote">{agentWords("agents.token.restartHint")}</p>
      )}
    </div>
  );
}

function BackLink({ label, onBack }: { readonly label: string; readonly onBack: () => void }) {
  return (
    <button className="settings-link connect-back" onClick={onBack} type="button">
      <Icon name="chevron-left" />
      {label}
    </button>
  );
}

/** Where a value goes once there is one to give: never a value that would not work. */
function Placeholder({ tall = false }: { readonly tall?: boolean }) {
  return (
    <span
      aria-hidden
      className={tall ? "connect-skeleton connect-skeleton--tall" : "connect-skeleton"}
    />
  );
}
