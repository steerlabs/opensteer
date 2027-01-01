import {
  isolatedPlainSentence,
  tabGroupOf,
  matchSearch,
  placeSearchFields,
  rankSearch,
  searchQuery,
  searchText,
  taskMark,
  threadSearchFields,
  type HostClient,
  type HostSnapshot,
  type PlaceItem,
  type SearchField,
  type SearchMatch,
  type SearchRange,
  type TaskAttention,
  type TaskRow,
} from "@opensteer/client/host";
import {
  useTaskSearch,
  type TaskMessageMatch,
  useTabLayout,
  useTabsSyncing,
  usePlaceList,
  useSyncingPlaceholder,
} from "@opensteer/client/react";
import type { TabGroup, TabLayout } from "@opensteer/core";
import { LoadingRows } from "./loading-rows.js";
import { voiceRowKey } from "./voice-cursor.js";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { ProfileAvatar } from "./workspace/identity.js";
import { PlaceMark } from "./workspace/place-mark.js";
import type { DeviceElsewhere } from "@opensteer/client/computers";
import { DeviceLabel } from "./computers/device-label.js";
import { useScrollEdges } from "./workspace/scroll-edges.js";
import { tabGroupStyle } from "./workspace/tab-group.js";
import { ContactAvatar, TaskMark, TaskState } from "./workspace/task-mark.js";
import { TaskOriginLine } from "./task-origin-line.js";
import type { SentencePart } from "@opensteer/client/host";

/** What search can find, as the sidebar holds it. */
export interface SidebarSearchSources {
  /** Every task row the sidebar has loaded, in its order: Working, Ready, Done. */
  readonly tasks: readonly TaskRow[];
  /** The person's groups by ID, which name the tasks in them. */
  readonly groups: ReadonlyMap<string, string>;
  readonly attention: ReadonlyMap<string, TaskAttention>;
  readonly origins: ReadonlyMap<string, readonly SentencePart[]>;
  /** Where each task's harness and runner labels come from. */
  readonly snapshot: Pick<HostSnapshot, "tasks">;
}

interface Found<T> {
  readonly key: string;
  readonly item: T;
  readonly fields: readonly SearchField[];
}

type Hit<Kind> = TaskMessageMatch & { readonly kind: Kind; readonly key: string };
type Result = LocalResult | Hit<"earlier"> | Hit<"message">;
const groupTitles = {
  earlier: "Earlier tasks",
  message: "Messages",
  tab: "Tabs",
  task: "Tasks",
} as const satisfies Record<Result["kind"], string>;
type LocalResult =
  | {
      readonly kind: "task";
      readonly key: string;
      readonly row: TaskRow;
      readonly ask: string | null;
      readonly fields: readonly SearchField[];
      readonly match: SearchMatch;
    }
  | {
      readonly kind: "tab";
      readonly key: string;
      readonly place: PlaceItem;
      readonly group: TabGroup | null;
      readonly fields: readonly SearchField[];
      readonly match: SearchMatch;
    };

/**
 * ⌘K's field and what it finds: the tasks and tabs whose words match, best
 * first, in place of the lists while there is a query. The lists stay laid
 * out underneath, inert and unseen, so closing search shows them as they
 * stand, scrolled where they were, and none of their rows renders while a
 * person types: the query lives here, and the lists come in as `children`.
 */
export function SidebarSearch({
  badges,
  children,
  fallbackFocusRef,
  hasMore,
  readingGroups,
  hostClient,
  inputRef,
  listsRef,
  listsStyle,
  deviceLabels,
  onClose: close,
  openerRef,
  onLoadMore,
  onOpenPlace,
  onOpenTask,
  open,
  openThreadId,
  shownPlaceKey,
  sources,
}: {
  /** Site icons wear profile badges, as in the list. */
  readonly badges: boolean;
  readonly children: ReactNode;
  /** Takes the keyboard when where it was, or the row chosen, cannot: the search button. */
  readonly fallbackFocusRef: RefObject<HTMLElement | null>;
  readonly hasMore: boolean;
  readonly readingGroups?: boolean;
  readonly hostClient: HostClient;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly listsRef: RefObject<HTMLDivElement | null>;
  readonly listsStyle: CSSProperties | undefined;
  /** The device each tab names beside its title, by place key, as the list names them. */
  readonly deviceLabels: ReadonlyMap<string, DeviceElsewhere>;
  readonly onClose: () => void;
  /** Where the keyboard was when search opened. */
  readonly openerRef: RefObject<HTMLElement | null>;
  readonly onLoadMore: () => void;
  readonly onOpenPlace: (place: PlaceItem) => void;
  readonly onOpenTask: (threadId: string, messageId?: string) => void;
  readonly open: boolean;
  readonly openThreadId: string | null;
  readonly shownPlaceKey: string | null;
  readonly sources: SidebarSearchSources;
}) {
  const [query, setQuery] = useState("");
  // The chosen result by key, and by place for when its row goes.
  const [selection, setSelection] = useState<{ key: string | null; index: number }>({
    key: null,
    index: 0,
  });
  const words = useMemo(() => searchQuery(query), [query]);
  const showing = open && words.length > 0;
  const { attention, groups: taskGroups, snapshot, tasks } = sources;
  // Tabs are read live, and only while there is a query: the lists underneath arrange slots.
  const places = usePlaceList(hostClient, showing);
  const layout = useTabLayout(hostClient);
  const syncing = useTabsSyncing(hostClient);
  // Tabs still syncing never say they hold nothing; past a moment, their skeleton shows.
  const tabsSyncing = syncing && places.length === 0;
  const loadingTabs = useSyncingPlaceholder(showing && syncing, places.length);
  // Prepared once each time what it reads changes, and only while there is a query.
  const index = useMemo(
    () => (showing ? searchIndex(tasks, taskGroups, attention, snapshot, places, layout) : null),
    [showing, tasks, taskGroups, attention, snapshot, places, layout],
  );
  const { matches, emptyText } = useTaskSearch(hostClient, showing ? query : "");
  const groups = useMemo(() => {
    const groups: Result[][] = index ? rankedGroups(index, words) : [];
    const loaded = new Set(tasks.map(({ threadId }) => threadId));
    // The list's own tasks are found above, as a person types; these are the ones it has not loaded.
    const earlier = matches.filter((hit) => hit.byTitle && !loaded.has(hit.threadId));
    const said = matches.filter((hit) => !hit.byTitle);
    if (earlier.length)
      groups.push(earlier.map((hit) => ({ ...hit, kind: "earlier", key: taskKey(hit.threadId) })));
    if (said.length)
      groups.push(said.map((hit) => ({ ...hit, kind: "message", key: hit.messageId })));
    return groups;
  }, [matches, index, words, tasks]);
  const results = groups.flat();
  const at = results.findIndex((result) => result.key === selection.key);
  const selected = at >= 0 ? at : Math.min(selection.index, results.length - 1);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const reveal = useRef(false);
  useScrollEdges(scrollRef);

  // As results change, the chosen one's place follows it; gone, the one now in its place is
  // chosen, and shown.
  useEffect(() => {
    if (selection.key === null || results.length === 0) return;
    if (at >= 0) {
      if (at !== selection.index) setSelection({ key: selection.key, index: at });
      return;
    }
    reveal.current = true;
    setSelection({ key: results[selected]!.key, index: selected });
  }, [at, results, selected, selection]);

  useEffect(() => {
    if (!reveal.current) return;
    reveal.current = false;
    const scroller = scrollRef.current;
    const row = scroller?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!scroller || !row) return;
    // Only the results move: never the sidebar or the page around them.
    if (selected === 0) scroller.scrollTop = 0;
    else {
      const view = scroller.getBoundingClientRect();
      const box = row.getBoundingClientRect();
      if (box.top < view.top) scroller.scrollTop -= view.top - box.top;
      else if (box.bottom > view.bottom) scroller.scrollTop += box.bottom - view.bottom;
    }
  });

  // A destination can also be chosen from outside the field, e.g. by Voice.
  if (!open && (query || selection.key !== null)) {
    setQuery("");
    setSelection({ key: null, index: 0 });
  }
  const choose = (result: Result, keyboard: boolean) => {
    close();
    if (result.kind === "task") onOpenTask(result.row.threadId);
    else if (result.kind === "earlier") onOpenTask(result.threadId);
    else if (result.kind === "message") onOpenTask(result.threadId, result.messageId);
    else onOpenPlace(result.place);
    // The keyboard goes on from the row chosen, in the list it now shows; a Done task has none.
    if (keyboard)
      requestAnimationFrame(() => focusFirst(rowInList(result), fallbackFocusRef.current));
  };
  const select = (index: number, key: string) => {
    if (key !== selection.key || index !== selection.index) setSelection({ key, index });
  };

  return (
    <>
      {open ? (
        <div className="sidebar__search">
          <input
            aria-activedescendant={showing && selected >= 0 ? resultId(selected) : undefined}
            aria-autocomplete="list"
            aria-controls="sidebar-results"
            aria-expanded={showing}
            aria-label="Search tasks and tabs"
            autoComplete="off"
            className="text-input"
            id="sidebar-search"
            onBlur={() => {
              if (!query.trim()) close();
            }}
            onChange={(event) => {
              setQuery(event.target.value);
              // A new query chooses its best match, at the top of the results.
              setSelection({ key: null, index: 0 });
              reveal.current = true;
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                // Search takes this Escape; the drawer around it stays open. The keyboard goes
                // back where it was, unless that is out of reach now (behind an open drawer).
                event.preventDefault();
                event.stopPropagation();
                const opener = openerRef.current;
                close();
                requestAnimationFrame(() => focusFirst(opener, fallbackFocusRef.current));
                return;
              }
              if (!showing || results.length === 0) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const next = Math.max(
                  0,
                  Math.min(results.length - 1, selected + (event.key === "ArrowDown" ? 1 : -1)),
                );
                reveal.current = true;
                select(next, results[next]!.key);
              } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                choose(results[selected]!, true);
              }
            }}
            placeholder="Search tasks and tabs"
            ref={inputRef}
            role="combobox"
            spellCheck={false}
            type="search"
            value={query}
          />
        </div>
      ) : null}
      <div className="sidebar__body">
        <div className="sidebar__lists" inert={showing} ref={listsRef} style={listsStyle}>
          {children}
        </div>
        {showing ? (
          <section aria-label="Search results" className="side-results">
            <div className="side-results__scroll" data-scroll-edges="" ref={scrollRef}>
              {results.length === 0 ? (
                tabsSyncing ? (
                  loadingTabs ? (
                    <LoadingRows label="Loading tabs" />
                  ) : null
                ) : (
                  <p className="sidebar__empty">
                    {emptyText(
                      `Nothing in your tabs or loaded tasks matches “${query.trim()}”.`,
                      hasMore || readingGroups
                        ? `Nothing in your tabs or loaded tasks matches “${query.trim()}”.`
                        : `Nothing matches “${query.trim()}”.`,
                    )}
                  </p>
                )
              ) : (
                <div id="sidebar-results" role="listbox">
                  {groups.map((group, order) => {
                    const offset = groups
                      .slice(0, order)
                      .reduce((sum, each) => sum + each.length, 0);
                    const kind = group[0]!.kind;
                    return (
                      <div
                        aria-labelledby={`sidebar-results-${kind}`}
                        className="side-results__group"
                        key={kind}
                        role="group"
                      >
                        <div className="side-head" id={`sidebar-results-${kind}`}>
                          <span className="side-head__title">{groupTitles[kind]}</span>
                        </div>
                        {group.map((result, place) => {
                          const position = offset + place;
                          const row = {
                            id: resultId(position),
                            selected: position === selected,
                            onChoose: () => choose(result, false),
                            onPoint: () => select(position, result.key),
                          };
                          if (result.kind === "message" || result.kind === "earlier")
                            return (
                              <div
                                key={result.key}
                                className={`side-task side-result has-ask${row.selected ? " is-selected" : ""}`}
                                {...optionProps(row)}
                              >
                                <span className="side-task__main">
                                  <span className="side-task__text">
                                    <span className="side-task__title">{result.title}</span>
                                    <span className="side-result__hint">
                                      <Excerpt text={result.excerpt} words={words} />
                                    </span>
                                  </span>
                                </span>
                              </div>
                            );
                          return result.kind === "task" ? (
                            <TaskResult
                              key={result.key}
                              open={result.row.threadId === openThreadId}
                              origin={sources.origins.get(result.row.originConnectionId ?? "")}
                              result={result}
                              {...row}
                            />
                          ) : (
                            <TabResult
                              badges={badges}
                              hostClient={hostClient}
                              key={result.key}
                              device={deviceLabels.get(result.place.key) ?? null}
                              shown={result.place.key === shownPlaceKey}
                              result={result}
                              {...row}
                            />
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              )}
              {hasMore ? (
                <button className="sidebar__more" onClick={onLoadMore} type="button">
                  Show more
                </button>
              ) : null}
            </div>
          </section>
        ) : null}
      </div>
    </>
  );
}

interface Index {
  readonly tasks: readonly Found<{ readonly row: TaskRow; readonly ask: string | null }>[];
  readonly tabs: readonly Found<{
    readonly place: PlaceItem;
    readonly group: TabGroup | null;
  }>[];
}

/** Keep a title selected when its row moves from Earlier tasks to Tasks. */
function taskKey(threadId: string): string {
  return `task:${threadId}`;
}

function searchIndex(
  tasks: readonly TaskRow[],
  taskGroups: ReadonlyMap<string, string>,
  attention: ReadonlyMap<string, TaskAttention>,
  snapshot: Pick<HostSnapshot, "tasks">,
  places: readonly PlaceItem[],
  layout: TabLayout,
): Index {
  const threads = new Map(snapshot.tasks?.entries.map(({ thread }) => [thread.id, thread]));
  const tabs: Index["tabs"][number][] = [];
  // Every tab, a folded group's too, in the list's order.
  for (const place of places) {
    const group = tabGroupOf(layout, place.key);
    tabs.push({
      key: `tab:${place.key}`,
      item: { place, group },
      fields: placeSearchFields(place, group?.name ?? null),
    });
  }
  return {
    tasks: tasks.map((row) => {
      const thread = threads.get(row.threadId);
      const ask = row.tone === "asking" ? (attention.get(row.threadId)?.title ?? null) : null;
      return {
        key: taskKey(row.threadId),
        item: { row, ask },
        fields: threadSearchFields(
          {
            title: row.title,
            harnessLabel: thread?.harnessLabel ?? "",
            runnerLabel: thread?.runnerLabel ?? "",
          },
          ask,
          taskGroups.get(row.groupId ?? "") ?? null,
        ),
      };
    }),
    tabs,
  };
}

/** Tasks and Tabs, each best first, the group with the better best match first. */
function rankedGroups(index: Index, words: readonly string[]): LocalResult[][] {
  const tasks: LocalResult[] = rankSearch(index.tasks, (entry) =>
    matchSearch(entry.fields, words),
  ).map(({ item: entry, match }) => ({
    kind: "task",
    key: entry.key,
    row: entry.item.row,
    ask: entry.item.ask,
    fields: entry.fields,
    match,
  }));
  const tabs: LocalResult[] = rankSearch(index.tabs, (entry) =>
    matchSearch(entry.fields, words),
  ).map(({ item: entry, match }) => ({
    kind: "tab",
    key: entry.key,
    place: entry.item.place,
    group: entry.item.group,
    fields: entry.fields,
    match,
  }));
  const groups = [tasks, tabs].filter((group) => group.length > 0);
  return groups.length === 2 && tabs[0]!.match.score > tasks[0]!.match.score
    ? [tabs, tasks]
    : groups;
}

/**
 * Hands the keyboard, if search's going left it nowhere, to the first of
 * `targets` that can take it now. Wherever it already went (search opened
 * again, a conversation taking it), it stays.
 */
function focusFirst(...targets: ReadonlyArray<HTMLElement | null>): void {
  if (document.activeElement && document.activeElement !== document.body) return;
  for (const target of targets) {
    if (!target?.isConnected || target.closest("[inert]")) continue;
    target.focus();
    if (document.activeElement === target) return;
  }
}

function resultId(position: number): string {
  return `sidebar-result-${position}`;
}

/** The chosen task's or tab's own row in the list, or its folded group's header. */
function rowInList(result: Result): HTMLElement | null {
  if (result.kind === "message" || result.kind === "earlier") return null;
  const lists = document.querySelector(".sidebar__lists");
  if (!lists) return null;
  if (result.kind === "task") {
    const { threadId, groupId, done } = result.row;
    return (
      lists.querySelector<HTMLElement>(
        `[data-thread-id="${CSS.escape(threadId)}"] .side-task__main`,
      ) ??
      (!done && groupId
        ? lists.querySelector<HTMLElement>(
            `[data-task-group-id="${CSS.escape(groupId)}"] .side-group__main[aria-expanded="false"]`,
          )
        : null)
    );
  }
  return (
    lists.querySelector<HTMLElement>(
      `[data-place-key="${CSS.escape(result.place.key)}"] .side-tab__main`,
    ) ??
    (result.group
      ? lists.querySelector<HTMLElement>(
          `[data-motion-key="${CSS.escape(result.group.groupId)}"] .side-tab-group__main`,
        )
      : null)
  );
}

interface ResultRow {
  readonly id: string;
  readonly selected: boolean;
  readonly onChoose: () => void;
  readonly onPoint: () => void;
}

/** A row that keeps the keyboard in the field: pointing chooses it as the arrows do. */
function optionProps({ id, selected, onChoose, onPoint }: ResultRow) {
  return {
    "aria-selected": selected,
    id,
    onClick: onChoose,
    onMouseDown: (event: { preventDefault(): void }) => event.preventDefault(),
    onPointerMove: onPoint,
    role: "option" as const,
  };
}

function TaskResult({
  open,
  origin,
  result,
  ...row
}: ResultRow & {
  readonly open: boolean;
  readonly origin: readonly SentencePart[] | undefined;
  readonly result: Extract<Result, { kind: "task" }>;
}) {
  const { ask, match, row: task } = result;
  const hint = match.hint;
  const hintField = hint ? result.fields[hint.field] : undefined;
  const description = hintField?.name === "ask" ? ask : (hintField?.text.source ?? ask);
  const label = origin
    ? [task.title, isolatedPlainSentence(origin), description].filter(Boolean).join(" — ")
    : undefined;
  const quiet = task.quiet && !open;
  const classes = [
    "side-task",
    "side-result",
    `side-task--${task.tone}`,
    ask || hint || origin ? "has-ask" : "",
    open ? "is-filled" : quiet ? "is-quiet" : "",
    row.selected ? "is-selected" : "",
  ];
  return (
    <div
      aria-label={label}
      className={classes.filter(Boolean).join(" ")}
      data-voice-row={task.threadId}
      {...optionProps(row)}
    >
      <span className="side-task__main">
        {task.chat ? (
          <ContactAvatar size={20} mark={taskMark(task)} name={task.title} />
        ) : (
          <TaskMark size={20} mark={taskMark(task)} quiet={quiet} />
        )}
        <span className="side-task__text">
          <span className="side-task__title">
            <Lit ranges={match.ranges} text={task.title} />
          </span>
          <TaskOriginLine parts={origin} />
          {/* The line under the title says why it matched when the title does not. */}
          {hint && hintField && hintField.name !== "ask" ? (
            <span className="side-result__hint">
              <Lit ranges={hint.ranges} text={hintField.text.source} />
            </span>
          ) : ask ? (
            <span className="side-task__ask">
              <Lit ranges={hint && hintField?.name === "ask" ? hint.ranges : []} text={ask} />
            </span>
          ) : null}
        </span>
        <TaskState
          state={task.usageLimit ? "waiting" : task.tone}
          unread={task.unread}
          failureSeen={task.failureSeen}
        />
      </span>
    </div>
  );
}

function TabResult({
  badges,
  device,
  hostClient,
  result,
  shown,
  ...row
}: ResultRow & {
  readonly badges: boolean;
  readonly device: DeviceElsewhere | null;
  readonly hostClient: HostClient;
  readonly result: Extract<Result, { kind: "tab" }>;
  readonly shown: boolean;
}) {
  const { group, match, place } = result;
  const hint = match.hint;
  const profileMatch = hint != null && result.fields[hint.field]!.name === "profile";
  const classes = [
    "side-tab",
    "side-result",
    group ? "side-tab--grouped" : "",
    shown ? "is-active" : "",
    place.availability === "unavailable" ? "is-unavailable" : "",
    row.selected ? "is-selected" : "",
  ];
  return (
    <div
      className={classes.filter(Boolean).join(" ")}
      data-voice-row={voiceRowKey({ kind: "place", destination: place.destination })}
      style={group ? tabGroupStyle(group.color) : undefined}
      {...optionProps(row)}
    >
      <span className="side-tab__main">
        <span aria-hidden className="place-mark-badged">
          <PlaceMark hostClient={hostClient} icon={place.icon} />
          {(badges || profileMatch) && place.identity ? (
            <span className={profileMatch ? "pbadge side-result__profile-match" : "pbadge"}>
              <ProfileAvatar identity={place.identity} size={14} />
            </span>
          ) : null}
        </span>
        <span className="side-tab__title">
          <Lit ranges={match.ranges} text={place.title} />
        </span>
        {/* The badge says who the tab browses as to the eye; this says it to a screen reader. */}
        {(badges || profileMatch) && place.identity ? (
          <span className="visually-hidden">{`, ${place.identity.name}`}</span>
        ) : null}
        {hint && !profileMatch ? (
          <span className="side-result__hint">
            <Lit ranges={hint.ranges} text={result.fields[hint.field]!.text.source} />
          </span>
        ) : null}
        {device ? <DeviceLabel className="side-tab__device" device={device} iconOnly /> : null}
      </span>
    </div>
  );
}

/** `text` with the parts a query matched marked. */
/** What a message says around the first match, which one narrow line would otherwise cut off. */
function Excerpt({ text, words }: { readonly text: string; readonly words: readonly string[] }) {
  const ranges = matchSearch([{ text: searchText(text), weight: 1 }], words)?.ranges ?? [];
  const first = ranges[0]?.start ?? 0;
  const from = first > 16 ? text.lastIndexOf(" ", first - 8) + 1 : 0;
  return (
    <>
      {from > 0 ? "…" : null}
      <Lit
        text={text.slice(from)}
        ranges={ranges.map(({ start, end }) => ({ start: start - from, end: end - from }))}
      />
    </>
  );
}

function Lit({ ranges, text }: { readonly ranges: readonly SearchRange[]; readonly text: string }) {
  if (ranges.length === 0) return text;
  const parts: ReactNode[] = [];
  let at = 0;
  for (const { start, end } of ranges) {
    if (start > at) parts.push(text.slice(at, start));
    parts.push(
      <mark className="side-result__lit" key={start}>
        {text.slice(start, end)}
      </mark>,
    );
    at = end;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}
