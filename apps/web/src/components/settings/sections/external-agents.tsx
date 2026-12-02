import { useActiveConnectedAgentSessions } from "@opensteer/client/react";
import { useEffect, useRef, useState } from "react";
import { Link, Route, Routes, useNavigate, useParams } from "react-router";
import {
  grantDevices,
  agentSentence,
  agentSignInRow,
  agentText,
  agentWords,
  arrivedConnection,
  arrivedExpectedSignIn,
  arrivedSignIn,
  chatScreenHost,
  connectedAgentNamePart,
  connectedAgentsView,
  expectAgentConnection,
  externalAgentAddresses,
  externalAgentGuides,
  externalAgentSetup,
  externalAgentsReach,
  guideAddress,
  guideExpectsSignIn,
  guideStep,
  type AgentSignInRow,
  type ConnectedAgentRow,
  type ConnectedAgentNow,
  type ExternalAgentGuide,
  type ExternalAgentsReach,
  type HostClient,
} from "@opensteer/client/host";
import {
  useAgentSignIns,
  useConnectedAgents,
  usePersonalRemoteAccess,
} from "@opensteer/client/react";
import type { AgentConnection, AgentConnectionPendingSignIn } from "@opensteer/protocol";
import { ReadGate } from "../../read-gate.js";
import { useShell } from "../../app-shell.js";
import { CopyBlock } from "../../copy-block.js";
import { Dialog } from "../../dialog.js";
import { ExternalLink } from "../../external-link.js";
import { AgentConsent } from "../../mcp-authorization.js";
import { Icon } from "../../icon.js";
import { ProviderLogo } from "../../provider-brand.js";
import {
  SectionHeader,
  SettingsError,
  SettingsGroup,
  SettingsRow,
  SettingsUnreadable,
  type SettingsView,
} from "../primitives.js";
import { SentenceText } from "../../../ui/address-text.js";
import { AgentMark } from "../agent-mark.js";
import { ConnectedAgentPage } from "./connected-agent-page.js";

const remoteAccessPath = "/settings/account";
const notReading = { status: null, error: null } as const;

export function ExternalAgentsSection({
  client,
  view,
}: {
  readonly client: HostClient;
  readonly view: SettingsView;
}) {
  return (
    <Routes>
      <Route index element={<ConnectedAgentsList client={client} view={view} />} />
      <Route path="waiting/:requestId" element={<WaitingSignInRoute client={client} />} />
      <Route path=":connectionId" element={<ConnectedAgentRoute client={client} />} />
    </Routes>
  );
}

/** A waiting sign-in's consent, opened from the list or the setup it was expected by. */
function WaitingSignInRoute({ client }: { readonly client: HostClient }) {
  const { requestId } = useParams();
  const navigate = useNavigate();
  return (
    <>
      <Link className="settings-link connected-agent__back" to="..">
        <Icon name="chevron-left" />
        {agentWords("agent.back")}
      </Link>
      <AgentConsent
        client={client}
        key={requestId}
        onConnected={(connectionId) => void navigate(`../${connectionId}`, { replace: true })}
        requestId={requestId ?? null}
      />
    </>
  );
}

function ConnectedAgentRoute({ client }: { readonly client: HostClient }) {
  const { connectionId } = useParams();
  return <ConnectedAgentPage client={client} connectionId={connectionId ?? ""} />;
}

function ConnectedAgentsList({
  client,
  view,
}: {
  readonly client: HostClient;
  readonly view: SettingsView;
}) {
  const shell = useShell();
  const navigate = useNavigate();
  const agents = useConnectedAgents(client);
  const signIns = useAgentSignIns(client);
  // A sign-in the person just chose to connect opens straight into its consent, here or from the
  // setup dialog; one already waiting when the page opened stays a row.
  const seenSignIns = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (signIns === null) return;
    const arrived = arrivedExpectedSignIn(signIns, seenSignIns.current);
    seenSignIns.current = new Set([
      ...(seenSignIns.current ?? []),
      ...signIns.map(({ requestId }) => requestId),
    ]);
    if (arrived) void navigate(`waiting/${arrived.requestId}`);
  }, [navigate, signIns]);
  const waiting = (signIns ?? []).map((signIn) => agentSignInRow(signIn));
  const chatHost = chatScreenHost(client);
  const { view: active } = useActiveConnectedAgentSessions(chatHost);
  const work = new Map<string, ConnectedAgentNow["state"]>();
  // A quiet session is open but runs nothing: its agent is not shown as working.
  for (const entry of active.agents) {
    if (entry.state !== "quiet" && !work.has(entry.connectionId))
      work.set(entry.connectionId, entry.state);
  }
  const identity = shell.snapshot.identityConfig;
  const personal = identity?.exposure === "loopback";
  const remote = usePersonalRemoteAccess(personal ? client : null);
  const reach = externalAgentsReach({ identity, remote: personal ? remote : notReading });
  // A loopback address is only reachable from the computer the Host runs on.
  const thisComputer =
    identity && personal && !view.facts.remote
      ? externalAgentAddresses({ identity, remoteAccess: null }).thisComputer
      : null;
  const [guide, setGuide] = useState<ExternalAgentGuide | null>(null);
  const names = {
    profiles: shell.snapshot.browserProfiles,
    devices: grantDevices(shell.snapshot.machines),
  };
  const list = connectedAgentsView(agents.connections ?? [], names, agents.revoked);
  // Setup takes its baseline from the loaded list, so it waits for the first read.
  // A list read before whose refresh failed changes nothing until it is read again (`ReadGate`):
  // no setup starts against it, and one open closes.
  const readFailed = agents.readFailed && agents.connections !== null;
  useEffect(() => {
    if (readFailed) setGuide(null);
  }, [readFailed]);
  const available = (entry: ExternalAgentGuide) =>
    agents.connections !== null &&
    !readFailed &&
    (reach.kind === "ready" || (entry.reach === "any" && thisComputer !== null));
  return (
    <>
      <SectionHeader title={agentWords("agents.settings.label")} lead={agentWords("agents.lead")} />
      {agents.connections === null && agents.error ? (
        <SettingsUnreadable label="your connected agents" onRetry={() => void agents.refresh?.()} />
      ) : null}
      <ReadGate
        failed={readFailed}
        message={agentWords("agent.readFailed")}
        onRetry={() => void agents.refresh?.()}
      >
        {waiting.length > 0 ? <WaitingRows rows={waiting} /> : null}
        {list.connected.length > 0 ? (
          <AgentRows
            heading={
              list.disconnected.length > 0 || waiting.length > 0
                ? agentWords("agents.section.connected")
                : null
            }
            id="connected-agents-active"
            rows={list.connected}
            work={work}
          />
        ) : null}
        {list.disconnected.length > 0 ? (
          <AgentRows
            heading={agentWords("agents.section.disconnected")}
            id="connected-agents-ended"
            rows={list.disconnected}
          />
        ) : null}
        <SettingsGroup
          heading={agentWords("agents.section.add")}
          headingId="external-agents-add"
          note={
            reach.kind === "ready" && reach.personal
              ? agentWords("agents.reachNote", { home: view.name })
              : null
          }
        >
          {reach.kind === "needs-remote" ? (
            <SettingsRow
              title={agentWords("remoteAccess.turnOnFirst.title")}
              detail={agentWords("remoteAccess.turnOnFirst.detail")}
              action={
                <Link className="btn btn--small btn--primary" to={remoteAccessPath}>
                  {agentWords("remoteAccess.turnOnFirst.action")}
                </Link>
              }
            />
          ) : null}
          {externalAgentGuides.map((entry) => (
            <SettingsRow
              key={entry.id}
              title={
                <>
                  {entry.providerId ? <ProviderLogo providerId={entry.providerId} /> : null}
                  {entry.name}
                </>
              }
              detail={entry.summary}
              action={
                <button
                  aria-label={`Add ${entry.name}`}
                  className="btn btn--small"
                  disabled={!available(entry)}
                  onClick={() => setGuide(entry)}
                  type="button"
                >
                  Add
                </button>
              }
            />
          ))}
        </SettingsGroup>
      </ReadGate>
      <SettingsError
        message={
          (agents.connections === null || readFailed ? null : agents.error) ??
          (reach.kind === "unavailable" ? reach.detail : null)
        }
      />
      {guide && available(guide) ? (
        <ExternalAgentSetup
          client={client}
          connections={agents.connections}
          guide={guide}
          onClose={() => setGuide(null)}
          onReview={(requestId) => void navigate(`waiting/${requestId}`)}
          reach={reach}
          signIns={signIns}
          thisComputer={guide.reach === "any" ? thisComputer : null}
        />
      ) : null}
    </>
  );
}

function AgentRows({
  heading,
  id,
  rows,
  work,
}: {
  readonly heading: string | null;
  readonly id: string;
  readonly rows: readonly ConnectedAgentRow[];
  readonly work?: ReadonlyMap<string, ConnectedAgentNow["state"]>;
}) {
  return (
    <section aria-labelledby={heading ? id : undefined} className="settings-group">
      {heading ? (
        <h2 className="settings-group__title" id={id}>
          {heading}
        </h2>
      ) : null}
      <ul className="card connected-agents__list">
        {rows.map((row) => {
          const state = work?.get(row.id);
          return (
            <li key={row.id}>
              <Link className="card__row connected-agents__row" to={row.id}>
                <AgentMark identity={row.identity} />
                <span className="card__row-body">
                  <span className="card__row-title">
                    <span>
                      <SentenceText
                        parts={[
                          connectedAgentNamePart({
                            name: row.identity.label,
                            who: row.identity.who,
                          }),
                        ]}
                        quoteNames={!row.connection.bridge}
                      />
                    </span>
                  </span>
                  <span className={`card__row-detail connected-agents__line--${row.tone}`}>
                    <SentenceText parts={row.lineParts} />
                  </span>
                </span>
                {state ? (
                  <span
                    className={`chip chip--${state === "needs-you" ? "warn" : "ok"} connected-agents__work`}
                  >
                    {state === "needs-you" ? agentWords("agent.status.needsYou") : "Working"}
                  </span>
                ) : null}
                <Icon className="connected-agents__chevron" name="chevron-right" />
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Sign-ins waiting for the person's answer: each opens its consent. */
function WaitingRows({ rows }: { readonly rows: readonly AgentSignInRow[] }) {
  return (
    <section aria-labelledby="connected-agents-waiting" className="settings-group">
      <h2 className="settings-group__title" id="connected-agents-waiting">
        {agentWords("agents.section.waiting")}
      </h2>
      <ul className="card connected-agents__list">
        {rows.map((row) => (
          <li key={row.requestId}>
            <Link className="card__row connected-agents__row" to={`waiting/${row.requestId}`}>
              <AgentMark identity={row.identity} />
              <span className="card__row-body">
                <span className="card__row-title">
                  <span>
                    <SentenceText parts={row.nameParts} quoteNames />
                  </span>
                </span>
                <span className="card__row-detail">
                  <SentenceText parts={row.lineParts} />
                </span>
              </span>
              <Icon className="connected-agents__chevron" name="chevron-right" />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * How to add one agent: its link or command where Opensteer has one (else the address), the
 * step inside the agent, and the approval after it. Its first action tells the Home this agent's
 * sign-in is expected; the sign-in then opens straight into its consent (the list does that).
 * What changes while it is open: a sign-in that arrived without being expected, to review, and a
 * connection approved on another device, which `host.connections-changed` delivers everywhere.
 */
function ExternalAgentSetup({
  client,
  connections,
  guide,
  onClose,
  onReview,
  reach,
  signIns,
  thisComputer,
}: {
  readonly client: HostClient;
  readonly connections: readonly AgentConnection[] | null;
  readonly guide: ExternalAgentGuide;
  readonly onClose: () => void;
  readonly onReview: (requestId: string) => void;
  readonly reach: ExternalAgentsReach;
  readonly signIns: readonly AgentConnectionPendingSignIn[] | null;
  readonly thisComputer: string | null;
}) {
  const baseline = useRef<ReadonlySet<string> | null>(null);
  if (baseline.current === null && connections)
    baseline.current = new Set(connections.map(({ id }) => id));
  const connected = arrivedConnection(connections, baseline.current);
  const waitingBefore = useRef<ReadonlySet<string> | null>(null);
  if (waitingBefore.current === null && signIns)
    waitingBefore.current = new Set(signIns.map(({ requestId }) => requestId));
  const arrived = arrivedSignIn(signIns, waitingBefore.current);
  const [asked, setAsked] = useState(false);
  const address = reach.kind === "ready" ? guideAddress(guide, reach) : null;
  // Without Remote access an app on this computer still adds it at the loopback address.
  const setup =
    address?.kind === "address"
      ? (address.setup ?? null)
      : address === null && thisComputer
        ? externalAgentSetup(guide.id, thisComputer)
        : null;
  // Runs inside the press, before the link opens or the value is copied.
  const expect = () => {
    setAsked(true);
    if (guideExpectsSignIn(guide))
      void expectAgentConnection(client, guide.id).catch(() => undefined);
  };
  return (
    <Dialog
      title={`Add ${guide.name}`}
      onClose={onClose}
      footer={
        <button className={connected ? "btn btn--primary" : "btn"} onClick={onClose} type="button">
          {connected ? "Done" : "Close"}
        </button>
      }
    >
      {address?.kind === "blocked" ? (
        <p className="notice">
          <span>
            {address.detail} <Link to={remoteAccessPath}>Open Account settings</Link>
          </span>
        </p>
      ) : (
        <>
          <ol className="add-computer__steps">
            <li>
              {setup?.kind === "link" ? (
                <>
                  {agentWords("agents.add.openLink", { product: guide.name })}
                  <div className="external-agent-setup__action">
                    <ExternalLink className="btn btn--primary" href={setup.value} onOpen={expect}>
                      {agentWords("agents.add.open", { product: guide.name })}
                      <Icon name="external-link" />
                    </ExternalLink>
                  </div>
                </>
              ) : setup?.kind === "command" ? (
                <>
                  {agentWords("agents.add.runCommand")}
                  <CopyBlock
                    className="external-agent-setup__address external-agent-setup__command"
                    label={agentWords("agents.add.command")}
                    onCopy={expect}
                    value={setup.value}
                  />
                </>
              ) : setup?.kind === "app-link" ? (
                <>
                  {agentWords("agents.add.installLink", { product: guide.name })}
                  {/* Copied, never opened from here: the desktop app opens only web pages. */}
                  <CopyBlock
                    className="external-agent-setup__address"
                    label={agentWords("agents.add.installLinkLabel")}
                    onCopy={expect}
                    value={setup.value}
                  />
                  <p className="settings-footnote external-agent-setup__hint">
                    {agentWords("agents.add.installLinkHint", { product: guide.name })}
                  </p>
                </>
              ) : (
                <>
                  {agentWords("agents.add.copyAddress")}
                  {address ? (
                    <CopyBlock
                      className="external-agent-setup__address"
                      label={
                        !thisComputer
                          ? "Address"
                          : reach.kind === "ready" && reach.reach === "private-network"
                            ? "On your private network"
                            : "From anywhere"
                      }
                      onCopy={expect}
                      value={address.url}
                    />
                  ) : null}
                  {thisComputer ? (
                    <CopyBlock
                      className="external-agent-setup__address"
                      label="From an app on this computer"
                      onCopy={expect}
                      value={thisComputer}
                    />
                  ) : null}
                </>
              )}
            </li>
            <li>{guideStep(guide, setup)}</li>
            <li>{agentText("agents.add.step3", { name: guide.name })}</li>
          </ol>
          <div className="external-agent-setup__status" role="status">
            {connected ? (
              <>
                <Icon name="check-circle" />{" "}
                <SentenceText
                  parts={agentSentence("agents.add.connected", {
                    agent: { name: connected.label },
                  })}
                />
              </>
            ) : arrived ? (
              <>
                <span>
                  <SentenceText
                    parts={agentSentence("agents.add.arrived", {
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
                  {agentWords("agents.add.review")}
                </button>
              </>
            ) : asked ? (
              <>
                <span aria-hidden className="spinner spinner--tiny" />
                {agentWords("agents.add.waiting", { product: guide.name })}
              </>
            ) : null}
          </div>
        </>
      )}
    </Dialog>
  );
}
