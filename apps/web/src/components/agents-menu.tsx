import {
  connectedAgentConnected,
  connectedAgentIdentity,
  connectedAgentNamePart,
  connectedAgentPhase,
  formatTimeAgo,
  taskActivityKey,
  type ConnectedAgentActivityItem,
  type HostClient,
} from "@opensteer/client/host";
import {
  useConnectedAgentActivity,
  useConnectedAgents,
  useHostSelector,
} from "@opensteer/client/react";
import type { AgentConnection } from "@opensteer/protocol";
import { useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { SentenceText } from "../ui/address-text.js";
import { Icon } from "./icon.js";
import { Popover } from "./popover.js";
import { AgentMark } from "./settings/agent-mark.js";

const settingsPath = "/settings/external-agents";
/** Agents whose activity is read when the panel opens, most recently used first; the rest are
 * listed by name and when they were last used, each a tap from its own page. */
const readAgents = 4;
/** Each agent's newest stored operations: what it last did, not a log. */
const shownActivity = 3;

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/**
 * The header's door to connected agents: what each did lately, from the Home's stored operations.
 * Nothing is read until it opens, and nothing here acts on an agent; Settings does.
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
  const id = useId();
  const close = () => setOpen(false);
  return (
    <>
      <button
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Agents"
        className="icon-btn"
        onClick={() => setOpen((value) => !value)}
        ref={setAnchor}
        title="Agents"
        type="button"
      >
        <Icon name="link" />
      </button>
      {open && anchor ? (
        <Popover
          anchor={anchor}
          below
          className="popover--agents"
          id={id}
          label="Agents"
          onClose={close}
          role="dialog"
        >
          <AgentsPanel
            client={client}
            onNavigate={() => {
              close();
              onNavigate();
            }}
          />
        </Popover>
      ) : null}
    </>
  );
}

function AgentsPanel({
  client,
  onNavigate,
}: {
  readonly client: HostClient;
  readonly onNavigate: () => void;
}) {
  const { connections, readFailed, error, revoked } = useConnectedAgents(client);
  const connected = useMemo(() => {
    const now = new Date();
    return (connections ?? [])
      .filter((connection) =>
        connectedAgentConnected(connectedAgentPhase(connection, revoked, now)),
      )
      .sort((a, b) => (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? ""));
  }, [connections, revoked]);
  return (
    <div className="agents-menu">
      <div className="agents-menu__head">
        <h2 className="agents-menu__title">Agents</h2>
        <Link className="agents-menu__manage" onClick={onNavigate} to={settingsPath}>
          Manage
          <Icon name="chevron-right" />
        </Link>
      </div>
      {connections === null ? (
        error || readFailed ? (
          <p className="agents-menu__note" role="alert">
            Couldn’t read your agents.
          </p>
        ) : (
          <p className="agents-menu__note">Loading…</p>
        )
      ) : connected.length === 0 ? (
        <p className="agents-menu__note">
          No agents connected.{" "}
          <Link onClick={onNavigate} to={settingsPath}>
            Connect one
          </Link>
        </p>
      ) : (
        <ul className="agents-menu__list">
          {connected.map((connection, index) => (
            <AgentActivity
              client={client}
              connection={connection}
              key={connection.id}
              onNavigate={onNavigate}
              read={index < readAgents}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function AgentActivity({
  client,
  connection,
  onNavigate,
  read,
}: {
  readonly client: HostClient;
  readonly connection: AgentConnection;
  readonly onNavigate: () => void;
  /** Its activity is read; otherwise it is listed by name alone. */
  readonly read: boolean;
}) {
  const identity = connectedAgentIdentity(connection);
  return (
    <li className="agents-menu__agent">
      {read ? (
        <AgentWithActivity client={client} connection={connection} onNavigate={onNavigate} />
      ) : (
        <AgentLink
          connection={connection}
          identity={identity}
          latest={connection.lastUsedAt}
          onNavigate={onNavigate}
        />
      )}
    </li>
  );
}

/**
 * The Home republishes a connected agent's session task as each of its operations is admitted or
 * settles: that is when what it last did may have changed, so the list is read again then.
 */
function useWorkRevision(client: HostClient, connectionId: string): string {
  return useHostSelector(client, (snapshot) =>
    snapshot.activeTasks
      .flatMap(({ thread }) =>
        thread.externalWork?.connection.id === connectionId
          ? [`${thread.id}:${taskActivityKey(thread)}`]
          : [],
      )
      .join(","),
  );
}

function AgentWithActivity({
  client,
  connection,
  onNavigate,
}: {
  readonly client: HostClient;
  readonly connection: AgentConnection;
  readonly onNavigate: () => void;
}) {
  const identity = connectedAgentIdentity(connection);
  const activity = useConnectedAgentActivity(
    client,
    connection.id,
    useWorkRevision(client, connection.id),
  );
  const items = activity?.kind === "ready" ? activity.items.slice(0, shownActivity) : [];
  return (
    <>
      <AgentLink
        connection={connection}
        identity={identity}
        latest={items[0]?.at ?? connection.lastUsedAt}
        onNavigate={onNavigate}
      />
      {activity?.kind === "unavailable" ? (
        <p className="agents-menu__event agents-menu__event--note">Couldn’t read what it did.</p>
      ) : items.length > 0 ? (
        <ul className="agents-menu__activity">
          {items.map((item) => (
            <ActivityLine item={item} key={item.id} />
          ))}
        </ul>
      ) : null}
    </>
  );
}

function AgentLink({
  connection,
  identity,
  latest,
  onNavigate,
}: {
  readonly connection: AgentConnection;
  readonly identity: ReturnType<typeof connectedAgentIdentity>;
  readonly latest: string | null;
  readonly onNavigate: () => void;
}) {
  return (
    <Link
      className="agents-menu__who"
      onClick={onNavigate}
      to={`${settingsPath}/${encodeURIComponent(connection.id)}`}
    >
      <AgentMark identity={identity} token={connection.credential === "token"} />
      <span className="agents-menu__name">
        <SentenceText
          parts={[connectedAgentNamePart({ name: identity.label, who: identity.who })]}
          quoteNames={!connection.bridge}
        />
      </span>
      <span className="agents-menu__when">
        {latest ? formatTimeAgo(latest, new Date()) : "Not used yet"}
      </span>
    </Link>
  );
}

function ActivityLine({ item }: { readonly item: ConnectedAgentActivityItem }) {
  return (
    <li className="agents-menu__event">
      <span className="agents-menu__action">
        {item.action}
        {item.tone === "ok" ? null : (
          <span className={`agents-menu__outcome agents-menu__outcome--${item.tone}`}>
            {item.outcome}
          </span>
        )}
      </span>
      <time className="agents-menu__time" dateTime={item.at}>
        {clock.format(new Date(item.at))}
      </time>
    </li>
  );
}
