import { useAccessRead } from "../../access/editor.js";
import {
  accessCopy as words,
  agentAccessView,
  draftFromGrant,
  connectionGrant,
} from "@opensteer/client/access";
import { requestOrigin } from "@opensteer/core";
import { useEffect, useRef, useState } from "react";
import { Link, Route, Routes, useNavigate, useParams, useSearchParams } from "react-router";
import {
  grantDevices,
  agentSignInRow,
  agentWords,
  arrivedExpectedSignIn,
  connectedAgentsView,
  externalAgentsReach,
  formatRelativeTime,
  joinSentenceParts,
  remoteRepairRunning,
  type AgentSignInRow,
  type ConnectedAgentRosterLine,
  type ConnectedAgentRow,
  type HostClient,
} from "@opensteer/client/host";
import {
  useAgentSignIns,
  useAsksWithoutRow,
  useConnectedAgentRoster,
  useConnectedAgents,
  useMinuteClock,
  usePersonalRemoteAccess,
  useReachStallTick,
} from "@opensteer/client/react";
import { selectedDeploymentFrom } from "../../../desktop/desktop-deployment-selection.js";
import { ReadGate } from "../../read-gate.js";
import { useShell, type ShellContext } from "../../app-shell.js";
import { AgentConsent } from "../../mcp-authorization.js";
import { useShowsAsks } from "../../asks-in-view.js";
import { Icon } from "../../icon.js";
import { useWebRemoteAccess } from "../../../account/remote-access-port.js";
import {
  SectionHeader,
  SettingsError,
  SettingsUnreadable,
  type SettingsView,
} from "../primitives.js";
import { AgentRowContent, AgentRowState, type AgentRowLineTone } from "../../agent-row.js";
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
  const { desktopBridge } = useShell();
  const custom =
    !!document.documentElement.dataset.customInterface ||
    window.location.hostname.startsWith("home-ui-");
  useEffect(() => {
    if (!custom) return;
    if (desktopBridge) void desktopBridge.openStandardUi?.(window.location.pathname);
    else window.location.reload();
  }, [custom, desktopBridge]);
  const navigate = useNavigate();
  if (custom) return null;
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
 * Whether this window reaches its Opensteer from another computer, as Settings reads it: an agent
 * on this computer can then not reach a loopback address.
 */
export function reachesFromElsewhere(
  shell: Pick<
    ShellContext,
    "deploymentAccess" | "desktopBridge" | "desktopDeployment" | "snapshot"
  >,
): boolean {
  const deployment = selectedDeploymentFrom(shell.deploymentAccess, shell.desktopDeployment);
  return (
    deployment?.access === "connect" ||
    deployment?.access === "private" ||
    (shell.desktopBridge === null && shell.snapshot.sessionSurface === "personal-remote")
  );
}

/** Where agents reach this Opensteer, for Connect and the strip that says when they can't. */
function useConnectReach(client: HostClient, elsewhere: boolean) {
  const shell = useShell();
  const identity = shell.snapshot.identityConfig;
  const personal = identity?.exposure === "loopback";
  const remote = usePersonalRemoteAccess(personal ? client : null);
  const remoteAccess = useWebRemoteAccess(remote);
  // A loopback address is only reachable from the computer the Host runs on.
  const reach = externalAgentsReach({
    identity,
    remote: personal ? remote : notReading,
    local: personal && !elsewhere,
  });
  // Try again appears the moment reconnecting has gone on too long, not at the next redraw.
  useReachStallTick(reach);
  return { reach, remoteAccess, repairRunning: personal && remoteRepairRunning(remote.status) };
}

/**
 * Connect an agent, opened right where the person is (the workspace's Agents door): the same
 * dialog Settings opens, over whatever is on screen, and closing it leaves everything as it was.
 */
export function ConnectAgentHere({
  client,
  onClose,
}: {
  readonly client: HostClient;
  readonly onClose: () => void;
}) {
  const shell = useShell();
  const agents = useConnectedAgents(client);
  const signIns = useAgentSignIns(client);
  const { reach, remoteAccess, repairRunning } = useConnectReach(
    client,
    reachesFromElsewhere(shell),
  );
  return (
    <ConnectAgentDialog
      client={client}
      connections={agents.connections}
      initialAgent={null}
      onClose={onClose}
      reach={reach}
      remoteAccess={remoteAccess}
      repairRunning={repairRunning}
      signIns={signIns}
    />
  );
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
  const roster = useConnectedAgentRoster(client);
  const signIns = useAgentSignIns(client);
  const asks = useAsksWithoutRow(client);
  // A row says what its agent asks and leads to it, so no pop-up lies over the list to say it too.
  useShowsAsks(
    asks
      .filter(({ request }) => {
        const origin = requestOrigin(request);
        return (
          origin.kind === "agent" &&
          roster?.some(({ connectionId }) => connectionId === origin.connectionId)
        );
      })
      .map(({ request }) => request.id),
  );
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
  const { reach, remoteAccess, repairRunning } = useConnectReach(client, view.facts.remote);
  const [showEnded, setShowEnded] = useState(false);
  const names = {
    profiles: shell.snapshot.browserProfiles,
    devices: grantDevices(shell.snapshot.machines),
  };
  const access = useAccessRead(client);
  function accessLine(id: string) {
    const c = agents.connections?.find((item) => item.id === id);
    if (!c || !access.data) return null;
    const page = agentAccessView(access.data, draftFromGrant(connectionGrant(c)), c.accessMode, {
      profiles: [],
      apps: [],
    });
    return page.summary + " · " + page.mode.detail;
  }
  const list = connectedAgentsView(agents.connections ?? [], names, agents.revoked);
  // The roster leaves chats out: they keep their own line, in the same list.
  const chats = list.connected.filter((row) => row.connection.bridge);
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
        lead={client.accessRulesAvailable?.() ? (empty ? words.noAgents : words.agentsNote) : null}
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
        {(roster?.length ?? 0) > 0 || chats.length > 0 ? (
          <section
            aria-labelledby={
              list.disconnected.length > 0 || waiting.length > 0
                ? "connected-agents-active"
                : undefined
            }
            className="settings-group"
          >
            {list.disconnected.length > 0 || waiting.length > 0 ? (
              <h2 className="settings-group__title" id="connected-agents-active">
                {agentWords("agents.section.connected")}
              </h2>
            ) : null}
            <ul className="card connected-agents__list">
              {(roster ?? []).map((line) => (
                <RosterRow
                  key={line.connectionId}
                  access={accessLine(line.connectionId)}
                  line={line}
                  uses={
                    list.connected.find(({ id }) => id === line.connectionId)?.lineParts ?? null
                  }
                />
              ))}
              {chats.map((row) => (
                <ChatRow key={row.id} row={row} />
              ))}
            </ul>
          </section>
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
              <ul className="card connected-agents__list" id="connected-agents-ended-list">
                {list.disconnected.map((row) => (
                  <ChatRow key={row.id} row={row} />
                ))}
              </ul>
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

/**
 * How a roster line reads in a list of agents: the step under way or the ask while it is at it,
 * the failure in plain words when its last session failed, and, quiet, what it last did only when
 * `lastStep` asks for it.
 */
export function rosterLineShape(
  line: ConnectedAgentRosterLine,
  options: { readonly lastStep?: boolean } = {},
): {
  readonly tone: AgentRowLineTone;
  readonly line: {
    readonly parts: ConnectedAgentRosterLine["headlineParts"];
    readonly tone: AgentRowLineTone;
    readonly quoteNames: false;
  } | null;
  readonly placeParts: ConnectedAgentRosterLine["placeParts"];
} {
  const tone = line.state;
  const live = tone === "working" || tone === "asking";
  const parts =
    tone === "failed" && line.detailParts
      ? joinSentenceParts([line.headlineParts, line.detailParts])
      : line.headlineParts;
  return {
    tone,
    // A quiet agent says what it last did only where asked to (Settings' list), never in the door.
    line:
      (tone !== "quiet" || options.lastStep === true) && parts.length > 0
        ? { parts, tone, quoteNames: false }
        : null,
    placeParts: live ? line.placeParts : [],
  };
}

/**
 * A connected agent in the person's own list: the row the Agents door draws, opening its page.
 * One that has done nothing this app knows of says what it can use instead.
 */
function RosterRow({
  access,
  line,
  uses,
}: {
  readonly line: ConnectedAgentRosterLine;
  readonly access: string | null;
  readonly uses: ConnectedAgentRow["lineParts"] | null;
}) {
  const now = useMinuteClock(line.state === "quiet" || line.state === "failed");
  const shape = rosterLineShape(line, { lastStep: true });
  return (
    <li>
      <Link
        className="card__row connected-agents__row agent-row"
        data-connection-id={line.connectionId}
        to={line.connectionId}
      >
        <AgentRowContent
          distinction={line.distinction}
          end={
            <>
              <AgentRowState
                time={line.lastUsedAt ? formatRelativeTime(line.lastUsedAt, new Date(now)) : null}
                tone={shape.tone}
              />
              <Icon className="connected-agents__chevron" name="chevron-right" />
            </>
          }
          identity={line.agent}
          line={
            shape.line ??
            (access
              ? { parts: [access], tone: "quiet" }
              : uses
                ? { parts: uses, tone: "quiet" }
                : null)
          }
          nameParts={line.nameParts}
          placeParts={
            access && shape.line
              ? [...shape.placeParts, ...(shape.placeParts.length ? [" · "] : []), access]
              : shape.placeParts
          }
          working={line.state === "working"}
        />
      </Link>
    </li>
  );
}

/** A chat, or a disconnected agent: its name and how it stands, in the same row shape. */
function ChatRow({ row }: { readonly row: ConnectedAgentRow }) {
  return (
    <li>
      <Link
        className="card__row connected-agents__row agent-row"
        data-connection-id={row.id}
        to={row.id}
      >
        <AgentRowContent
          distinction={null}
          end={<Icon className="connected-agents__chevron" name="chevron-right" />}
          identity={row.identity}
          line={{
            parts: row.lineParts,
            tone: row.tone === "attention" || row.tone === "bad" ? "failed" : "quiet",
          }}
          nameParts={[{ name: row.identity.label }]}
          placeParts={[]}
          working={false}
        />
      </Link>
    </li>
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
            <Link
              className="card__row connected-agents__row agent-row"
              to={`waiting/${row.requestId}`}
            >
              <AgentRowContent
                distinction={null}
                end={<Icon className="connected-agents__chevron" name="chevron-right" />}
                identity={row.identity}
                line={{ parts: row.lineParts, tone: "quiet" }}
                nameParts={row.nameParts}
                placeParts={[]}
                quoteName
                working={false}
              />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
