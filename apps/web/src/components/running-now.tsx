import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  agentCardLabel,
  runningCommandWords,
  type RunningNow as RunningNowModel,
} from "@opensteer/client/host";
import { useBackgroundOutput, useRunningNow } from "@opensteer/client/react";
import { useShell } from "./app-shell.js";
import { Icon } from "./icon.js";
import { SubagentStop } from "./subagent-stop.js";
import { AgentElapsed, AgentPhrases, SubagentMark, useOpenAgent } from "./subagent-rows.js";

/**
 * What runs in this conversation now, pinned between the transcript and the
 * composer and gone when nothing runs. Collapsed it is one line: how many,
 * and the newest thing one of them reported. It opens upward into the list,
 * each with its time and, where its engine allows, Stop.
 */
export const RunningNow = memo(function RunningNow({
  live: reachable,
  more,
  onOpenChange,
  open,
  scroller,
  threadId,
}: {
  /** Whether this conversation's computer is in reach; out of reach, all is last known. */
  live: boolean;
  more?: ReactNode;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  /** The transcript, where the live row may already be saying the same thing. */
  scroller: RefObject<HTMLElement | null>;
  threadId: string;
}) {
  const { hostClient } = useShell();
  const live = useRunningNow(hostClient, threadId, reachable);
  // The last thing that ran stays drawn for a moment while the line leaves.
  const [leaving, setLeaving] = useState<RunningNowModel | null>(null);
  const shown = useRef<RunningNowModel | null>(null);
  useLayoutEffect(() => {
    if (live) {
      shown.current = live;
      setLeaving(null);
      return;
    }
    if (!shown.current) return;
    setLeaving(shown.current);
    shown.current = null;
    const timer = window.setTimeout(() => setLeaving(null), 160);
    return () => window.clearTimeout(timer);
  }, [live]);
  const model = live ?? leaving;
  const listId = useId();
  const repeated = useRowOnScreen(scroller, live?.newest?.key ?? null);
  useEffect(() => {
    if (!live && open) onOpenChange(false);
  }, [live, onOpenChange, open]);
  // Older details stay reachable even after the last helper stops.
  if (!model) return more ?? null;
  const newest = model.newest && !repeated ? model.newest : null;
  return (
    <section
      aria-hidden={live ? undefined : true}
      aria-label="Running now"
      className={[
        "running-now",
        open && live ? "running-now--open" : "",
        live ? "" : "running-now--leaving",
      ]
        .filter(Boolean)
        .join(" ")}
      inert={!live}
    >
      {open && live ? (
        <RunningList more={more} id={listId} live={reachable} model={live} threadId={threadId} />
      ) : null}
      <button
        aria-controls={open ? listId : undefined}
        aria-expanded={open}
        aria-label={`${model.name}. ${open ? "Hide" : "Show"} the list`}
        className="running-now__bar"
        onClick={() => onOpenChange(!open)}
        type="button"
      >
        <span className="trace-line__icon">
          {model.lead ? (
            <SubagentMark card={model.lead} />
          ) : (
            <span className="running-now__command-glyph">
              <Icon name="terminal" />
            </span>
          )}
        </span>
        <span className="running-now__what">
          <span className="running-now__count">{model.count}</span>
          <AgentPhrases
            after
            phrases={[
              ...model.detail,
              ...(newest && !open ? [{ text: newest.text, tone: "live" as const }] : []),
            ]}
          />
        </span>
        <span aria-hidden className="running-now__chevron">
          <Icon name="chevron-down" />
        </span>
      </button>
    </section>
  );
});

function RunningList({
  id,
  live,
  model,
  more,
  threadId,
}: {
  id: string;
  live: boolean;
  model: RunningNowModel;
  more?: ReactNode;
  threadId: string;
}) {
  const { hostClient } = useShell();
  const open = useOpenAgent();
  const [shown, setShown] = useState<string | null>(null);
  const output = useBackgroundOutput(hostClient, live && shown !== null ? threadId : null);
  const left = model.commands.flatMap((command) => (command.left ? [command.left] : []));
  return (
    <ul className="running-now__list" id={id}>
      {model.rows.map(({ card, depth, within }) => (
        <li
          className="running-now__row"
          key={card.key}
          style={depth ? { paddingInlineStart: `${depth * 16}px` } : undefined}
        >
          <button
            aria-label={agentCardLabel(card, Date.now())}
            className="running-now__open"
            onClick={() => open(card)}
            type="button"
          >
            <span className="trace-line__icon">
              <SubagentMark card={card} />
            </span>
            <span className="agent-step__text">
              <span className="running-now__title">
                <span className="trace-line__label">{card.title}</span>
                {within ? <span className="running-now__within">in {within}</span> : null}
              </span>
              <span className="agent-step__l2">
                <AgentPhrases phrases={card.detail} />
              </span>
            </span>
            <AgentElapsed
              className="trace-line__duration agent-step__time"
              endedAt={card.endedAt}
              startedAt={card.startedAt}
            />
          </button>
          <span className="running-now__stop">
            {card.stopping ? (
              <span
                aria-label={`Stopping ${card.title}`}
                className="spinner spinner--tiny"
                role="img"
              />
            ) : card.stop ? (
              <SubagentStop card={card} icon />
            ) : null}
          </span>
        </li>
      ))}
      {model.commands.map((command) => {
        const { left: item } = command;
        const words = runningCommandWords(command);
        const line = (
          <>
            <span className="trace-line__icon running-now__command-glyph">
              <Icon name={item?.kind === "scheduled" ? "clock" : "terminal"} />
            </span>
            <span className="agent-step__text">
              <span className="running-now__title">
                <span className="trace-line__label">{words.name}</span>
                <span className="trace-line__detail trace-line__detail--code">
                  {command.command}
                </span>
              </span>
              <span className="agent-step__l2">{words.state}</span>
            </span>
            {command.startedAt ? (
              <AgentElapsed
                className="trace-line__duration agent-step__time"
                endedAt={null}
                startedAt={command.startedAt}
              />
            ) : null}
          </>
        );
        const looking = item !== undefined && shown === item.id;
        return (
          <li className="running-now__row running-now__row--command" key={command.key}>
            {item && item.kind !== "scheduled" ? (
              <button
                aria-expanded={looking}
                aria-label={`Output of ${command.command}`}
                className="running-now__open"
                onClick={() => setShown(looking ? null : item.id)}
                type="button"
              >
                {line}
              </button>
            ) : (
              <span className="running-now__open">{line}</span>
            )}
            <span className="running-now__stop" />
            {looking ? (
              <pre className="trace-code running-now__output">
                {live
                  ? output?.get(item.id)?.trimEnd() || "No output yet"
                  : "Its output shows when this computer is back."}
              </pre>
            ) : null}
          </li>
        );
      })}
      {left.length ? (
        <li className="running-now__row">
          <StopLeft count={left.length} stopping={left[0]!.stopping} threadId={threadId} />
        </li>
      ) : null}
      {more ? <li>{more}</li> : null}
    </ul>
  );
}

/** Ends everything that outlived a reply: it runs in one AI session, which ends whole. */
function StopLeft({
  count,
  stopping,
  threadId,
}: {
  count: number;
  stopping: boolean;
  threadId: string;
}) {
  const { hostClient, reportFailure } = useShell();
  const [asked, setAsked] = useState(false);
  return (
    <button
      className="btn btn--small running-now__stop-left"
      disabled={stopping || asked}
      onClick={() => {
        setAsked(true);
        void hostClient
          .stopBackgroundWork(threadId)
          .catch(reportFailure("stop what this task left running"))
          .finally(() => setAsked(false));
      }}
      type="button"
    >
      <Icon name="stop" />
      {stopping || asked ? "Stopping…" : count === 1 ? "Stop" : `Stop all ${count}`}
    </button>
  );
}

/**
 * Whether the row that says `key`'s progress is on screen in the transcript,
 * so the line does not repeat it. Watched with an IntersectionObserver, and
 * looked for again only when the transcript's rows change.
 */
function useRowOnScreen(scroller: RefObject<HTMLElement | null>, key: string | null): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const root = scroller.current;
    if (!root || key === null) {
      setVisible(false);
      return;
    }
    let watched: Element | null = null;
    const intersection = new IntersectionObserver(
      (entries) => {
        const last = entries.at(-1);
        if (last) setVisible(last.isIntersecting);
      },
      { root },
    );
    const find = () => {
      const row = root.querySelector(
        `[data-agent-key="${CSS.escape(key)}"] > .agent-step__row .agent-step__live`,
      );
      if (row === watched) return;
      if (watched) intersection.unobserve(watched);
      watched = row;
      if (row) intersection.observe(row);
      else setVisible(false);
    };
    find();
    const mutation = new MutationObserver(find);
    mutation.observe(root, { childList: true, subtree: true });
    return () => {
      mutation.disconnect();
      intersection.disconnect();
    };
  }, [key, scroller]);
  return visible;
}
