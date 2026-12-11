import {
  agentWords,
  connectedAgentDistinctions,
  connectedAgentRosterName,
  agentHistoryDayLabel,
  agentHistoryLastAt,
  formatTimeAgo,
  requestScope,
  workClock,
  workWords,
  type AgentDock,
  type AgentHistoryItem,
  type HostClient,
} from "@opensteer/client/host";
import { useAgentView, useMinuteClock } from "@opensteer/client/react";
import { AgentConnectionIdSchema, type AgentConnectionId } from "@opensteer/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { ActionLine } from "./action-line.js";
import { TraceStretch, agentActionLabel } from "./agent-work.js";
import { useShell } from "./app-shell.js";
import { Icon } from "./icon.js";
import { RequestStack, useDockedRequests } from "./input-surface.js";
import { Unavailable } from "./references/unavailable.js";
import { AgentMark } from "./settings/agent-mark.js";
import { SidebarRestoreButton } from "./sidebar-chrome.js";
import { actionLine } from "./use-action.js";
import { watchAgent } from "./workspace/open-agent-watch.js";
import { DrawerButton } from "./workspace/place-stage.js";
import { useWorkspace } from "./workspace/workspace-context.js";
import { SentenceText } from "../ui/address-text.js";

export function AgentViewRoute() {
  const { connectionId } = useParams();
  const { hostClient } = useShell();
  const navigate = useNavigate();
  const parsed = AgentConnectionIdSchema.safeParse(connectionId);
  if (!parsed.success)
    return (
      <div className="thread agent-view">
        <Unavailable onBack={() => void navigate("/")} />
      </div>
    );
  return <AgentView client={hostClient} connectionId={parsed.data} key={parsed.data} />;
}

/** How near the end the reader must be for new work to keep the view at the end. */
const followSlack = 80;

/** The request a notification or Needs you sent the person to, carried in the entry's state. */
export function focusedRequest(state: unknown): string | null {
  return typeof state === "object" &&
    state !== null &&
    "focusRequest" in state &&
    typeof state.focusRequest === "string"
    ? state.focusRequest
    : null;
}

/**
 * A connected agent's one view: everything it did here, oldest first, one day after another,
 * then what it asks now and how it stands. The person steers the agent from its own app, so the
 * foot holds its state with Stop or Resume and Watch, never a box to type in. Its access and
 * connection live in Settings, one press away under Access.
 */
function AgentView({
  client,
  connectionId,
}: {
  readonly client: HostClient;
  readonly connectionId: AgentConnectionId;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const { drawer, nav, work: docked } = useWorkspace();
  const minute = useMinuteClock(true);
  const today = new Date(minute);
  const view = useAgentView(client, connectionId);
  const { agents, connection, history, dock } = view;
  const scope = requestScope({ kind: "agent", connectionId });
  const items = useDockedRequests(
    client,
    scope,
    view.asks.map(({ request }) => request),
    false,
  );
  const [chosen, setChosen] = useState<string | null>(null);
  const focus = focusedRequest(location.state);
  useEffect(() => setChosen(focus), [focus, location.key]);
  const openId =
    items.find((item) => item.surface.request.id === chosen)?.surface.request.id ??
    items[0]?.surface.request.id ??
    null;

  // The view keeps to the end while the reader is there, as a task's transcript does.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const atEnd = useRef(true);
  const lastKey = history.days.at(-1)?.items.at(-1)?.key ?? null;
  const stepCount = history.days.reduce(
    (sum, day) =>
      sum +
      day.items.reduce(
        (count, item) => count + (item.kind === "stretch" ? item.stretch.steps.length : 1),
        0,
      ),
    0,
  );
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node && atEnd.current) node.scrollTop = node.scrollHeight;
  }, [lastKey, stepCount, items.length]);

  if (!connection || !dock) {
    if (agents.connections === null && !agents.readFailed && !agents.error)
      return (
        <div className="thread agent-view">
          <p className="work-trace__empty" role="status">
            {agentWords("common.loading")}
          </p>
        </div>
      );
    return (
      <div className="thread agent-view">
        <Unavailable onBack={() => void navigate("/")} />
      </div>
    );
  }

  const name = connectedAgentRosterName(dock.agent);
  const distinction =
    connectedAgentDistinctions(agents.connections ?? []).get(connectionId) ?? null;
  const settingsPath = `/settings/external-agents/${encodeURIComponent(connectionId)}`;
  const headerState =
    dock.state === "asking"
      ? "Asking"
      : dock.state === "stopped"
        ? agentWords("agent.status.stopped")
        : null;

  return (
    <div className="thread agent-view">
      <header className="conv-header">
        <div className="conv-header__bar">
          {docked ? null : drawer ? <DrawerButton /> : <SidebarRestoreButton />}
          <span className="conv-header__mark">
            <AgentMark identity={dock.agent} />
          </span>
          <div className="conv-header__text">
            <h1 className="conv-header__title" tabIndex={-1}>
              <span className="conv-header__name" title={name.text}>
                <SentenceText parts={name.parts} quoteNames={false} />
                {distinction ? (
                  <span className="conv-header__distinction">{distinction}</span>
                ) : null}
              </span>
            </h1>
          </div>
          <div className="conv-header__end">
            {headerState ? <span className="conv-header__state">{headerState}</span> : null}
            <button
              aria-label="Access"
              className="icon-btn conv-header__access"
              onClick={() => void navigate(settingsPath)}
              title="Access"
              type="button"
            >
              <Icon name="shield" />
            </button>
          </div>
        </div>
      </header>

      <div className="thread__body">
        <div className="thread__conversation">
          <div
            className="transcript-scroll"
            onScroll={(event) => {
              const node = event.currentTarget;
              atEnd.current = node.scrollHeight - node.scrollTop - node.clientHeight <= followSlack;
            }}
            ref={scrollRef}
          >
            <div
              aria-label={`${name.text}’s activity`}
              aria-live="polite"
              className="transcript agent-view__log"
              role="log"
            >
              {history.more ? (
                <button
                  aria-busy={history.more.disabled}
                  className="transcript__earlier"
                  disabled={history.more.disabled}
                  onClick={() => {
                    atEnd.current = false;
                    view.showEarlier();
                  }}
                  type="button"
                >
                  {history.more.disabled ? (
                    <span aria-hidden="true" className="spinner" />
                  ) : (
                    <Icon name="arrow-up" />
                  )}
                  <span className="transcript__earlier-label">{history.more.label}</span>
                </button>
              ) : null}
              {history.moreFailed ? (
                <p className="work-trace__empty" role="alert">
                  Couldn’t load earlier activity.
                </p>
              ) : null}
              {history.failed ? (
                <Unavailable inline onRetry={view.retry} unloaded="this agent’s activity" />
              ) : history.loading ? (
                <p className="work-trace__empty" role="status">
                  {workWords("work.activityLoading")}
                </p>
              ) : history.empty && items.length === 0 ? (
                <p className="work-trace__empty">{workWords("work.activityEmpty")}</p>
              ) : null}
              {history.days.map((day) => {
                const label = agentHistoryDayLabel(day, today);
                return (
                  <section aria-label={label} className="work-trace agent-view__day" key={day.day}>
                    <h2 className="agent-view__day-label">{label}</h2>
                    {day.items.map((item) => (
                      <HistoryItem item={item} key={item.key} />
                    ))}
                  </section>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      <div className="composer-dock">
        <RequestStack
          disabled={false}
          items={items}
          onOpen={setChosen}
          openId={openId}
          scope={scope}
        />
        <AgentDockBar
          busy={view.controlBusy}
          dock={dock}
          distinction={distinction}
          lastAt={agentHistoryLastAt(history)}
          minute={minute}
          onControl={() => void (dock.control?.kind === "resume" ? view.resume() : view.stop())}
          onWatch={dock.watch ? () => watchAgent(nav, client, connectionId) : null}
          // What Stop or Resume came to when it did not go through; a list that could not be
          // read says so on its own.
          issue={agents.issue && !agents.readFailed ? actionLine(agents.issue, null) : null}
        />
      </div>
    </div>
  );
}

function HistoryItem({ item }: { readonly item: AgentHistoryItem }) {
  if (item.kind === "stretch") return <TraceStretch stretch={item.stretch} />;
  const { row } = item;
  return (
    <div className="work-trace__stretch agent-view__command">
      <div className="trace-place work-trace__place">
        <span className="trace-place__stop">
          <Icon name="list" />
        </span>
        <span className="trace-place__title">{row.action}</span>
        <span className={`chip chip--${row.outcome.tone === "busy" ? "muted" : row.outcome.tone}`}>
          {row.outcome.label}
        </span>
      </div>
    </div>
  );
}

/** The time, each second while `active`: for a clock that counts a step under way. */
function useSecondClock(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * Where a composer would be: one thin line saying how the agent stands, how long its step has
 * run (or when it last worked), Watch while its work holds a place this app can show, and Stop
 * whenever it is connected and not stopped, Resume while stopped (`agentDock`). Nothing to type:
 * that is said to assistive technology.
 */
function AgentDockBar({
  busy,
  dock,
  distinction,
  issue,
  lastAt,
  minute,
  onControl,
  onWatch,
}: {
  readonly busy: boolean;
  readonly dock: AgentDock;
  readonly distinction: string | null;
  readonly issue: ReturnType<typeof actionLine> | null;
  /** When the history last saw it work, for a quiet line with no time of its own. */
  readonly lastAt: string | null;
  readonly minute: number;
  readonly onControl: () => void;
  readonly onWatch: (() => void) | null;
}) {
  const { status, control } = dock;
  const since = status.since;
  const second = useSecondClock(since !== null);
  const at = status.at ?? (dock.state === "quiet" ? lastAt : null);
  const time =
    since !== null
      ? workClock(since, new Date(second))
      : at
        ? formatTimeAgo(at, new Date(minute))
        : null;
  return (
    <div aria-description={dock.noComposer} className="agent-dock" title={dock.noComposer}>
      <div className="agent-dock__row">
        <span aria-hidden className={`agent-dock__dot agent-dock__dot--${status.tone}`} />
        <span aria-live="polite" className="agent-dock__status" role="status">
          <SentenceText
            parts={status.parts}
            {...(status.plainNames ? { quoteNames: false } : {})}
          />
        </span>
        {time ? (
          <span className="agent-dock__time" {...(since === null ? {} : { "aria-hidden": true })}>
            {time}
          </span>
        ) : null}
        {onWatch ? (
          <button
            aria-label={agentActionLabel("work.watch", dock.agent, distinction ?? undefined)}
            className="btn btn--small btn--ghost agent-dock__watch"
            onClick={onWatch}
            type="button"
          >
            <Icon name="eye" />
            {agentWords("agent.watch")}
          </button>
        ) : null}
        {control ? (
          <button
            aria-label={agentActionLabel(
              control.kind === "stop" ? "work.stop" : "work.resume",
              dock.agent,
              distinction ?? undefined,
            )}
            className={`btn btn--small btn--ghost agent-dock__${control.kind}`}
            disabled={busy}
            onClick={onControl}
            title={control.detail}
            type="button"
          >
            <Icon name={control.kind === "stop" ? "stop" : "arrow-right"} />
            {control.word}
          </button>
        ) : null}
      </div>
      {issue ? <ActionLine line={issue} wrap /> : null}
    </div>
  );
}
