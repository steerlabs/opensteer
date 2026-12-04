import { useActiveConnectedAgentSessions } from "@opensteer/client/react";
import { useEffect, useRef, useState } from "react";
import { Link, Route, Routes, useNavigate, useParams, useSearchParams } from "react-router";
import {
  grantDevices,
  agentSignInRow,
  agentWords,
  arrivedExpectedSignIn,
  chatScreenHost,
  connectedAgentNamePart,
  connectedAgentsView,
  externalAgentsReach,
  remoteRepairRunning,
  type AgentSignInRow,
  type ConnectedAgentRow,
  type ConnectedAgentNow,
  type HostClient,
} from "@opensteer/client/host";
import {
  useAgentSignIns,
  useConnectedAgents,
  usePersonalRemoteAccess,
  useReachStallTick,
} from "@opensteer/client/react";
import { ReadGate } from "../../read-gate.js";
import { useShell } from "../../app-shell.js";
import { AgentConsent } from "../../mcp-authorization.js";
import { Icon } from "../../icon.js";
import { useWebRemoteAccess } from "../../../account/remote-access-port.js";
import {
  SectionHeader,
  SettingsError,
  SettingsUnreadable,
  type SettingsView,
} from "../primitives.js";
import { SentenceText } from "../../../ui/address-text.js";
import { AgentMark } from "../agent-mark.js";
import { ConnectAgentDialog, ConnectHero, ReachStrip } from "./connect-agent-dialog.js";
import { ConnectedAgentPage } from "./connected-agent-page.js";

const notReading = { status: null, error: null } as const;
/** `?connect=<agent>` opens Connect an agent, preset to that agent; `any` opens it plain. */
const connectParam = "connect";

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

/**
 * Connected agents: who is waiting, who is connected, and (collapsed) who was. Connecting one is
 * a dialog of its own, opened from the header, or from the tiles when there is nobody yet. The
 * page says where agents reach Opensteer only when they can't: Remote access off, or healing.
 */
function ConnectedAgentsList({
  client,
  view,
}: {
  readonly client: HostClient;
  readonly view: SettingsView;
}) {
  const shell = useShell();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const connecting = search.get(connectParam);
  const openConnect = (agent: string | null) =>
    setSearch(
      (current) => {
        const next = new URLSearchParams(current);
        next.set(connectParam, agent ?? "any");
        return next;
      },
      { replace: true },
    );
  const closeConnect = () =>
    setSearch(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete(connectParam);
        return next;
      },
      { replace: true },
    );
  const agents = useConnectedAgents(client);
  const signIns = useAgentSignIns(client);
  // A sign-in the person just chose to connect opens straight into its consent; one already
  // waiting when the page opened stays a row. While Connect is open, it owns arrivals.
  const seenSignIns = useRef<ReadonlySet<string> | null>(null);
  const dialogOpen = connecting !== null;
  useEffect(() => {
    if (signIns === null) return;
    const arrived = arrivedExpectedSignIn(signIns, seenSignIns.current);
    seenSignIns.current = new Set([
      ...(seenSignIns.current ?? []),
      ...signIns.map(({ requestId }) => requestId),
    ]);
    if (arrived && !dialogOpen) void navigate(`waiting/${arrived.requestId}`);
  }, [dialogOpen, navigate, signIns]);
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
  const remoteAccess = useWebRemoteAccess(remote);
  // A loopback address is only reachable from the computer the Host runs on.
  const reach = externalAgentsReach({
    identity,
    remote: personal ? remote : notReading,
    local: personal && !view.facts.remote,
  });
  // Try again appears the moment reconnecting has gone on too long, not at the next redraw.
  useReachStallTick(reach);
  const repairRunning = personal && remoteRepairRunning(remote.status);
  const [showEnded, setShowEnded] = useState(false);
  const names = {
    profiles: shell.snapshot.browserProfiles,
    devices: grantDevices(shell.snapshot.machines),
  };
  const list = connectedAgentsView(agents.connections ?? [], names, agents.revoked);
  const readFailed = agents.readFailed && agents.connections !== null;
  const empty =
    agents.connections !== null &&
    waiting.length === 0 &&
    list.connected.length === 0 &&
    list.disconnected.length === 0;
  return (
    <>
      <SectionHeader
        title={agentWords("agents.settings.label")}
        action={
          agents.connections !== null && !empty ? (
            <button
              className="btn btn--primary btn--small"
              disabled={readFailed}
              onClick={() => openConnect(null)}
              type="button"
            >
              <Icon name="plus" />
              {agentWords("agents.connect.action")}
            </button>
          ) : null
        }
      />
      {agents.connections === null && agents.error ? (
        <SettingsUnreadable label="your connected agents" onRetry={() => void agents.refresh?.()} />
      ) : null}
      <ReadGate
        failed={readFailed}
        message={agentWords("agent.readFailed")}
        onRetry={() => void agents.refresh?.()}
        // Connect closes when the list behind it fails to read, except while it shows a token
        // once: that refresh follows the token's own creation, and must not take it away.
        overlay={
          dialogOpen ? (
            <ConnectAgentDialog
              client={client}
              connections={agents.connections}
              initialAgent={connecting === "any" ? null : connecting}
              onClose={closeConnect}
              reach={reach}
              remoteAccess={remoteAccess}
              repairRunning={repairRunning}
              signIns={signIns}
            />
          ) : null
        }
      >
        <ReachStrip
          client={client}
          reach={reach}
          remoteAccess={remoteAccess}
          repairRunning={repairRunning}
        />
        {empty ? <ConnectHero onConnect={openConnect} /> : null}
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
          <section aria-labelledby="connected-agents-ended" className="settings-group">
            <h2 className="settings-group__title" id="connected-agents-ended">
              <button
                aria-controls="connected-agents-ended-list"
                aria-expanded={showEnded}
                className="connected-agents__toggle"
                onClick={() => setShowEnded(!showEnded)}
                type="button"
              >
                {agentWords("agents.section.disconnected")}
                <span className="connected-agents__count">{list.disconnected.length}</span>
                <Icon name={showEnded ? "chevron-down" : "chevron-right"} />
              </button>
            </h2>
            {showEnded ? (
              <AgentList id="connected-agents-ended-list" rows={list.disconnected} />
            ) : null}
          </section>
        ) : null}
      </ReadGate>
      <SettingsError
        message={
          (agents.connections === null || readFailed ? null : agents.error) ??
          (reach.kind === "unavailable" ? reach.detail : null)
        }
      />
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
      <AgentList rows={rows} {...(work ? { work } : {})} />
    </section>
  );
}

function AgentList({
  id,
  rows,
  work,
}: {
  readonly id?: string;
  readonly rows: readonly ConnectedAgentRow[];
  readonly work?: ReadonlyMap<string, ConnectedAgentNow["state"]>;
}) {
  return (
    <ul className="card connected-agents__list" id={id}>
      {rows.map((row) => {
        const state = work?.get(row.id);
        return (
          <li key={row.id}>
            <Link className="card__row connected-agents__row" to={row.id}>
              <AgentMark identity={row.identity} token={row.connection.credential === "token"} />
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
