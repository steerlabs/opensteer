import { hostsDeployment } from "@opensteer/client/computers";
import {
  connectedAgentNamePart,
  isolatedPlainSentence,
  joinSentenceParts,
  type ConnectedAgentNow,
  type ConnectedAgentSidebarGroup,
  type ConnectedAgentSidebarRow,
  type ConnectedAgentsSidebarModel,
  type HostClient,
  type HostSnapshot,
  type SentencePart,
  workWords,
} from "@opensteer/client/host";
import {
  useConnectedAgentGroupDistinctions,
  useConnectedAgentRowDistinctions,
  useConnectedAgentsSidebar,
  useHostSelector,
} from "@opensteer/client/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { Link, useNavigate } from "react-router";
import { OutsideName, SentenceText } from "../ui/address-text.js";
import { sessionActionLabel, useOpenSessionTask, useStopSession } from "./agent-work.js";
import { Icon } from "./icon.js";
import { Popover } from "./popover.js";
import { AgentMark } from "./settings/agent-mark.js";

const maxRowsPerAgent = 4;

const selectHomeName = (snapshot: HostSnapshot) =>
  snapshot.machines.find(hostsDeployment)?.name ?? null;

type SessionStop = ReturnType<typeof useStopSession>;
type StopStatus = Pick<SessionStop, "running" | "unconfirmed"> & {
  readonly notSent: string | null;
};
type ReportStop = (sessionId: string, state: StopStatus | null) => void;

const ConnectedAgentsContext = createContext<{
  readonly sidebar: ConnectedAgentsSidebarModel;
  readonly stops: ReadonlyMap<string, StopStatus>;
  readonly stop: (entries: readonly ConnectedAgentNow[]) => void;
  readonly dismissRecent: () => void;
} | null>(null);

/** One action per session, above the sidebar and header so moving the control keeps its outcome. */
export function ConnectedAgentsProvider({
  hostClient,
  children,
}: {
  readonly hostClient: HostClient;
  readonly children: ReactNode;
}) {
  const [dismissedBefore, setDismissedBefore] = useState<Readonly<Record<string, string>>>(
    () => ({}),
  );
  // What each agent does now is the Home's live record; no session's history is read for it.
  const { sidebar } = useConnectedAgentsSidebar(hostClient, dismissedBefore);
  const [actions] = useState(() => new Map<string, SessionStop["run"]>());
  const [stops, setStops] = useState<ReadonlyMap<string, StopStatus>>(() => new Map());
  const report = useCallback<ReportStop>((id, state) => {
    setStops((previous) => {
      const before = previous.get(id);
      const running = state?.running ?? false;
      const unconfirmed = state?.unconfirmed ?? false;
      const notSent = state?.notSent ?? null;
      if (
        running === (before?.running ?? false) &&
        unconfirmed === (before?.unconfirmed ?? false) &&
        notSent === (before?.notSent ?? null)
      )
        return previous;
      const next = new Map(previous);
      if (running || unconfirmed || notSent) next.set(id, { running, unconfirmed, notSent });
      else next.delete(id);
      return next;
    });
  }, []);
  const stop = useCallback(
    (entries: readonly ConnectedAgentNow[]) => {
      for (const { sessionId } of entries) void actions.get(sessionId)?.();
    },
    [actions],
  );
  const dismissRecent = useCallback(() => {
    setDismissedBefore((previous) => {
      const next = { ...previous };
      for (const group of sidebar.groups) {
        if (group.needsYouCount === 0 && group.liveCount === 0 && group.latestActivityAt) {
          next[group.connectionId] = group.latestActivityAt;
        }
      }
      return next;
    });
  }, [sidebar.groups]);
  const value = useMemo(
    () => ({ sidebar, stops, stop, dismissRecent }),
    [sidebar, stops, stop, dismissRecent],
  );
  return (
    <ConnectedAgentsContext value={value}>
      {sidebar.stoppableSessions.map((entry) => (
        <ObserveSessionStop actions={actions} entry={entry} key={entry.sessionId} report={report} />
      ))}
      {children}
    </ConnectedAgentsContext>
  );
}

function ObserveSessionStop({
  actions,
  entry: { threadId, sessionId },
  report,
}: {
  readonly actions: Map<string, SessionStop["run"]>;
  readonly entry: ConnectedAgentNow;
  readonly report: ReportStop;
}) {
  const { run, running, unconfirmed, outcome, line } = useStopSession(threadId, sessionId);
  const notSent = outcome?.kind === "not-sent" ? (line?.text ?? null) : null;
  useEffect(() => {
    actions.set(sessionId, run);
    return () => {
      actions.delete(sessionId);
      report(sessionId, null);
    };
  }, [actions, sessionId, run, report]);
  useEffect(
    () => report(sessionId, { running, unconfirmed, notSent }),
    [sessionId, running, unconfirmed, notSent, report],
  );
  return null;
}

export function ConnectedAgentsNow({
  compact = false,
  hostClient,
  onNavigate,
}: {
  readonly compact?: boolean;
  readonly hostClient: HostClient;
  readonly onNavigate?: () => void;
}) {
  const context = useContext(ConnectedAgentsContext);
  if (!context || !context.sidebar.groups.length) return null;
  if (compact) {
    return (
      <CompactAgentsHeader
        dismissRecent={context.dismissRecent}
        hostClient={hostClient}
        onNavigate={onNavigate}
        sidebar={context.sidebar}
        stop={context.stop}
        stops={context.stops}
      />
    );
  }
  return (
    <InlineAgentsSection
      dismissRecent={context.dismissRecent}
      hostClient={hostClient}
      onNavigate={onNavigate}
      sidebar={context.sidebar}
      stop={context.stop}
      stops={context.stops}
    />
  );
}

function useStopSummary(
  sessions: readonly ConnectedAgentNow[],
  stops: ReadonlyMap<string, StopStatus>,
) {
  const stopping = sessions.some(({ sessionId }) => stops.get(sessionId)?.running);
  const remaining = sessions.filter(({ sessionId }) => stops.get(sessionId)?.unconfirmed);
  const notSent = new Set(
    sessions.flatMap(({ sessionId }) => {
      const message = stops.get(sessionId)?.notSent;
      return message ? [message] : [];
    }),
  );
  const warning = joinSentenceParts(
    [remaining.length ? stopWarning(remaining) : [], ...[...notSent].map((message) => [message])],
    " ",
  );
  return { stopping, warning };
}

function InlineAgentsSection({
  dismissRecent,
  hostClient,
  onNavigate,
  sidebar,
  stop,
  stops,
}: {
  readonly dismissRecent: () => void;
  readonly hostClient: HostClient;
  readonly onNavigate: (() => void) | undefined;
  readonly sidebar: ConnectedAgentsSidebarModel;
  readonly stop: (entries: readonly ConnectedAgentNow[]) => void;
  readonly stops: ReadonlyMap<string, StopStatus>;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const headingId = useId();
  const headlineId = useId();
  const homeName = useHostSelector(hostClient, selectHomeName);
  const devices = new Set(
    sidebar.stoppableSessions.flatMap(({ places }) =>
      places.flatMap(({ device }) => (device ? [device.name] : [])),
    ),
  );
  const deviceName = devices.size > 1 ? null : ([...devices][0] ?? homeName);
  const distinctions = useConnectedAgentRowDistinctions(
    hostClient,
    sidebar.stoppableSessions,
    deviceName,
  );
  const groupDistinctions = useConnectedAgentGroupDistinctions(hostClient, sidebar.groups);
  const { stopping, warning } = useStopSummary(sidebar.stoppableSessions, stops);
  const headline = isolatedPlainSentence(sidebar.headlineParts);
  const tone = sidebar.needsYouCount > 0 ? "needs-you" : sidebar.liveCount > 0 ? "live" : "recent";

  return (
    <>
      {/* Its headline, for the section's description: beside it, never read as one of its rows. */}
      {headline ? (
        <span className="visually-hidden" id={headlineId}>
          {headline}
        </span>
      ) : null}
      <section
        aria-describedby={headline ? headlineId : undefined}
        aria-labelledby={headingId}
        className={`agents-now agents-section${collapsed ? " is-collapsed" : ""}`}
        data-tone={tone}
      >
        <div className="agents-section__head">
          <button
            aria-expanded={!collapsed}
            className="agents-section__toggle"
            id={headingId}
            onClick={() => setCollapsed((value) => !value)}
            type="button"
          >
            <Icon name="chevron-down" />
            <span>Connected agents</span>
          </button>
          <div className="agents-section__meta">
            {sidebar.needsYouCount > 0 ? (
              <span className="agents-section__pill agents-section__pill--warn">
                {sidebar.needsYouCount} needs you
              </span>
            ) : sidebar.liveCount > 0 ? (
              <span className="agents-section__pill agents-section__pill--live">
                {sidebar.liveCount} live
              </span>
            ) : (
              <span className="agents-section__pill agents-section__pill--recent">Recent</span>
            )}
            {sidebar.onlyRecent ? (
              <button
                aria-label="Dismiss recent connected agents"
                className="icon-btn icon-btn--small agents-section__dismiss"
                onClick={dismissRecent}
                title="Dismiss"
                type="button"
              >
                <Icon name="close" />
              </button>
            ) : null}
          </div>
        </div>

        {collapsed ? (
          <button
            aria-label={headline || "Expand connected agents"}
            className="agents-section__collapsed"
            data-needs-you={sidebar.needsYouCount > 0 || undefined}
            data-live={sidebar.liveCount > 0 || undefined}
            onClick={() => setCollapsed(false)}
            type="button"
          >
            <span aria-hidden className="agents-now__marks">
              {sidebar.groups.slice(0, 3).map(({ connectionId, agent }) => (
                <AgentMark identity={agent} key={connectionId} />
              ))}
              {sidebar.groups.length > 3 ? <span>+{sidebar.groups.length - 3}</span> : null}
              {sidebar.liveCount > 0 && sidebar.needsYouCount === 0 ? (
                <span className="status-dot status-dot--running" />
              ) : null}
            </span>
            <span className="agents-section__collapsed-text">
              <SentenceText parts={sidebar.headlineParts} />
            </span>
          </button>
        ) : (
          <>
            <div className="agents-section__groups">
              {sidebar.groups.map((group) => (
                <AgentSidebarGroup
                  distinction={groupDistinctions.get(group.connectionId)}
                  distinctions={distinctions}
                  group={group}
                  key={group.connectionId}
                  onNavigate={onNavigate}
                  stop={stop}
                  stopping={stopping}
                />
              ))}
            </div>
            {sidebar.stoppableSessions.length > 1 ? (
              <div className="agents-section__foot">
                <button
                  className="agents-section__stop-all"
                  disabled={stopping}
                  onClick={() => stop(sidebar.stoppableSessions)}
                  type="button"
                >
                  Stop all
                </button>
              </div>
            ) : null}
          </>
        )}

        {warning.length ? (
          <p className="agents-now__inline-error" role="status">
            <SentenceText parts={warning} />
          </p>
        ) : null}
      </section>
    </>
  );
}

function AgentSidebarGroup({
  distinction,
  distinctions,
  group,
  onNavigate,
  stop,
  stopping,
}: {
  /** When this connection was made, where another group's agent reads the same. */
  readonly distinction: string | undefined;
  readonly distinctions: ReadonlyMap<string, string>;
  readonly group: ConnectedAgentSidebarGroup;
  readonly onNavigate: (() => void) | undefined;
  readonly stop: (entries: readonly ConnectedAgentNow[]) => void;
  readonly stopping: boolean;
}) {
  const visible = group.rows.slice(0, maxRowsPerAgent);
  const hiddenCount = group.rows.length - visible.length;
  const agentHref = `/settings/external-agents/${group.connectionId}`;

  return (
    <div className="agents-group">
      <div className="agents-group__head">
        <Link className="agents-group__link" onClick={onNavigate} to={agentHref}>
          <AgentMark identity={group.agent} />
          <span className="agents-group__name">
            <SentenceText parts={[connectedAgentNamePart(group.agent)]} quoteNames />
          </span>
          {distinction ? <span className="agents-group__distinction">{distinction}</span> : null}
          <Icon name="chevron-right" />
        </Link>
      </div>
      <ul className="agents-group__rows">
        {visible.map((row) => (
          <AgentSidebarRowItem
            distinction={row.kind !== "activity" ? distinctions.get(row.sessionId) : undefined}
            group={group}
            key={row.key}
            onNavigate={onNavigate}
            row={row}
            stop={stop}
            stopping={stopping}
          />
        ))}
        {hiddenCount > 0 ? (
          <li className="agents-group__more">
            <Link onClick={onNavigate} to={agentHref}>
              +{hiddenCount} more <Icon name="chevron-right" />
            </Link>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

function AgentSidebarRowItem({
  distinction,
  group,
  onNavigate,
  row,
  stop,
  stopping,
}: {
  readonly distinction: string | undefined;
  readonly group: ConnectedAgentSidebarGroup;
  readonly onNavigate: (() => void) | undefined;
  readonly row: ConnectedAgentSidebarRow;
  readonly stop: (entries: readonly ConnectedAgentNow[]) => void;
  readonly stopping: boolean;
}) {
  const openSessionTask = useOpenSessionTask();
  const navigate = useNavigate();

  if (row.kind === "needs-you") {
    const subParts: readonly SentencePart[] = joinSentenceParts([
      [workWords("now.row.needsYou")],
      ...row.placeLines,
      distinction ? [distinction] : [],
    ]);
    return (
      <li className="agents-row agents-row--needs-you" data-needs-you>
        <button
          aria-label={sessionActionLabel("work.review", group.agent, distinction)}
          className="agents-row__main"
          onClick={() => {
            onNavigate?.();
            openSessionTask(row.threadId, row.waiting);
          }}
          type="button"
        >
          <span aria-hidden className="agents-row__dot agents-row__dot--warn" />
          <span className="agents-row__body">
            <span className="agents-row__text" dir="auto">
              <SentenceText parts={row.actionParts} quoteNames={false} />
            </span>
            <span className="agents-row__sub">
              <SentenceText parts={subParts} quoteNames={false} />
            </span>
          </span>
        </button>
        <button
          aria-label={sessionActionLabel("work.stop", group.agent, distinction)}
          className="icon-btn icon-btn--small agents-row__stop"
          disabled={stopping}
          onClick={() => stop([row.entry])}
          title={workWords("tab.stop")}
          type="button"
        >
          <Icon name="stop" />
        </button>
      </li>
    );
  }

  if (row.kind === "hold") {
    const canOpen = !row.watchUnavailable;
    const subParts: readonly SentencePart[] = joinSentenceParts([
      [row.placeLines.length ? "Live" : row.visual ? "Live · Watch" : "Live"],
      ...row.placeLines,
      distinction ? [distinction] : [],
    ]);
    return (
      <li className="agents-row agents-row--hold">
        {canOpen ? (
          <button
            aria-label={sessionActionLabel("work.watch", group.agent, distinction)}
            className="agents-row__main"
            onClick={() => {
              onNavigate?.();
              openSessionTask(row.threadId);
            }}
            type="button"
          >
            <span aria-hidden className="agents-row__dot agents-row__dot--live" />
            <span className="agents-row__body">
              <span className="agents-row__text" dir="auto">
                <SentenceText parts={row.actionParts} quoteNames={false} />
              </span>
              <span className="agents-row__sub">
                <SentenceText parts={subParts} quoteNames={false} />
              </span>
            </span>
          </button>
        ) : (
          <div className="agents-row__main agents-row__main--static">
            <span aria-hidden className="agents-row__dot agents-row__dot--live" />
            <span className="agents-row__body">
              <span className="agents-row__text" dir="auto">
                <SentenceText parts={row.actionParts} quoteNames={false} />
              </span>
              <span className="agents-row__sub">
                <SentenceText parts={subParts} quoteNames={false} />
              </span>
            </span>
          </div>
        )}
        <button
          aria-label={sessionActionLabel("work.stop", group.agent, distinction)}
          className="icon-btn icon-btn--small agents-row__stop"
          disabled={stopping}
          onClick={() => stop([row.entry])}
          title={workWords("tab.stop")}
          type="button"
        >
          <Icon name="stop" />
        </button>
      </li>
    );
  }

  const targetHref =
    row.destination.kind === "task"
      ? `/tasks/${row.destination.threadId}`
      : `/settings/external-agents/${row.destination.connectionId}`;

  return (
    <li className="agents-row agents-row--activity" data-live={row.live || undefined}>
      <button
        className="agents-row__main"
        onClick={() => {
          onNavigate?.();
          void navigate(targetHref);
        }}
        type="button"
      >
        <span
          aria-hidden
          className={`agents-row__dot ${row.live ? "agents-row__dot--live" : "agents-row__dot--recent"}`}
        />
        <span className="agents-row__text" dir="auto">
          {row.text}
        </span>
        <span className="agents-row__time">{row.timeLabel}</span>
      </button>
    </li>
  );
}

/** Header pill + popover used only when the sidebar itself is collapsed or hidden on narrow viewports. */
function CompactAgentsHeader({
  dismissRecent,
  hostClient,
  onNavigate,
  sidebar,
  stop,
  stops,
}: {
  readonly dismissRecent: () => void;
  readonly hostClient: HostClient;
  readonly onNavigate: (() => void) | undefined;
  readonly sidebar: ConnectedAgentsSidebarModel;
  readonly stop: (entries: readonly ConnectedAgentNow[]) => void;
  readonly stops: ReadonlyMap<string, StopStatus>;
}) {
  const panelId = useId();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const homeName = useHostSelector(hostClient, selectHomeName);
  const devices = new Set(
    sidebar.stoppableSessions.flatMap(({ places }) =>
      places.flatMap(({ device }) => (device ? [device.name] : [])),
    ),
  );
  const deviceName = devices.size > 1 ? null : ([...devices][0] ?? homeName);
  const distinctions = useConnectedAgentRowDistinctions(
    anchor ? hostClient : null,
    sidebar.stoppableSessions,
    deviceName,
  );
  const groupDistinctions = useConnectedAgentGroupDistinctions(
    anchor ? hostClient : null,
    sidebar.groups,
  );
  const { stopping, warning } = useStopSummary(sidebar.stoppableSessions, stops);
  const close = () => setAnchor(null);
  const leave = () => {
    close();
    onNavigate?.();
  };
  const headline = isolatedPlainSentence(sidebar.headlineParts) || "Connected agents";
  const needsYou = sidebar.needsYouCount > 0;
  const live = sidebar.liveCount > 0;

  return (
    <div className="agents-now agents-now--compact">
      <button
        aria-controls={anchor ? panelId : undefined}
        aria-expanded={anchor !== null}
        aria-haspopup="dialog"
        aria-label={headline}
        className="side-task__main agents-now__trigger"
        data-live={live || undefined}
        data-needs-you={needsYou || undefined}
        onClick={(event) => {
          if (anchor) close();
          else setAnchor(event.currentTarget);
        }}
        title={headline}
        type="button"
      >
        <span aria-hidden className="agents-now__marks">
          {sidebar.groups.slice(0, 3).map(({ connectionId, agent }) => (
            <AgentMark identity={agent} key={connectionId} />
          ))}
          {sidebar.groups.length > 3 ? <span>+{sidebar.groups.length - 3}</span> : null}
          {live && !needsYou ? <span className="status-dot status-dot--running" /> : null}
        </span>
        <span aria-hidden>{sidebar.groups.length}</span>
      </button>
      {anchor ? (
        <Popover
          anchor={anchor}
          below
          className="agents-now-panel"
          id={panelId}
          label="Connected agents"
          onClose={close}
          role="dialog"
        >
          <div className="agents-now-panel__header">
            <h2>Connected agents</h2>
            {deviceName ? <OutsideName value={deviceName} /> : null}
          </div>
          <div className="agents-section__groups agents-now-panel__groups">
            {sidebar.groups.map((group) => (
              <AgentSidebarGroup
                distinction={groupDistinctions.get(group.connectionId)}
                distinctions={distinctions}
                group={group}
                key={group.connectionId}
                onNavigate={leave}
                stop={stop}
                stopping={stopping}
              />
            ))}
          </div>
          {warning.length ? (
            <p className="agents-now-panel__error" role="status">
              <SentenceText parts={warning} />
            </p>
          ) : null}
          <div className="agents-now-panel__footer">
            {sidebar.hasStoppable ? (
              <button
                className="btn btn--small agents-now-panel__stop-all"
                disabled={stopping}
                onClick={() => stop(sidebar.stoppableSessions)}
                type="button"
              >
                Stop all
              </button>
            ) : sidebar.onlyRecent ? (
              <button
                className="btn btn--small"
                onClick={() => {
                  dismissRecent();
                  close();
                }}
                type="button"
              >
                Dismiss
              </button>
            ) : null}
            <Link onClick={leave} to="/settings/external-agents">
              All connected agents <Icon name="chevron-right" />
            </Link>
          </div>
        </Popover>
      ) : null}
    </div>
  );
}

function stopWarning(remaining: readonly ConnectedAgentNow[]): readonly SentencePart[] {
  const agents = new Map(remaining.map(({ connectionId, agent }) => [connectionId, agent]));
  return [
    "Couldn’t confirm Stop for ",
    ...[...agents.values()].flatMap((agent, index) => [
      ...(index ? [", "] : []),
      connectedAgentNamePart(agent),
    ]),
    ".",
  ];
}
