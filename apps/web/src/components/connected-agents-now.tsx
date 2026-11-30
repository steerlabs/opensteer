import { hostsDeployment } from "@opensteer/client/computers";
import {
  connectedAgentNamePart,
  connectedAgentNowRow,
  isolatedPlainSentence,
  joinSentenceParts,
  type ConnectedAgentNow,
  type HostClient,
  type HostSnapshot,
  type SentencePart,
  workWords,
} from "@opensteer/client/host";
import {
  useConnectedAgentWork,
  useConnectedAgentRowDistinctions,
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
import { Link } from "react-router";
import { OutsideName, SentenceText } from "../ui/address-text.js";
import { sessionActionLabel, useOpenSessionTask, useStopSession } from "./agent-work.js";
import { Icon } from "./icon.js";
import { Popover } from "./popover.js";
import { AgentMark } from "./settings/agent-mark.js";

const selectHomeName = (snapshot: HostSnapshot) =>
  snapshot.machines.find(hostsDeployment)?.name ?? null;

type SessionStop = ReturnType<typeof useStopSession>;
type StopStatus = Pick<SessionStop, "running" | "unconfirmed"> & {
  readonly notSent: string | null;
};
type ReportStop = (sessionId: string, state: StopStatus | null) => void;
type AgentsView = ReturnType<typeof useConnectedAgentWork>["view"];

const ConnectedAgentsContext = createContext<{
  readonly view: AgentsView;
  readonly stops: ReadonlyMap<string, StopStatus>;
  readonly stop: (entries: readonly ConnectedAgentNow[]) => void;
} | null>(null);

/** One action per session, above the sidebar and header so moving the control keeps its outcome. */
export function ConnectedAgentsProvider({
  hostClient,
  children,
}: {
  readonly hostClient: HostClient;
  readonly children: ReactNode;
}) {
  // What each agent does now is the Home's live record; no session's history is read for it.
  const { view } = useConnectedAgentWork(hostClient, undefined, false);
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
  const value = useMemo(() => ({ view, stops, stop }), [view, stops, stop]);
  return (
    <ConnectedAgentsContext value={value}>
      {view.agents.map((entry) => (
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
  const work = useContext(ConnectedAgentsContext);
  // Only what works or waits on the person now; a quiet session is on its agent's page.
  const agents = useMemo(
    () => work?.view.agents.filter(({ state }) => state !== "quiet") ?? [],
    [work?.view.agents],
  );
  if (!work?.view.headline || !agents.length) return null;
  return (
    <ActiveAgents
      agents={agents}
      compact={compact}
      detailParts={work.view.detailParts}
      headlineParts={work.view.headlineParts}
      hostClient={hostClient}
      onNavigate={onNavigate}
      stop={work.stop}
      stops={work.stops}
    />
  );
}

function ActiveAgents({
  agents,
  compact,
  detailParts,
  headlineParts,
  hostClient,
  onNavigate,
  stop,
  stops,
}: {
  readonly agents: readonly ConnectedAgentNow[];
  readonly compact: boolean;
  readonly detailParts: AgentsView["detailParts"];
  readonly headlineParts: AgentsView["headlineParts"];
  readonly hostClient: HostClient;
  readonly onNavigate: (() => void) | undefined;
  readonly stop: (entries: readonly ConnectedAgentNow[]) => void;
  readonly stops: ReadonlyMap<string, StopStatus>;
}) {
  const openSessionTask = useOpenSessionTask();
  const panelId = useId();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const homeName = useHostSelector(hostClient, selectHomeName);
  const devices = new Set(
    agents.flatMap(({ places }) => places.flatMap(({ device }) => (device ? [device.name] : []))),
  );
  const deviceName = devices.size > 1 ? null : ([...devices][0] ?? homeName);
  const distinctions = useConnectedAgentRowDistinctions(
    anchor ? hostClient : null,
    agents,
    deviceName,
  );
  const stopping = agents.some(({ sessionId }) => stops.get(sessionId)?.running);
  const remaining = agents.filter(({ sessionId }) => stops.get(sessionId)?.unconfirmed);
  const notSent = new Set(
    agents.flatMap(({ sessionId }) => {
      const message = stops.get(sessionId)?.notSent;
      return message ? [message] : [];
    }),
  );
  const warning = joinSentenceParts(
    [remaining.length ? stopWarning(remaining) : [], ...[...notSent].map((message) => [message])],
    " ",
  );
  const close = () => setAnchor(null);
  const leave = () => {
    close();
    onNavigate?.();
  };
  const first = agents[0]!;
  const oneWorking = !compact && agents.length === 1 && first.state === "working";
  const connections = new Map(agents.map(({ connectionId, agent }) => [connectionId, agent]));
  const marks =
    !compact && first.state === "needs-you"
      ? new Map(
          agents
            .filter(({ state }) => state === "needs-you")
            .map(({ connectionId, agent }) => [connectionId, agent]),
        )
      : connections;
  const headline = isolatedPlainSentence(headlineParts);
  return (
    <div className={compact ? "agents-now agents-now--compact" : "agents-now side-task is-open"}>
      <button
        aria-controls={anchor ? panelId : undefined}
        aria-expanded={anchor !== null}
        aria-haspopup="dialog"
        aria-label={headline}
        className="side-task__main agents-now__trigger"
        data-needs-you={first.state === "needs-you" || undefined}
        data-single-agent={connections.size === 1 || undefined}
        onClick={(event) => {
          if (anchor) close();
          else setAnchor(event.currentTarget);
        }}
        title={headline}
        type="button"
      >
        <span aria-hidden className="agents-now__marks">
          {[...marks].slice(0, 3).map(([connectionId, agent]) => (
            <AgentMark identity={agent} key={connectionId} />
          ))}
          {marks.size > 3 ? <span>+{marks.size - 3}</span> : null}
          {oneWorking ? <span className="status-dot status-dot--running" /> : null}
        </span>
        {compact ? (
          <span aria-hidden>{connections.size}</span>
        ) : (
          <>
            <span aria-hidden className="agents-now__headline">
              {connections.size === 1 ? (
                <>
                  <span className="agents-now__headline-line agents-now__headline-name">
                    <SentenceText parts={headlineParts.slice(0, 1)} quoteNames />
                  </span>
                  <span className="agents-now__headline-line agents-now__headline-detail">
                    <SentenceText parts={detailParts} quoteNames={false} />
                  </span>
                </>
              ) : (
                <SentenceText parts={headlineParts} />
              )}
            </span>
            {oneWorking ? null : <Icon name="chevron-down" />}
          </>
        )}
      </button>
      {oneWorking ? (
        <button
          aria-label={sessionActionLabel("work.stop", first.agent)}
          className="icon-btn icon-btn--small agents-now__quick-stop"
          disabled={stopping}
          onClick={() => stop([first])}
          title={workWords("tab.stop")}
          type="button"
        >
          <Icon name="stop" />
        </button>
      ) : null}
      {!anchor && warning.length ? (
        <span className="agents-now__inline-error" role="status">
          <SentenceText parts={warning} />
        </span>
      ) : null}
      {anchor ? (
        <Popover
          anchor={anchor}
          below
          className="agents-now-panel"
          id={panelId}
          label="On your computer now"
          onClose={close}
          role="dialog"
        >
          <div className="agents-now-panel__header">
            <h2>On your computer now</h2>
            {deviceName ? <OutsideName value={deviceName} /> : null}
          </div>
          <ul className="agents-now-panel__list">
            {agents.map((entry) => {
              const { agent, waiting } = entry;
              const connected = distinctions.get(entry.sessionId);
              const row = connectedAgentNowRow(entry, deviceName, connected);
              const action = row.needsYou ? "Review" : "Watch";
              const actionLabel = (key: "work.stop" | "work.watch" | "work.review") =>
                sessionActionLabel(key, agent, connected);
              return (
                <li
                  className="agents-now-panel__row"
                  data-needs-you={entry.state === "needs-you" || undefined}
                  key={entry.sessionId}
                >
                  <AgentMark identity={agent} />
                  <div className="agents-now-panel__detail">
                    <div className="agents-now-panel__where">
                      <strong>
                        <SentenceText parts={row.nameParts} quoteNames />
                      </strong>
                      {row.placeLines.map((parts, index) => (
                        <span key={index}>
                          <SentenceText parts={parts} quoteNames={false} />
                        </span>
                      ))}
                    </div>
                    {entry.action ? (
                      <div dir="auto">
                        <SentenceText parts={entry.actionParts} quoteNames={false} />
                      </div>
                    ) : null}
                    {connected ? <div>{connected}</div> : null}
                  </div>
                  <div className="agents-now-panel__actions">
                    {row.primaryAction ? (
                      <button
                        aria-label={actionLabel(row.primaryAction)}
                        className={`btn btn--small${waiting ? " btn--primary" : ""}`}
                        onClick={() => {
                          leave();
                          openSessionTask(entry.threadId, waiting);
                        }}
                        type="button"
                      >
                        {action}
                      </button>
                    ) : null}
                    <button
                      aria-label={actionLabel("work.stop")}
                      className="btn btn--small"
                      disabled={stopping}
                      onClick={() => stop([entry])}
                      type="button"
                    >
                      {workWords("tab.stop")}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
          {warning.length ? (
            <p className="agents-now-panel__error" role="status">
              <SentenceText parts={warning} />
            </p>
          ) : null}
          <div className="agents-now-panel__footer">
            <button
              className="btn btn--small agents-now-panel__stop-all"
              disabled={stopping}
              onClick={() => stop(agents)}
              type="button"
            >
              Stop all
            </button>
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
