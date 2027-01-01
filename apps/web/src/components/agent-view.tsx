import { useMinuteClock } from "../ui-utils.js";
import { useSecondClock } from "../second-clock.js";
import { AccessReceipt } from "./access/receipt.js";
import {
  agentWords,
  connectedAgentDistinctions,
  connectedAgentRosterName,
  agentHistoryDayLabel,
  agentDockTime,
  requestScope,
  workClock,
  workWords,
  type AgentDock,
  type HostClient,
} from "@opensteer/client/host";
import { useAgentView } from "@opensteer/client/react";
import { AgentConnectionIdSchema, type AgentConnectionId } from "@opensteer/core";
import { useEffect, useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { ActionLine } from "./action-line.js";
import { AgentHoldings } from "./agent-holdings.js";
import { TraceStretch, agentActionLabel } from "./agent-work.js";
import { useShell } from "./app-shell.js";
import { EarlierButton } from "./earlier-button.js";
import { Icon } from "./icon.js";
import { RequestStack, useRequestDock } from "./input-surface.js";
import { Unavailable } from "./references/unavailable.js";
import { AgentMark } from "./settings/agent-mark.js";
import { SidebarRestoreButton } from "./sidebar-chrome.js";
import { actionLine } from "./use-action.js";
import { watchAgent } from "./workspace/open-agent-watch.js";
import { focusedRequest } from "./workspace/navigation.js";
import { DrawerButton } from "./workspace/drawer-button.js";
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

/**
 * A connected agent's one view: everything it did here, oldest first, one day after another,
 * then what it asks now, the tabs and tasks it is at, and how it stands. The person steers the agent from its own app, so the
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
  const minute = useMinuteClock();
  const today = new Date(minute);
  const focus = focusedRequest(location.state);
  const view = useAgentView(client, connectionId, { requestId: focus });
  const { agents, connection, history, dock } = view;
  const { holdings } = view;
  const scope = requestScope({ kind: "agent", connectionId });
  const { items, openId, setOpenId, question } = useRequestDock(
    client,
    scope,
    view.asks.map(({ request }) => request),
  );
  useEffect(() => setOpenId(focus), [focus, location.key, setOpenId]);
  const shown = Boolean(connection && dock);
  const questions = useRef<HTMLDivElement>(null);
  const questionId = question?.surface.request.id;
  useEffect(() => {
    if (!shown || focus === null || focus !== questionId) return;
    // Let the dock open before focusing the question itself. Leave the answers alone.
    const frame = requestAnimationFrame(() => {
      if (!nav.takeQuestionFocus(focus)) return;
      const panel = questions.current?.querySelector<HTMLElement>(
        `fieldset[tabindex="-1"][data-request-id="${CSS.escape(focus)}"]`,
      );
      if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus, location.key, nav.takeQuestionFocus, questionId, shown]);

  // The view keeps to the end while the reader is there, as a task's transcript does.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const earlierRef = useRef<HTMLButtonElement | null>(null);
  const firstDateRef = useRef<HTMLHeadingElement | null>(null);
  const pagingWithKeyboard = useRef(false);
  const atEnd = useRef(true);
  const lastKey = history.days.at(-1)?.items.at(-1)?.key ?? null;
  const stepCount = history.days.reduce(
    (sum, day) => sum + day.items.reduce((count, item) => count + item.steps.length, 0),
    0,
  );
  // Its history can be there before the place that shows it, and an opened list takes room there.
  const listed = view.disclosure?.expanded ?? false;
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node && atEnd.current) node.scrollTop = node.scrollHeight;
  }, [shown, listed, lastKey, stepCount, items.length]);
  // Paging can move the control to a different day or remove it on the last page.
  useLayoutEffect(() => {
    if (!pagingWithKeyboard.current || history.more?.disabled) return;
    pagingWithKeyboard.current = false;
    if (document.activeElement === document.body)
      (earlierRef.current ?? firstDateRef.current)?.focus({ preventScroll: true });
  }, [history]);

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
  const earlier = history.more ? (
    <EarlierButton
      className="agent-view__earlier"
      page={history.more}
      onClick={(event) => {
        atEnd.current = false;
        pagingWithKeyboard.current = event.detail === 0;
        view.showEarlier();
      }}
      ref={earlierRef}
    />
  ) : null;
  const earlierIssue = history.more?.issue ? (
    <p className="agent-view__earlier-issue" role="alert">
      {history.more.issue}
    </p>
  ) : null;

  return (
    <div className="thread agent-view">
      <header className="conv-header">
        <div className="conv-header__bar">
          {docked ? null : drawer ? <DrawerButton /> : <SidebarRestoreButton />}
          <span className="conv-header__mark">
            <AgentMark identity={dock.agent} size={20} />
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
            {view.access.length > 0 && (
              <button
                className="conv-header__access"
                type="button"
                onClick={() => void navigate(settingsPath)}
              >
                <SentenceText parts={view.access} quoteNames={false} />
              </button>
            )}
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
              {history.days.length === 0 ? (
                <>
                  {earlier}
                  {earlierIssue}
                </>
              ) : null}
              {history.failed ? (
                <Unavailable inline onRetry={view.retry} unloaded="this agent’s activity" />
              ) : history.loading ? (
                <p className="work-trace__empty" role="status">
                  {workWords("work.activityLoading")}
                </p>
              ) : history.empty && !view.receipt && items.length === 0 ? (
                <p className="work-trace__empty">{workWords("work.activityEmpty")}</p>
              ) : null}
              {history.days.map((day, index) => {
                const label = agentHistoryDayLabel(day, today);
                return (
                  <section aria-label={label} className="work-trace agent-view__day" key={day.day}>
                    <div className="agent-view__day-head">
                      <h2
                        className="agent-view__day-label"
                        ref={index === 0 ? firstDateRef : null}
                        tabIndex={-1}
                      >
                        {label}
                      </h2>
                      {index === 0 ? earlier : null}
                    </div>
                    {index === 0 ? earlierIssue : null}
                    {day.items.map((item) => (
                      <TraceStretch
                        client={client}
                        connectionId={connectionId}
                        stretch={item}
                        key={item.key}
                      />
                    ))}
                  </section>
                );
              })}
              {view.receipt && <AccessReceipt card={view.receipt} />}
            </div>
          </div>
        </div>
      </div>

      <div className="composer-dock" ref={questions}>
        <RequestStack
          disabled={false}
          items={items}
          onOpen={setOpenId}
          openId={openId}
          scope={scope}
        />
        {view.disclosure?.expanded && <AgentHoldings client={client} holdings={holdings} />}
        <AgentDockBar
          connectionId={connectionId}
          disclosure={view.disclosure}
          busy={view.controlBusy}
          dock={dock}
          distinction={distinction}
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

function WorkTime({ since }: { since: string }) {
  return workClock(since, new Date(useSecondClock()));
}

/**
 * Where a composer would be: one thin line saying how the agent stands, how long its step has
 * run (or when it last worked), Watch while its work holds a place this app can show, and Stop
 * whenever it is connected and not stopped, Resume while stopped (`agentDock`). Nothing to type:
 * that is said to assistive technology.
 */
function AgentDockBar({
  connectionId,
  busy,
  dock,
  disclosure,
  distinction,
  issue,
  minute,
  onControl,
  onWatch,
}: {
  readonly busy: boolean;
  readonly dock: AgentDock;
  readonly connectionId: string;
  readonly disclosure: ReturnType<typeof useAgentView>["disclosure"];
  readonly distinction: string | null;
  readonly issue: ReturnType<typeof actionLine> | null;
  readonly minute: number;
  readonly onControl: () => void;
  readonly onWatch: (() => void) | null;
}) {
  const { status, control } = dock;
  const since = status.since;
  const time =
    since !== null ? <WorkTime since={since} /> : agentDockTime(status, new Date(minute));
  const watch = agentActionLabel("work.watch", dock.agent, distinction ?? undefined);
  const toggle = disclosure && (
    <button
      type="button"
      className="agent-dock__toggle"
      aria-expanded={disclosure.expanded}
      onClick={disclosure.toggle}
    >
      {disclosure.label}
      <Icon name={disclosure.expanded ? "chevron-down" : "chevron-up"} />
    </button>
  );
  return (
    <div aria-description={dock.noComposer} className="agent-dock" title={dock.noComposer}>
      <div className="agent-dock__row" data-state={dock.state}>
        <div className="agent-dock__activity">
          <span aria-hidden className={`agent-dock__dot agent-dock__dot--${status.tone}`} />
          <span aria-live="polite" className="agent-dock__status" role="status">
            <SentenceText
              parts={status.parts}
              {...(status.plainNames ? { quoteNames: false } : {})}
            />
            {status.place && (
              <span className="agent-dock__place">
                {" "}
                <SentenceText parts={status.place} quoteNames={false} />
              </span>
            )}
          </span>
          {status.more && <span className="agent-dock__more">{status.more}</span>}
          {time ? (
            <span className="agent-dock__time" {...(since === null ? {} : { "aria-hidden": true })}>
              {time}
            </span>
          ) : null}
        </div>
        {toggle}
        {onWatch ? (
          <button
            aria-label={watch}
            title={watch}
            className="btn btn--small btn--ghost agent-dock__watch"
            onClick={onWatch}
            type="button"
          >
            <Icon name="eye" />
            <span className="agent-dock__watch-word">{agentWords("agent.watch")}</span>
          </button>
        ) : null}
        {control ? (
          <button
            key={connectionId + control.kind}
            aria-label={agentActionLabel(
              control.kind === "stop" ? "work.stop" : "work.resume",
              dock.agent,
              distinction ?? undefined,
            )}
            className={`btn btn--small btn--ghost agent-dock__${control.kind}`}
            disabled={busy}
            onClick={(event) => {
              if (control.kind !== "resume" || event.detail <= 1) onControl();
            }}
            title={control.detail}
            type="button"
          >
            <Icon name={control.kind === "stop" ? "stop" : "arrow-right"} />
            <span className="agent-dock__words">
              {control.word}{" "}
              <span className="agent-dock__name">
                <SentenceText
                  parts={connectedAgentRosterName(dock.agent).parts}
                  quoteNames={false}
                />
              </span>
            </span>
          </button>
        ) : null}
      </div>
      {issue ? <ActionLine line={issue} wrap /> : null}
    </div>
  );
}
