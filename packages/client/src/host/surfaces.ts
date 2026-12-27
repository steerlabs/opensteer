import { taskWorkView } from "./task-work-view.js";
import {
  TabIdSchema,
  tabWorkOwner,
  type BrowserPageContentPart,
  type TabId,
} from "@opensteer/core";
import { lastTabIcon } from "@opensteer/protocol";
import type { Turn, WorkEntry } from "./agent-activity-model.js";
import type { BrowserSessionUseSummary, HostSnapshot } from "./client.js";
import { placeList, placeOf, type PlaceIcon, type PlaceItem } from "./places.js";
import { mergeTaskEntries } from "./task-entries.js";
import { threadsWaitingOnReader } from "./waiting-requests.js";

/** Where navigation goes: one tab in the person's list, by its stable ID. */
export interface TabDestination {
  readonly kind: "tab";
  readonly tabId: TabId;
}

/** Exactly which native picture a display socket reads: the person's own view, or a task's session. */
export type NativeViewerSource =
  | { readonly kind: "task-session"; readonly sessionId: string; readonly appKey?: string }
  | { readonly kind: "owner-view"; readonly viewId: string; readonly generation: number };

/** A tab a conversation, or work it handed out, is using now. */
export type SurfaceItem = PlaceItem & { readonly acting: boolean };

export type ConversationSurfaceSource = Pick<
  HostSnapshot,
  "assignments" | "tabs" | "browserProfiles" | "connection"
>;
/** Exactly the state a conversation's surface grid draws, besides the tab rows themselves. */
export function sameConversationSurfaceSource(
  previous: ConversationSurfaceSource,
  next: ConversationSurfaceSource,
): boolean {
  return (
    previous.assignments === next.assignments &&
    previous.tabs === next.tabs &&
    previous.browserProfiles === next.browserProfiles &&
    previous.connection === next.connection
  );
}

const liveWorkKeys = ["tasks", "activeTasks", "waitingRequests"] as const;
export type LiveWorkSource = ConversationSurfaceSource &
  Pick<HostSnapshot, (typeof liveWorkKeys)[number]>;

export function sameLiveWorkSource(previous: LiveWorkSource, next: LiveWorkSource): boolean {
  return (
    sameConversationSurfaceSource(previous, next) &&
    liveWorkKeys.every((key) => previous[key] === next[key])
  );
}

/**
 * A page's site as a person reads it: its host, without the "www." that says nothing. With
 * `origin`, where a host alone could name two places, as a browser's address bar and a connected
 * agent's title do, it also keeps a port that is not the scheme's default and a scheme that is not
 * https: "http://192.168.1.20:3000", never "192.168.1.20".
 */
export function pageSiteLabel(url: string, options?: { readonly origin?: boolean }): string | null {
  const host = hostName(url)?.replace(/^www\./u, "") || null;
  if (host === null || options?.origin !== true) return host;
  const parsed = new URL(url);
  const scheme = parsed.protocol === "https:" ? "" : `${parsed.protocol}//`;
  return `${scheme}${host}${parsed.port === "" ? "" : `:${parsed.port}`}`;
}

function hostName(url: string): string | null {
  if (!url || url === "about:blank") return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/**
 * The conversation and every conversation working for it now. Only open
 * assignments count: a reused worker has a new assignment, and its later work
 * is not its earlier parent's.
 */
export function conversationThreadIds(
  snapshot: Pick<HostSnapshot, "assignments">,
  threadId: string,
): ReadonlySet<string> {
  const ids = new Set([threadId]);
  const assignments = Object.values(snapshot.assignments);
  let changed = true;
  while (changed) {
    changed = false;
    for (const assignment of assignments) {
      if (
        assignment.status === "open" &&
        ids.has(assignment.parentThreadId) &&
        !ids.has(assignment.workerThread.id)
      ) {
        ids.add(assignment.workerThread.id);
        changed = true;
      }
    }
  }
  return ids;
}

/**
 * Every tab a conversation is using now, including work its tasks do, in the
 * person's layout order. A tab belongs to a conversation while the Host lists
 * one of those tasks in its usedBy.
 */
export function conversationSurfaces(
  snapshot: ConversationSurfaceSource,
  threadId: string,
): SurfaceItem[] {
  const threads = conversationThreadIds(snapshot, threadId);
  const places = placeList(snapshot);
  const positions = taskTabPositions(places);
  if (threads.size === 1)
    return (positions.get(threadId) ?? []).map((i) => surfaceItem(places[i]!));
  // A parent and its workers can share tabs. Merge in layout order.
  const used = new Set<number>();
  for (const id of threads) for (const i of positions.get(id) ?? []) used.add(i);
  return [...used].sort((a, b) => a - b).map((i) => surfaceItem(places[i]!));
}

// The immutable list changes with the layout or any of its places. Index the occupants
// once for the whole sidebar, even when every working task needs its own row.
const positionsByList = new WeakMap<readonly PlaceItem[], Map<string, number[]>>();
function taskTabPositions(places: readonly PlaceItem[]) {
  const held = positionsByList.get(places);
  if (held) return held;
  const positions = new Map<string, number[]>();
  places.forEach((place, i) => {
    for (const { owner } of place.occupants) {
      if (owner.kind !== "task") continue;
      const list = positions.get(owner.threadId);
      if (!list) positions.set(owner.threadId, [i]);
      else if (list.at(-1) !== i) list.push(i);
    }
  });
  positionsByList.set(places, positions);
  return positions;
}

const surfaceItems = new WeakMap<PlaceItem, SurfaceItem>();
function surfaceItem(place: PlaceItem): SurfaceItem {
  let item = surfaceItems.get(place);
  if (!item) surfaceItems.set(place, (item = { ...place, acting: false }));
  return item;
}

/**
 * A page, Mac app or phone that a reply or a message names. It is drawn as its tab is now while one
 * is listed, and as it was recorded once that tab has closed.
 */
export interface NamedPlace {
  /** Its tab's ID, or the app or phone itself while it has no tab. */
  readonly key: string;
  readonly icon: PlaceIcon;
  readonly title: string;
  /** A page's site, without the "www." that says nothing; null for an app or a phone. */
  readonly site: string | null;
  /** The tab it opens; null once that tab is gone from the person's list. */
  readonly destination: TabDestination | null;
}

type TabSource = Pick<HostSnapshot, "tabs" | "browserProfiles">;

/** What was recorded of a tab when it was used or included. */
interface RecordedTab {
  readonly tabId: TabId;
  readonly title: string;
  /** Any URL of the page's site; absent for an app or a phone. */
  readonly site?: string | null | undefined;
}

function listedPlace(place: PlaceItem): NamedPlace {
  return {
    destination: place.destination,
    icon: place.icon,
    key: place.key,
    site: place.site?.replace(/^www\./u, "") ?? null,
    // A window's own title is what it shows at this moment; what was used is its app.
    title: place.icon.kind === "app" ? place.icon.name || place.title : place.title,
  };
}

/** The tab a record names: as it is listed now, else as recorded, opening nothing. */
export function recordedPlace(record: RecordedTab, source: TabSource): NamedPlace {
  const tab = source.tabs.get(record.tabId);
  if (tab) return listedPlace(placeOf(tab, source.browserProfiles));
  const site = record.site ? pageSiteLabel(record.site) : null;
  return {
    destination: null,
    icon: { kind: "site", ref: lastTabIcon, tabId: record.tabId, url: record.site ?? null },
    key: record.tabId,
    site,
    title: record.title.trim() || site || "Page",
  };
}

/** The pages a person included with a message, in the order they included them. */
export function messagePages(
  pages: readonly BrowserPageContentPart[],
  source: TabSource,
): NamedPlace[] {
  return pages.map(({ tabId, title, url }) => recordedPlace({ site: url, tabId, title }, source));
}

/** An app or a phone a step worked in: the first listed tab of it on that computer opens it. */
function devicePlace(
  used: Pick<NamedPlace, "key" | "title"> & {
    readonly computerId: string;
    readonly icon: Extract<PlaceIcon, { readonly kind: "app" | "phone" }>;
  },
  source: TabSource,
): NamedPlace {
  const { computerId, icon, key, title } = used;
  const listed = placeList(source).find(
    (place) =>
      place.device.machineId === computerId &&
      (icon.kind === "phone"
        ? place.kind === "phone"
        : place.kind === "window" && place.tab.bundleId === icon.bundleId),
  );
  return listed
    ? { ...listedPlace(listed), title }
    : { destination: null, icon, key, site: null, title };
}

/** A place as something recorded names it, before its tab is looked up. */
interface UsedPlace {
  readonly key: string;
  readonly named: (source: TabSource) => NamedPlace;
}

function usedTab(record: RecordedTab): UsedPlace {
  return { key: record.tabId, named: (source) => recordedPlace(record, source) };
}

/** The place one step of a reply's work names, or null for a step that names none. */
function usedInStep(entry: WorkEntry): UsedPlace | null {
  if (entry.kind === "place") return usedTab(entry);
  if (entry.kind !== "tool" || entry.tool?.name === "computer_use") return null;
  const { computerApp, phone } = entry.integration ?? {};
  if (computerApp) {
    const { app: name, bundleId, runnerId: machineId } = computerApp;
    const key = `app:${machineId}:${bundleId || name}`;
    const icon = { bundleId, kind: "app", machineId, name } as const;
    return {
      key,
      named: (source) => devicePlace({ computerId: machineId, icon, key, title: name }, source),
    };
  }
  if (!phone) return null;
  const { computer: title, runnerId: computerId } = phone;
  const key = `phone:${computerId}`;
  return {
    key,
    named: (source) => devicePlace({ computerId, icon: { kind: "phone" }, key, title }, source),
  };
}

/**
 * Every place a reply's Runs used, whatever its kind and once each, in the order they first used
 * them: a place used later always comes after, so none ever moves.
 */
export function replyPlaces(
  turn: Pick<Turn, "runId" | "work" | "responseRuns">,
  uses: readonly BrowserSessionUseSummary[],
  source: TabSource,
): NamedPlace[] {
  // The first use of each, before any is looked up: a long reply takes hundreds of steps in a few
  // places. Subagents' steps follow the reply's own, so what came first is read from the times.
  const first = new Map<string, { readonly at: number; readonly used: UsedPlace }>();
  const note = (used: UsedPlace, time: string) => {
    const at = Date.parse(time);
    const held = first.get(used.key);
    if (!held || at < held.at) first.set(used.key, { at, used });
  };
  const runs = new Set(
    turn.runId === null ? [] : (turn.responseRuns?.map(({ runId }) => runId) ?? [turn.runId]),
  );
  for (const { firstUsedAt, pageSite, pageTitle, runId, tabId } of uses)
    if (runId !== null && runs.has(runId) && tabId)
      note(
        usedTab({ site: pageSite, tabId: TabIdSchema.parse(tabId), title: pageTitle ?? "" }),
        firstUsedAt,
      );
  for (const entry of turn.work) {
    const used = usedInStep(entry);
    if (used) note(used, entry.createdAt);
  }
  // An app's step and the window it opened are one place once they are found to share a tab.
  const places = new Map<string, NamedPlace>();
  for (const { used } of [...first.values()].sort((left, right) => left.at - right.at)) {
    const place = used.named(source);
    if (!places.has(place.key)) places.set(place.key, place);
  }
  return [...places.values()];
}

/** Places named earlier, as their tabs are now: one closed since then opens nothing. */
export function currentPlaces(
  places: readonly NamedPlace[],
  source: TabSource,
): readonly NamedPlace[] {
  return places.map((place) =>
    place.destination === null || source.tabs.get(place.destination.tabId)
      ? place
      : { ...place, destination: null },
  );
}

/** The line under a place's title in a list: its site, or what kind of thing it is. */
export function placeDetail({ icon, site, title }: NamedPlace): string | null {
  if (icon.kind === "site") return site === title ? null : site;
  return icon.kind === "phone" ? "Phone" : "App";
}

/** Why a place opens nothing: its page closed, or the agent finished with the app or phone. */
export function placeEnding(place: NamedPlace): "Closed" | "Finished" | null {
  if (place.destination !== null) return null;
  return place.icon.kind === "site" ? "Closed" : "Finished";
}

const placeKinds = [
  { heading: "pages", kinds: ["site"], one: "page" },
  { heading: "apps", kinds: ["app", "opensteer-app"], one: "app" },
  { heading: "phones", kinds: ["phone"], one: "phone" },
] as const satisfies readonly {
  readonly heading: string;
  readonly kinds: readonly PlaceIcon["kind"][];
  readonly one: string;
}[];

function countPlaces(places: readonly NamedPlace[]) {
  return placeKinds.flatMap(({ heading, kinds, one }) => {
    const count = places.filter(({ icon }) =>
      (kinds as readonly PlaceIcon["kind"][]).includes(icon.kind),
    ).length;
    return count === 0 ? [] : [{ count, heading, one }];
  });
}

/** How many places of each kind there are: "2 pages", "5 pages, 1 app". */
export function placesCount(places: readonly NamedPlace[]): string {
  return countPlaces(places)
    .map(({ count, heading, one }) => `${count} ${count === 1 ? one : heading}`)
    .join(", ");
}

/** What a list of places holds: "Pages", "Pages and apps". */
export function placesHeading(places: readonly NamedPlace[]): string {
  const words = countPlaces(places).map(({ heading }) => heading);
  const last = words.pop() ?? "pages";
  const all = words.length === 0 ? last : `${words.join(", ")} and ${last}`;
  return all.charAt(0).toUpperCase() + all.slice(1);
}

export type LiveWorkState = "asking" | "working" | "waiting" | "idle";

/** One conversation in the overview: what it is doing now, and where. */
export interface LiveWorkGroup {
  /** The conversation, which opens it; null for a browser no conversation uses. */
  readonly threadId: string | null;
  /** The conversation's title, or its page's while this client has not read the conversation. */
  readonly title: string;
  readonly state: LiveWorkState;
  /** One short line, or null when there is nothing to say. */
  readonly statusLine: string | null;
  readonly surfaces: readonly SurfaceItem[];
}

const stateRank: Record<LiveWorkState, number> = {
  asking: 0,
  working: 1,
  waiting: 2,
  idle: 3,
};

/**
 * The overview across conversations: each conversation that needs the person,
 * is working, or has a browser or app open, with the surfaces it uses. A
 * surface appears once, under the most specific listed conversation using it,
 * so a task's page is not repeated under the conversation that delegated it.
 * Every open browser appears, including one whose conversation this client
 * has not read, so nothing left open is out of reach.
 */
export function liveWork(
  snapshot: LiveWorkSource,
  options: {
    /** What a conversation's reply under way says it is doing, when this client knows. */
    readonly composingLabel?: (threadId: string) => string | null;
  } = {},
): LiveWorkGroup[] {
  const waiting = threadsWaitingOnReader(snapshot.waitingRequests);
  const shown = mergeTaskEntries(snapshot.tasks?.entries ?? [], snapshot.activeTasks).map(
    ({ thread }) => thread,
  );
  const depth = new Map(shown.map((thread) => [thread.id, threadDepth(snapshot, thread.id)]));
  // Deepest conversations claim their surfaces first, so a task keeps its own page.
  const claimed = new Set<string>();
  const surfacesByThread = new Map<string, SurfaceItem[]>();
  for (const thread of [...shown].sort(
    (left, right) => (depth.get(right.id) ?? 0) - (depth.get(left.id) ?? 0),
  )) {
    const own = conversationSurfaces(snapshot, thread.id).filter((item) => !claimed.has(item.key));
    for (const item of own) claimed.add(item.key);
    surfacesByThread.set(thread.id, own);
  }
  const listed = shown
    .map((thread): LiveWorkGroup & { readonly updatedAt: string } => {
      const surfaces = surfacesByThread.get(thread.id) ?? [];
      const work = taskWorkView(thread);
      const state: LiveWorkState = waiting.has(thread.id)
        ? "asking"
        : work.outstanding
          ? work.tone
          : thread.status === "running"
            ? "working"
            : thread.status === "waiting"
              ? "waiting"
              : "idle";
      return {
        state,
        statusLine:
          state === "asking"
            ? statusLine(state, thread.id, surfaces, options)
            : (work.line ?? statusLine(state, thread.id, surfaces, options)),
        surfaces,
        threadId: thread.id,
        title: thread.title,
        updatedAt: thread.updatedAt,
      };
    })
    .filter(
      (group) => group.state !== "idle" || group.statusLine !== null || group.surfaces.length > 0,
    )
    .sort(
      (left, right) =>
        stateRank[left.state] - stateRank[right.state] ||
        right.updatedAt.localeCompare(left.updatedAt),
    )
    .map(({ updatedAt: _updatedAt, ...group }): LiveWorkGroup => group);
  // A tab in use by work this client has not read still appears, so nothing is out of reach.
  const unlisted = placeList(snapshot)
    .filter((place) => place.tab.usedBy.length > 0 && !claimed.has(place.key))
    .map((place): LiveWorkGroup => ({
      state: "idle",
      statusLine: null,
      surfaces: [surfaceItem(place)],
      threadId:
        place.tab.usedBy.map(tabWorkOwner).find((owner) => owner.kind === "task")?.threadId ?? null,
      title: place.title,
    }));
  return [...listed, ...unlisted];
}

function statusLine(
  state: LiveWorkState,
  threadId: string,
  surfaces: readonly SurfaceItem[],
  options: { readonly composingLabel?: (threadId: string) => string | null },
): string | null {
  if (state === "asking") return "Asking";
  if (state === "waiting") return "Waiting on someone";
  if (state === "idle") return null;
  const acting = surfaces.find((item) => item.acting);
  if (acting?.kind === "page") return acting.site ? `On ${acting.site}` : `In ${acting.title}`;
  if (acting?.kind === "window") return `Using ${acting.tab.appName ?? acting.title}`;
  return options.composingLabel?.(threadId) ?? "Working";
}

/** How many hand-offs separate a conversation from the one that started its work. */
function threadDepth(snapshot: Pick<HostSnapshot, "assignments">, threadId: string): number {
  const parents = new Map<string, string>();
  for (const assignment of Object.values(snapshot.assignments)) {
    parents.set(assignment.workerThread.id, assignment.parentThreadId);
  }
  let depth = 0;
  const seen = new Set([threadId]);
  for (let current = parents.get(threadId); current !== undefined; current = parents.get(current)) {
    if (seen.has(current)) break;
    seen.add(current);
    depth += 1;
  }
  return depth;
}
