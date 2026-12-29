import { outsideName } from "@opensteer/shared/outsideName";
import {
  tabWorkOwner,
  type AgentLive,
  type AgentOperationTarget,
  type Tab,
  type TabId,
  type ThreadId,
} from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { computerGlyph, computerStatus, type ComputerGlyph } from "../computers/computers.js";
import { devicesView, isHomeDevice } from "../computers/devices.js";
import { hostedPlaces } from "./browser-controller.js";
import { orderedBrowserProfiles } from "./browser-choice.js";
import type { HostSnapshot } from "./client.js";
import type { ConnectedAgentNow } from "./connected-agents-now.js";
import { machineSelfRunnerId } from "./device-projection.js";
import { named, type SentencePart } from "./sentence-parts.js";
import { browserProfileMark } from "./start-page-model.js";

/*
 * The person's browsers and devices, one row each, for every list that shows them beside the
 * agents: the agents menu, the menu bar, a browser app's own sheet. Rows come out finished, as plain
 * data, so whatever draws them decides nothing: which come first, who is named, what is said.
 *
 * The second line names only those using it now. Availability stays at the end.
 */

/** Opensteer's own agents, which run the person's tasks, as one agent among the others. */
export const ownAgentName = "Opensteer";
const inTheCloud = "Cloud";
const offline = "Offline";
/** What fits a row beside its place: more names would push the count of the rest off its end. */
const namesSaid = 2;

export interface SharedListRow {
  readonly id: string;
  /** What the person or, for a browser made for it, an agent called it. */
  readonly name: string;
  /** Who is on it now and where, with outside names kept apart. */
  readonly lineParts: readonly SentencePart[];
  /** Somebody is on it, as the line says: at work, or holding a tab there between two steps. */
  readonly inUse: boolean;
  /** One of them acts at this moment. */
  readonly working: boolean;
  /** Current operators, by connection so even namesakes have separate Stop buttons. */
  readonly operators?: readonly string[];
  /**
   * Only what isn't expected: that it is offline, and where a browser is once the person has them in
   * more than one place. Else empty.
   */
  readonly end: string;
  /** False when it is known to be away. */
  readonly here: boolean;
}
export interface SharedBrowserRow extends SharedListRow {
  readonly kind: "browser";
  /** It runs in the cloud, on no computer of the person's. */
  readonly cloud: boolean;
  /** The letter and colour it wears wherever it is drawn. */
  readonly mark: { readonly initial: string; readonly tint: string };
  /** What opening it shows: the tab an agent took up last, else the one that changed last. */
  readonly tabId: TabId | null;
}
export interface SharedDeviceRow extends SharedListRow {
  readonly kind: "device";
  readonly glyph: ComputerGlyph;
}
export interface SharedList {
  readonly browsers: readonly SharedBrowserRow[];
  readonly devices: readonly SharedDeviceRow[];
}

/** A tab a connected agent holds, or a task it started that works. */
export type AgentHolding =
  | { readonly kind: "tab"; readonly id: TabId; readonly name: string }
  | { readonly kind: "task"; readonly id: ThreadId; readonly name: string };

/** A task at work, as far as the list reads it. */
export interface SharedListTask {
  readonly id: ThreadId;
  readonly title: string;
  readonly originConnectionId?: string | undefined;
}

/** A connected agent by the name its own list gives it, where that list names it. */
export interface SharedListAgent {
  readonly id: string;
  readonly name: string;
}

export function sharedList(input: {
  readonly snapshot: Pick<
    HostSnapshot,
    "browserProfiles" | "browserPlacements" | "machines" | "identityConfig"
  >;
  readonly tabs: Iterable<Tab>;
  /** The agents of the list below, in its order; those the person stopped left out. */
  readonly agents: readonly SharedListAgent[];
  readonly now: readonly Pick<ConnectedAgentNow, "connectionId" | "state" | "places">[];
  /** Tasks at work: one that rests still holds its tabs, and uses none of them. */
  readonly runningTasks: readonly SharedListTask[];
  /** The Home answers: only then is anyone at work now, or a device awake. */
  readonly live: boolean;
  readonly hereId?: string | null;
  readonly clock?: Date;
}): SharedList {
  const { snapshot, agents, live } = input;
  const clock = input.clock ?? new Date();
  const hereId = input.hereId ?? null;
  const tabs = [...input.tabs];
  const cloud = snapshot.identityConfig?.homeKind === "cloud-computer";
  const reachable = (machine: MachineSummary) =>
    computerStatus(machine, clock, { alwaysOn: cloud && isHomeDevice(machine) }).tone === "online";
  const running = new Set<string>(input.runningTasks.map(({ id }) => id));
  const hosted = new Map(
    hostedPlaces(snapshot.browserPlacements).map((place) => [place.profileId, place]),
  );
  /** Who has a tab. One no longer listed was disconnected or stopped, and is letting go of it. */
  const holders = (tab: Tab) =>
    tab.usedBy.flatMap((holder) => {
      const owner = tabWorkOwner(holder);
      const since = holder.since ?? "";
      if (owner.kind === "task")
        return running.has(owner.threadId) ? [{ ...own, working: true, since }] : [];
      const user = agentAt(owner.connectionId);
      return user ? [{ ...user, working: atWork(owner.connectionId), since }] : [];
    });
  const agentAt = (id: string) => {
    const rank = agents.findIndex((agent) => agent.id === id);
    const agent = agents[rank];
    return agent ? { key: agent.id, name: agent.name, rank } : null;
  };
  const atWork = (id: string) =>
    input.now.some(({ connectionId, state }) => connectionId === id && state === "working");
  /** The connected agents the Home says work now on what `here` names, and on what of it. */
  const workingAt = (
    here: (grant: AgentOperationTarget["grant"], device: AgentOperationTarget["device"]) => boolean,
  ) =>
    input.now.flatMap(({ connectionId, state, places }) => {
      const user = state === "working" ? agentAt(connectionId) : null;
      return user
        ? places
            .filter(({ grant, device }) => here(grant, device))
            .map((target) => ({ ...user, working: true, what: target.name }))
        : [];
    });
  const profiles = orderedBrowserProfiles(snapshot, hereId);
  const places = new Set(
    profiles.map(({ id, homeRunnerId }) => (hosted.has(id) ? inTheCloud : homeRunnerId)),
  );
  const browsers = profiles.map((profile): SharedBrowserRow => {
    const mine = tabs.filter((tab) => tab.kind === "page" && tab.profile?.profileId === profile.id);
    const held = mine.flatMap((tab) => holders(tab).map((user) => ({ ...user, tab })));
    // At work here without a tab of its own yet, or between two: its own row says so as well.
    const working = workingAt(
      (grant) => grant.kind === "browser-profile" && grant.profileId === profile.id,
    );
    const users = [...held, ...working];
    const latest = held.reduce<(typeof held)[number] | null>(
      (best, each) => (best === null || each.since > best.since ? each : best),
      null,
    );
    const place = hosted.get(profile.id);
    const machine = snapshot.machines.find(
      (candidate) =>
        profile.homeRunnerId !== null && machineSelfRunnerId(candidate) === profile.homeRunnerId,
    );
    const here = place
      ? !place.missing && place.placement.available
      : machine !== undefined && reachable(machine);
    return {
      kind: "browser",
      id: profile.id,
      name: profile.name,
      cloud: place !== undefined,
      mark: browserProfileMark(profile.id, profile.name, profile.colour),
      lineParts: live ? usingParts(users, held) : [],
      inUse: live && users.length > 0,
      working: live && users.some(({ working }) => working),
      // Holding a tab while using a different app does not mean it is being worked on.
      operators: live
        ? distinct([
            ...working,
            ...held.filter(
              (user) =>
                user.working &&
                !input.now.some((item) => item.connectionId === user.key && item.places.length),
            ),
          ]).map(({ key }) => key)
        : [],
      end: [
        ...(places.size > 1 ? [place ? inTheCloud : (machine?.name ?? "")] : []),
        ...(live && !here ? [offline] : []),
      ]
        .filter(Boolean)
        .join(" · "),
      here: here || !live,
      tabId:
        latest?.tab.tabId ??
        mine.reduce<Tab | null>(
          (best, tab) => (best === null || tab.updatedAt > best.updatedAt ? tab : best),
          null,
        )?.tabId ??
        null,
    };
  });

  const devices = devicesView({ machines: snapshot.machines, sessions: [], hereId }).devices.map(
    ({ machine }): SharedDeviceRow => {
      const here = !live || reachable(machine);
      const users = [
        ...workingAt(
          (grant, device) => device?.id === machine.id && grant.kind !== "browser-profile",
        ),
        ...(machine.access?.activeSessions ?? [])
          .filter((session) => !session.ending)
          .map((session) => ({ ...own, what: session.threadTitle })),
      ];
      return {
        kind: "device",
        id: machine.id,
        name: machine.name,
        glyph: computerGlyph(machine),
        lineParts: live ? usingDeviceParts(users) : [],
        inUse: live && users.length > 0,
        working: live && users.length > 0,
        operators: live ? distinct(users).map(({ key }) => key) : [],
        end: here ? "" : offline,
        here,
      };
    },
  );
  return { browsers, devices };
}

/** What one agent is at: its tabs, the one it took up last first, then the tasks it started. */
export function agentHoldings(
  connectionId: string,
  tabs: Iterable<Tab>,
  runningTasks: readonly SharedListTask[],
  live?: AgentLive | null,
  listedTasks?: readonly SharedListTask[],
): readonly AgentHolding[] {
  const held = [...tabs].flatMap((tab) =>
    tab.usedBy.flatMap((holder) => {
      const owner = tabWorkOwner(holder);
      return owner.kind === "agent" && owner.connectionId === connectionId
        ? [{ tab, since: holder.since ?? "" }]
        : [];
    }),
  );
  const current = live?.place?.kind === "tab" ? live.place.tabId : null;
  const tasks = (
    listedTasks ??
    runningTasks.filter(({ originConnectionId }) => originConnectionId === connectionId)
  ).map(({ id, title }) => ({ kind: "task" as const, id, name: title }));
  const pages = held
    .sort(
      (left, right) =>
        Number(right.tab.tabId === current) - Number(left.tab.tabId === current) ||
        right.since.localeCompare(left.since) ||
        left.tab.tabId.localeCompare(right.tab.tabId),
    )
    .map(({ tab }) => ({ kind: "tab" as const, id: tab.tabId, name: tabName(tab) }));
  return live && !live.acting && tasks.length ? [...tasks, ...pages] : [...pages, ...tasks];
}

/** A single live operation can name its page when the agent holds it in that browser. */
export function livePage(live: AgentLive | null, tabs?: HostSnapshot["tabs"]) {
  if (live?.operations.length !== 1 || live.place?.kind !== "tab") return null;
  const tab = tabs?.rows.get(live.place.tabId);
  const grant = live.operations[0]!.target.grant;
  if (!tab || grant.kind !== "browser-profile" || tab.profile?.profileId !== grant.profileId)
    return null;
  const held = tab.usedBy.some((holder) => {
    const owner = tabWorkOwner(holder);
    return owner.kind === "agent" && owner.connectionId === live.connectionId;
  });
  return held ? { tabId: tab.tabId, title: tabName(tab), site: "" } : null;
}

/** A page still loading has no title yet: then its site, else what it is. */
function tabName({ title, url, appName }: Tab): string {
  const name = outsideName(title, 255) || (appName && outsideName(appName, 255));
  if (name) return name;
  const site = url && URL.canParse(url) ? new URL(url).host : "";
  return site || "New tab";
}

const own = { key: "own", name: ownAgentName, rank: -1 };
interface User {
  readonly key: string;
  readonly name: string;
  readonly rank: number;
}

/**
 * Whether these rows tell the person anything beside their agents. With one computer, no browser
 * in the cloud and nobody connected they don't: every row would say what is there anyway.
 */
export function sharedListTells(
  { browsers, devices }: Pick<SharedList, "browsers" | "devices">,
  agents: number,
): boolean {
  return agents > 0 || devices.length > 1 || browsers.some(({ cloud }) => cloud);
}

/** Rows of a section shown before the rest wait behind "3 more". */
const sharedListShown = 3;

/**
 * The rows to show first, in their own order: those in use before the others, as many as `shown`.
 * One row is never hidden alone: its place would be taken by the line that says so.
 */
export function firstRows<Row extends { readonly inUse: boolean }>(
  rows: readonly Row[],
  shown = sharedListShown,
): readonly Row[] {
  if (rows.length <= shown + 1) return rows;
  const first = [...rows]
    .sort((left, right) => Number(right.inUse) - Number(left.inUse))
    .slice(0, shown);
  return rows.filter((row) => first.includes(row));
}

/** Whether two lists read the same, so a menu redraws only when a row of it moves. */
export function sameSharedList(left: SharedList | null, right: SharedList | null): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/** "ChatGPT · Orders", "T3 Code · 20 tabs", "ChatGPT, Claude". */
function usingParts(
  users: readonly User[],
  held: readonly { readonly tab: Tab }[],
): readonly SentencePart[] {
  const who = distinct(users);
  if (who.length !== 1) return namesParts(who.map(({ name }) => name));
  const tabs = new Set(held.map(({ tab }) => tab.tabId));
  if (tabs.size > 1) return [named(who[0]!.name), ` · ${tabs.size} tabs`];
  const title = held[0]?.tab.title.trim();
  return title ? [named(who[0]!.name), " · ", named(title)] : [named(who[0]!.name)];
}
function usingDeviceParts(
  users: readonly (User & { readonly what: string })[],
): readonly SentencePart[] {
  const who = distinct(users);
  if (who.length !== 1) return namesParts(who.map(({ name }) => name));
  const what = users.length === 1 ? users[0]!.what.trim() : "";
  return what ? [named(who[0]!.name), " · ", named(what)] : [named(who[0]!.name)];
}

function namesParts(names: readonly string[]): readonly SentencePart[] {
  const said = names.slice(0, namesSaid);
  const parts = said.flatMap((name, index): SentencePart[] =>
    index ? [", ", named(name)] : [named(name)],
  );
  return said.length < names.length ? [...parts, ` and ${names.length - said.length} more`] : parts;
}
/** Each once, as the list of agents has them, so a name keeps its place while others come and go. */
function distinct<Item extends User>(items: readonly Item[]): Item[] {
  const seen = new Set<string>();
  return items
    .filter(({ key }) => !seen.has(key) && seen.add(key))
    .sort((left, right) => left.rank - right.rank);
}
