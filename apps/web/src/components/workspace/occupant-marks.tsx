import { Popover } from "../popover.js";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  agentActsIn,
  agentLiveOf,
  namedAgent,
  pinState,
  threadInDirectory,
  threadMark,
  type HostClient,
  type HostSnapshot,
  type PinState,
  type PlaceOccupant,
  type NamedAgent,
} from "@opensteer/client/host";
import { useConnectedAgents, useHostSelector } from "@opensteer/client/react";
import { workOwnerKey, type AgentConnectionId, type WorkOwner } from "@opensteer/core";
import { useOptionalShell, useShell } from "../app-shell.js";
import { AgentMark, type AgentMarkSize } from "../settings/agent-mark.js";
import {
  TaskMark,
  TaskBadge,
  TaskState,
  WorkingRing,
  taskStateWords,
  type TaskMarkSize,
} from "./task-mark.js";
import type { TaskDirectory } from "./task-directory.js";

/** The tasks among a place's occupants, by id: what `useOccupantDirectory` watches. */
export function occupantThreadIds(occupants: readonly PlaceOccupant[]): readonly string[] {
  return occupants.flatMap(({ owner }) => (owner.kind === "task" ? [owner.threadId] : []));
}

/**
 * The directory as marks for these tasks read it: the same object until one of
 * them changes name, mark or state, so a row holding it stays undrawn meanwhile.
 */
export function useOccupantDirectory(
  directory: TaskDirectory,
  threadIds: readonly string[],
): TaskDirectory {
  const held = useRef(directory);
  if (
    held.current !== directory &&
    !threadIds.every((threadId) => sameOccupantTask(held.current, directory, threadId))
  )
    held.current = directory;
  return held.current;
}

function sameOccupantTask(left: TaskDirectory, right: TaskDirectory, threadId: string): boolean {
  const before = threadInDirectory(threadId, left.snapshot);
  const after = threadInDirectory(threadId, right.snapshot);
  const leftRow = left.rows.get(threadId);
  const rightRow = right.rows.get(threadId);
  return (
    before?.title === after?.title &&
    before?.icon === after?.icon &&
    before?.color === after?.color &&
    leftRow?.tone === rightRow?.tone &&
    Boolean(leftRow?.usageLimit) === Boolean(rightRow?.usageLimit)
  );
}

const noPlaces: readonly string[] = [];

/** Marks on a place: who holds or acts there, newest first, at most three and "+N". */
const shownMarks = 3;

/**
 * The tasks and connected agents in a place, each its own button: pressing one shows that place
 * and that task's conversation, or that agent's view, together. Chat wears its orb; an agent, its
 * mark.
 */
export const OccupantMarks = memo(function OccupantMarks({
  className,
  directory,
  fallbackFocus,
  onOpen,
  occupants,
  placeTitle,
  places = noPlaces,
  size,
}: {
  readonly className?: string;
  readonly directory: TaskDirectory;
  /** Where focus goes if a focused mark disappears with its task. */
  readonly fallbackFocus: () => HTMLElement | null;
  readonly onOpen: (owner: WorkOwner) => void;
  readonly occupants: readonly PlaceOccupant[];
  readonly placeTitle: string;
  /**
   * The tabs these marks stand for: a connected agent whose live record says it acts in one of
   * them acts here, as the place's bar says it (`placeAgents`).
   */
  readonly places?: readonly string[];
  /** A task's mark and an agent's beside it, at one size. */
  readonly size: TaskMarkSize & AgentMarkSize;
}) {
  const listed = occupants;
  if (listed.length === 0) return null;
  const shown = listed.slice(0, shownMarks);
  const more = listed.slice(shownMarks);
  return (
    <span className={["occupant-marks", className ?? ""].filter(Boolean).join(" ")}>
      {shown.map(({ acting, owner }) =>
        owner.kind === "agent" ? (
          <AgentOccupantMark
            acting={acting}
            connectionId={owner.connectionId}
            fallbackFocus={fallbackFocus}
            key={workOwnerKey(owner)}
            onOpen={onOpen}
            placeTitle={placeTitle}
            places={places}
            size={size}
          />
        ) : (
          <OccupantMark
            acting={acting}
            directory={directory}
            fallbackFocus={fallbackFocus}
            key={workOwnerKey(owner)}
            onOpen={() => onOpen(owner)}
            placeTitle={placeTitle}
            size={size}
            threadId={owner.threadId}
          />
        ),
      )}
      {more.length > 0 ? (
        <OccupantOverflow
          directory={directory}
          fallbackFocus={fallbackFocus}
          occupants={more}
          placeTitle={placeTitle}
          onOpen={onOpen}
        />
      ) : null}
    </span>
  );
});

/** What a pinned tab's tile says of who is in it, in place of their marks: its state, and the words for it. */
export function usePinState(
  hostClient: HostClient,
  tabId: string,
  occupants: readonly PlaceOccupant[],
  directory: TaskDirectory,
): PinState {
  const agents = occupants
    .flatMap(({ owner }) => (owner.kind === "agent" ? [owner.connectionId] : []))
    .join("\n");
  // A connected agent's live record says it acts here before the tab's own list does.
  const acts = useCallback(
    (snapshot: HostSnapshot) =>
      agents !== "" &&
      agents.split("\n").some((id) => agentActsIn(agentLiveOf(snapshot, id), [tabId])),
    [agents, tabId],
  );
  const live = useHostSelector(hostClient, acts);
  return (
    pinState(occupants, (threadId) => directory.rows.get(threadId)?.tone) ??
    (live ? "working" : null)
  );
}

export const pinStateWords: Record<Exclude<PinState, null>, string> = {
  "needs-you": "an agent needs you",
  working: "an agent is working",
};

function OccupantOverflow({
  directory,
  fallbackFocus,
  occupants,
  placeTitle,
  onOpen,
}: {
  readonly directory: TaskDirectory;
  readonly fallbackFocus: () => HTMLElement | null;
  readonly occupants: readonly PlaceOccupant[];
  readonly placeTitle: string;
  readonly onOpen: (owner: WorkOwner) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const agentName = useAgentNames(occupants.some(({ owner }) => owner.kind === "agent"));
  const ref = useRef<HTMLButtonElement | null>(null);
  const fallback = useRef(fallbackFocus);
  fallback.current = fallbackFocus;
  useFocusRescue(ref, fallback);
  return (
    <>
      <button
        aria-label={`${occupants.length} more tasks at ${placeTitle}`}
        aria-expanded={anchor !== null}
        aria-haspopup="menu"
        className="occupant-marks__more"
        ref={ref}
        type="button"
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      >
        +{occupants.length}
      </button>
      {anchor ? (
        <Popover anchor={anchor} label={`Tasks at ${placeTitle}`} onClose={() => setAnchor(null)}>
          {occupants.map(({ acting, owner }) => {
            if (owner.kind === "agent") {
              const agent = agentName(owner.connectionId);
              return (
                <button
                  key={workOwnerKey(owner)}
                  className="picker__row"
                  role="menuitem"
                  data-connection-id={owner.connectionId}
                  type="button"
                  aria-label={`Open ${agent.name} at ${placeTitle}${acting ? ` — ${taskStateWords("working")}` : ""}`}
                  onClick={() => {
                    setAnchor(null);
                    onOpen(owner);
                  }}
                >
                  <AgentMark identity={agent} size={16} />
                  <span className="picker__label">{agent.name}</span>
                  {acting ? <TaskState state="working" /> : null}
                </button>
              );
            }
            const { threadId } = owner;
            const row = directory.rows.get(threadId);
            const name = threadInDirectory(threadId, directory.snapshot)?.title ?? "Task";
            const state = row?.usageLimit ? "waiting" : (row?.tone ?? "working");
            return (
              <button
                key={workOwnerKey(owner)}
                className="picker__row"
                role="menuitem"
                data-thread-id={threadId}
                type="button"
                aria-label={`Open ${name} at ${placeTitle} — ${taskStateWords(state)}`}
                onClick={() => {
                  setAnchor(null);
                  onOpen(owner);
                }}
              >
                <TaskMark size={16} mark={threadMark(threadId, directory.snapshot)} />
                <span className="picker__label">{name}</span>
                <TaskState state={state} />
              </button>
            );
          })}
        </Popover>
      ) : null}
    </>
  );
}

function OccupantMark({
  acting,
  directory,
  fallbackFocus,
  onOpen,
  placeTitle,
  size,
  threadId,
}: {
  readonly directory: TaskDirectory;
  readonly fallbackFocus: () => HTMLElement | null;
  readonly acting: boolean;
  readonly onOpen: (threadId: string) => void;
  readonly placeTitle: string;
  readonly size: TaskMarkSize;
  readonly threadId: string;
}) {
  const lingering = useLingering(acting);
  const row = directory.rows.get(threadId);
  const name = threadInDirectory(threadId, directory.snapshot)?.title ?? "Task";
  const state = row?.usageLimit ? "waiting" : (row?.tone ?? "working");
  const words = taskStateWords(state);
  const mark = threadMark(threadId, directory.snapshot);
  const ref = useRef<HTMLButtonElement | null>(null);
  const fallbackRef = useRef(fallbackFocus);
  fallbackRef.current = fallbackFocus;
  useFocusRescue(ref, fallbackRef);
  return (
    <button
      aria-label={`Open ${name} at ${placeTitle}${words ? ` — ${words}` : ""}`}
      className="occupant-mark"
      data-thread-id={threadId}
      onClick={() => onOpen(threadId)}
      ref={ref}
      title={name}
      type="button"
    >
      <span className="occupant-mark__mark">
        <TaskMark size={size} mark={mark} />
        {acting || lingering ? <WorkingRing mark={mark} settling={!acting} /> : null}
        <TaskBadge state={state} />
      </span>
    </button>
  );
}

/**
 * Connected agents by name, from the connections list, read only while a mark names one. Before
 * it is read, an agent is "An external agent", as a place's bar says it.
 */
function useAgentNames(reading: boolean): (connectionId: string) => NamedAgent {
  const shell = useOptionalShell();
  const { connections } = useConnectedAgents(reading ? (shell?.hostClient ?? null) : null);
  return (connectionId) => namedAgent(connections?.find(({ id }) => id === connectionId) ?? null);
}

/**
 * Whether a connected agent acts in one of these tabs now: the Home's word on the tab, or its live
 * record, which says the agent acts and names one of them as its place.
 */
function useActsHere(connectionId: string, places: readonly string[], said: boolean): boolean {
  const { hostClient } = useShell();
  const placesKey = places.join("\n");
  const select = useCallback(
    (snapshot: HostSnapshot) => {
      return agentActsIn(agentLiveOf(snapshot, connectionId), placesKey.split("\n"));
    },
    [connectionId, placesKey],
  );
  return useHostSelector(hostClient, select) || said;
}

/** The ring an occupant wears while it acts, kept a moment after it stops so it settles. */
function useLingering(acting: boolean): boolean {
  const [lingering, setLingering] = useState(acting);
  useEffect(() => {
    if (acting) {
      setLingering(true);
      return;
    }
    const timer = window.setTimeout(() => setLingering(false), 2_000);
    return () => window.clearTimeout(timer);
  }, [acting]);
  return lingering;
}

/** A connected agent's mark alone, by its connection: what a start tile wears while it is there. */
export function AgentOccupantGlyph({ connectionId }: { readonly connectionId: string }) {
  const agent = useAgentNames(true)(connectionId);
  return <AgentMark identity={agent} size={16} />;
}

/** A connected agent in a place: its mark, ringed while it acts; pressing it opens its view. */
function AgentOccupantMark({
  acting: held,
  connectionId,
  fallbackFocus,
  onOpen,
  placeTitle,
  places,
  size,
}: {
  readonly acting: boolean;
  readonly connectionId: AgentConnectionId;
  readonly fallbackFocus: () => HTMLElement | null;
  readonly onOpen: (owner: WorkOwner) => void;
  readonly placeTitle: string;
  readonly places: readonly string[];
  readonly size: AgentMarkSize;
}) {
  const acting = useActsHere(connectionId, places, held);
  const lingering = useLingering(acting);
  const agent = useAgentNames(true)(connectionId);
  const ref = useRef<HTMLButtonElement | null>(null);
  const fallbackRef = useRef(fallbackFocus);
  fallbackRef.current = fallbackFocus;
  useFocusRescue(ref, fallbackRef);
  const words = acting ? taskStateWords("working") : null;
  return (
    <button
      aria-label={`Open ${agent.name} at ${placeTitle}${words ? ` — ${words}` : ""}`}
      className="occupant-mark occupant-mark--agent"
      data-connection-id={connectionId}
      onClick={() => onOpen({ kind: "agent", connectionId })}
      ref={ref}
      title={agent.name}
      type="button"
    >
      <span className="occupant-mark__mark">
        <AgentMark identity={agent} size={size} />
        {acting || lingering ? <WorkingRing settling={!acting} /> : null}
      </span>
    </button>
  );
}

/**
 * A control, or a row of them, that leaves while it holds focus hands focus to
 * a stable neighbour, never to the page body: background events remove marks
 * and rows.
 */
export function useFocusRescue(
  ref: { readonly current: HTMLElement | null },
  fallback: { readonly current: () => HTMLElement | null },
) {
  useLayoutEffect(() => {
    const element = ref.current;
    return () => {
      if (!element?.contains(document.activeElement)) return;
      const rescue = fallback.current;
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active !== null && active !== document.body && active.isConnected) return;
        const target = rescue();
        if (target?.isConnected) target.focus();
      });
    };
  }, [fallback, ref]);
}
