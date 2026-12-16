import {
  agentSignInRow,
  formatRelativeTime,
  type ConnectedAgentRosterLine,
  type HostClient,
} from "@opensteer/client/host";
import {
  useAgentSignIns,
  useConnectedAgentRoster,
  useConnectedAgents,
  useConnectedAgentsNow,
  useMinuteClock,
} from "@opensteer/client/react";
import { AgentConnectionIdSchema } from "@opensteer/core";
import type { AgentConnectionPendingSignIn } from "@opensteer/protocol";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Link, useNavigate } from "react-router";
import { agentActionLabel } from "./agent-work.js";
import { ActionLine } from "./action-line.js";
import { AgentRowContent, AgentRowState } from "./agent-row.js";
import { useShell } from "./app-shell.js";
import { Icon } from "./icon.js";
import { Popover } from "./popover.js";
import { ConnectAgentHere, rosterLineShape } from "./settings/sections/external-agents.js";
import { actionLine } from "./use-action.js";
import { agentViewPath } from "./workspace/navigation.js";
import { useOptionalWorkspace } from "./workspace/workspace-context.js";

const settingsPath = "/settings/external-agents";

/**
 * The header's door to the agents connected to this Opensteer. Its dot says, without opening it,
 * that one works (green) or that one asks something or waits to connect (amber). Open, it lists
 * every agent on one row each; a row opens that agent's view, and Connect opens right here, over
 * the workspace.
 */
export function AgentsMenu({
  client,
  onNavigate,
}: {
  readonly client: HostClient;
  readonly onNavigate: () => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const id = useId();
  const close = () => setOpen(false);
  const signIns = useAgentSignIns(client);
  // What the Home says the agents do now: the badge needs no read of the connections list.
  const now = useConnectedAgentsNow(client);
  const working = now.filter(({ state }) => state === "working").length;
  const asking = now.filter(({ state }) => state === "needs-you").length;
  const waiting = signIns?.length ?? 0;
  const said = [
    working > 0 ? `${working} working` : null,
    asking > 0 ? `${asking} asking` : null,
    waiting > 0 ? `${waiting} asking to connect` : null,
  ].filter((part): part is string => part !== null);
  const label = said.length > 0 ? `Connected agents, ${said.join(", ")}` : "Connected agents";
  const dot = asking > 0 || waiting > 0 ? "asking" : working > 0 ? "working" : null;
  return (
    <>
      <button
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={label}
        className="icon-btn agents-button"
        data-agents-button
        onClick={() => setOpen((value) => !value)}
        ref={setAnchor}
        title={label}
        type="button"
      >
        <Icon name="agents" />
        {dot ? (
          <span aria-hidden className={`agents-button__dot agents-button__dot--${dot}`} />
        ) : null}
      </button>
      {open && anchor ? (
        <Popover
          anchor={anchor}
          below
          className="popover--agents"
          id={id}
          label="Connected agents"
          onClose={close}
          role="dialog"
        >
          <AgentsPanel
            client={client}
            onConnect={() => {
              close();
              setConnecting(true);
            }}
            onNavigate={() => {
              close();
              onNavigate();
            }}
            signIns={signIns}
          />
        </Popover>
      ) : null}
      {connecting ? (
        <ConnectAgentHere
          client={client}
          onClose={() => {
            setConnecting(false);
            anchor?.focus();
          }}
        />
      ) : null}
    </>
  );
}

/** What the arrow keys move between: each row and the two controls at its foot. */
const roving = "[data-rove]";

function AgentsPanel({
  client,
  onConnect,
  onNavigate,
  signIns,
}: {
  readonly client: HostClient;
  readonly onConnect: () => void;
  readonly onNavigate: () => void;
  readonly signIns: readonly AgentConnectionPendingSignIn[] | null;
}) {
  const roster = useConnectedAgentRoster(client);
  const { error, readFailed } = useConnectedAgents(client);
  const now = useMinuteClock(true);
  const waiting = (signIns ?? []).map((signIn) => agentSignInRow(signIn, new Date(now)));
  const active = roster?.filter((line) => line.state !== "quiet") ?? [];
  const quiet = roster?.filter((line) => line.state === "quiet") ?? [];
  const leading = waiting.length + active.length;
  // The panel opens before the list is read, with focus on what it holds then (Connect). When the
  // rows arrive and the person has not moved yet, focus goes to the first of them.
  const panelRef = useRef<HTMLDivElement | null>(null);
  const moved = useRef(false);
  const listed = roster !== null && (roster.length > 0 || waiting.length > 0);
  useEffect(() => {
    if (!listed || moved.current) return;
    panelRef.current?.querySelector<HTMLElement>(`.agents-menu__list ${roving}`)?.focus();
  }, [listed]);
  // The Popover roves through every control; here the arrows move between rows only, so a row's
  // Stop is reached with Tab and never stands in the way of the next agent.
  const rove = (event: KeyboardEvent<HTMLDivElement>) => {
    moved.current = true;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(roving)];
    if (items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const index = items.findIndex((item) => item === document.activeElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : event.key === "ArrowDown"
            ? (index + 1) % items.length
            : index <= 0
              ? items.length - 1
              : index - 1;
    items[next]?.focus();
  };
  return (
    <div
      className="agents-menu"
      onKeyDown={rove}
      onPointerDown={() => {
        moved.current = true;
      }}
      ref={panelRef}
    >
      {roster === null ? (
        error || readFailed ? (
          <p className="agents-menu__note" role="alert">
            Couldn’t read your agents.
          </p>
        ) : (
          <p className="agents-menu__note" role="status">
            Loading…
          </p>
        )
      ) : roster.length === 0 && waiting.length === 0 ? (
        <p className="agents-menu__note">Connect an agent to see its work here.</p>
      ) : (
        <ul aria-label="Connected agents" className="agents-menu__list">
          {waiting.map((row) => (
            <li className="agents-menu__item" key={row.requestId}>
              <Link
                className="agent-row agents-menu__row"
                data-rove
                onClick={onNavigate}
                to={`${settingsPath}/waiting/${encodeURIComponent(row.requestId)}`}
              >
                <AgentRowContent
                  distinction={null}
                  end={<span className="agents-menu__review">Review</span>}
                  identity={row.identity}
                  line={{ parts: row.lineParts, tone: "asking" }}
                  nameParts={row.nameParts}
                  placeParts={[]}
                  quoteName
                  working={false}
                />
              </Link>
            </li>
          ))}
          {active.map((line) => (
            <RosterItem key={line.connectionId} line={line} now={now} onOpen={onNavigate} />
          ))}
          {leading > 0 && quiet.length > 0 ? (
            <li aria-hidden className="agents-menu__rule" role="presentation" />
          ) : null}
          {quiet.map((line) => (
            <RosterItem key={line.connectionId} line={line} now={now} onOpen={onNavigate} />
          ))}
        </ul>
      )}
      <div className="agents-menu__foot">
        <button className="agents-menu__connect" data-rove onClick={onConnect} type="button">
          <Icon name="plus" />
          Connect
        </button>
        <Link
          aria-label="Manage agents"
          className="icon-btn agents-menu__manage"
          data-rove
          onClick={onNavigate}
          title="Manage agents"
          to={settingsPath}
        >
          <Icon name="settings" />
        </Link>
      </div>
    </div>
  );
}

/**
 * One agent: opening it opens its view, where what it asks waits at the foot. While it works or
 * asks, its Stop takes the place of the dot when the row is hovered or focused; a stopped agent
 * says so, and is resumed from its view.
 */
function RosterItem({
  line,
  now,
  onOpen,
}: {
  readonly line: ConnectedAgentRosterLine;
  readonly now: number;
  readonly onOpen: () => void;
}) {
  const { hostClient } = useShell();
  const workspace = useOptionalWorkspace();
  const navigate = useNavigate();
  const live = line.state === "working" || line.state === "asking";
  const agents = useConnectedAgents(live ? hostClient : null);
  const [pressed, setPressed] = useState(false);
  const connectionId = AgentConnectionIdSchema.safeParse(line.connectionId).data ?? null;
  const shape = rosterLineShape(line);
  const open = () => {
    onOpen();
    const path = agentViewPath(line.connectionId);
    if (workspace) workspace.nav.openConversation(path);
    else void navigate(path);
  };
  const canStop = live && connectionId !== null && agents.stop !== undefined;
  const stopping = agents.pending === line.connectionId && agents.pendingAction === "stop";
  const stopLabel = agentActionLabel("work.stop", line.agent, line.distinction ?? undefined);
  // What Stop came to when it did not go through, under the row it was pressed on.
  const issue =
    pressed && !stopping && agents.issue && !agents.readFailed
      ? actionLine(agents.issue, null)
      : null;
  return (
    <li
      className={canStop ? "agents-menu__item agents-menu__item--stoppable" : "agents-menu__item"}
    >
      <button
        className="agent-row agents-menu__row"
        data-connection-id={line.connectionId}
        data-rove
        data-state={line.state}
        onClick={open}
        type="button"
      >
        <AgentRowContent
          distinction={line.distinction}
          end={
            <AgentRowState
              time={line.lastUsedAt ? formatRelativeTime(line.lastUsedAt, new Date(now)) : null}
              tone={shape.tone}
            />
          }
          identity={line.agent}
          line={shape.line}
          nameParts={line.nameParts}
          placeParts={shape.placeParts}
          working={line.state === "working"}
        />
      </button>
      {canStop ? (
        <button
          aria-label={stopLabel}
          className="agents-menu__stop"
          disabled={stopping}
          onClick={() => {
            setPressed(true);
            void agents.stop?.(connectionId);
          }}
          title={stopLabel}
          type="button"
        >
          <Icon name="stop" />
        </button>
      ) : null}
      {issue ? <ActionLine line={issue} wrap /> : null}
    </li>
  );
}
