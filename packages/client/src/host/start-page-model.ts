import { machineSelfRunnerId } from "./device-projection.js";
import { parseNavigationInput, webSearchUrl, type NavigationInput } from "./navigation-input.js";
import {
  computerAppIdentityKey,
  type ApprovedComputerApp,
  type BrowserPlacementSelector,
  type PluginSummaryView,
} from "@opensteer/protocol";
import {
  computerNotReadyStatus,
  newOwnerViewReadiness,
  type ComputerNotReady,
} from "../integrations/computer-reasons.js";
import { deviceElsewhere, type DeviceElsewhere } from "../computers/computers.js";
import type { HostSnapshot } from "./client.js";
import type { BrowserHistoryPage } from "./browser-history.js";
import { placeList, placeSearchFields, type PlaceItem } from "./places.js";
import type { TabLayout, TabTarget } from "@opensteer/core";
import { matchSearch, rankSearch, searchQuery, searchText, type SearchField } from "./search.js";
import type { TabDestination } from "./surfaces.js";

export type BrowserIdentityChoice =
  { readonly kind: "profile"; readonly profileId: string } | { readonly kind: "guest" };
const tints = ["#6e77c7", "#b66b88", "#408f83", "#b57c3a", "#8868ae", "#447eab"] as const;
export function profileTint(profileId: string): string {
  let hash = 2166136261;
  for (const char of profileId) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return tints[(hash >>> 0) % tints.length]!;
}
export type PlaceBrowserIdentity =
  | { readonly kind: "guest"; readonly name: "Guest" }
  | {
      readonly kind: "profile";
      readonly profileId: string;
      readonly name: string;
      readonly initial: string;
      readonly tint: string;
      readonly available: boolean;
    };
export function browserIdentity(
  profileId: string | null,
  profiles: HostSnapshot["browserProfiles"],
): PlaceBrowserIdentity {
  if (profileId === null) return { kind: "guest", name: "Guest" };
  const profile = profiles.find((profile) => profile.id === profileId);
  const name = profile?.name ?? "Profile unavailable";
  return {
    kind: "profile",
    profileId,
    name,
    initial: Array.from(name.trim())[0]?.toLocaleUpperCase() ?? "?",
    tint: profileTint(profileId),
    available: !!profile,
  };
}
export type StartPageInput = NavigationInput;
export const detectStartPageInput = parseNavigationInput;
export function profileBadgesVisible(places: readonly Pick<PlaceItem, "identity">[]): boolean {
  return (
    new Set(
      places.flatMap((place) =>
        place.identity
          ? [place.identity.kind === "profile" ? place.identity.profileId : "guest"]
          : [],
      ),
    ).size >= 2
  );
}
export type StartPageAction =
  | {
      readonly kind: "switch-to-place";
      readonly destination: TabDestination;
      readonly placeKey: string;
    }
  | {
      readonly kind: "open-url";
      readonly target: { readonly identity: BrowserIdentityChoice };
      readonly url: string;
      readonly placement?: BrowserPlacementSelector;
    }
  | {
      readonly kind: "search-web";
      readonly target: { readonly identity: BrowserIdentityChoice };
      readonly query: string;
      readonly placement?: BrowserPlacementSelector;
    }
  | {
      /** An approved app's window or a phone, opened as a tab. */
      readonly kind: "open-tab";
      readonly target: TabTarget;
    };
export interface StartPageResult {
  readonly key: string;
  /** What the row is, which decides its mark: a site, an open tab, an app, a phone, a recent site, the search. */
  readonly kind: "address" | "tab" | "app" | "phone" | "recent" | "search";
  readonly title: string;
  readonly fillText?: string;
  /** The page in history a row opens, which removing the row forgets. */
  readonly historyUrl?: string;
  /** The profile whose history keeps `historyUrl`. */
  readonly historyProfileId?: string;
  /** Muted words after the title: the app's computer, or a recent site's nothing. */
  readonly detail: string | null;
  readonly label: string;
  readonly available: boolean;
  readonly action: StartPageAction;
  /** The open tab or view a "Switch to" row names. */
  readonly place?: PlaceItem;
  /** The approved app or phone an "Open" row names. */
  readonly app?: ApprovedComputerApp;
  /** The person's own Opensteer app an "Open" row names: a row of kind `app` with no `app`. */
  readonly plugin?: PluginSummaryView;
  /** Why that app or phone can't be opened now: its row says so in place of what Enter does. */
  readonly notReady?: ComputerNotReady;
}
export interface StartPageGroup {
  readonly machineId: string;
  readonly label: string;
  readonly kind: "apps" | "phone";
  readonly local: boolean;
  /**
   * Why the computer can't show these apps, or the phone itself, now — the
   * answer their views give — or null when it can. Groups that can come first.
   */
  readonly readiness: ComputerNotReady | null;
  readonly items: readonly ApprovedComputerApp[];
}
export interface StartPageProfileChoice {
  readonly identity: BrowserIdentityChoice;
  readonly presentation: PlaceBrowserIdentity;
  /** The device the profile lives on, named only when it is not the one the reader is at. */
  readonly device: DeviceElsewhere | null;
  /**
   * The device the profile lives on, here or not, while it is away: opening
   * waits for it rather than browse anywhere else. Null for Guest, a profile
   * with no home yet, and a home that is there.
   */
  readonly away: string | null;
  readonly available: boolean;
}

/**
 * The profile `identity` names among New tab's, or, for one the person no longer has, that profile
 * as never openable: a site pinned in it still says which it was.
 */
export function startPageProfile(
  index: Pick<StartPageIndex, "profiles">,
  identity: BrowserIdentityChoice,
): StartPageProfileChoice {
  return (
    index.profiles.find((profile) => sameIdentity(profile.identity, identity)) ?? {
      identity,
      presentation: browserIdentity(identity.kind === "profile" ? identity.profileId : null, []),
      device: null,
      away: null,
      available: false,
    }
  );
}

/**
 * The profile a result opens with: a page its own, and what is typed the chosen one (`choice`).
 * Anything that opens no page opens with no profile, so it is the chosen one too.
 */
export function startPageResultProfile(
  index: Pick<StartPageIndex, "profiles">,
  result: Pick<StartPageResult, "action">,
  choice: BrowserIdentityChoice,
): StartPageProfileChoice {
  const { action } = result;
  return startPageProfile(
    index,
    action.kind === "open-url" || action.kind === "search-web" ? action.target.identity : choice,
  );
}

/** Why a profile can't open now, naming where it lives: "Work is on Mac mini, which is offline." */
export function profileAwayWords(profile: StartPageProfileChoice): string | null {
  return profile.away === null
    ? null
    : `${profile.presentation.name} is on ${profile.away}, which is offline.`;
}
export interface StartPageModel {
  readonly choice: BrowserIdentityChoice;
  readonly profiles: readonly StartPageProfileChoice[];
  readonly groups: readonly StartPageGroup[];
  readonly results: readonly StartPageResult[];
}
export interface StartPageModelInput {
  readonly snapshot: HostSnapshot;
  readonly query: string;
  readonly sourcePlace?: PlaceItem | null;
  readonly lastChoice?: BrowserIdentityChoice | null;
  readonly localMachineId?: string | null;
  readonly approvedApps?: readonly ApprovedComputerApp[];
  readonly history?: readonly BrowserHistoryPage[];
}
/** Includes the default action. */
export const startPageResultLimit = 8;

/**
 * The default identity, frozen by the caller at entry: the source tab's identity
 * (an agent's Guest has none to give), then the person's last explicit choice,
 * then Guest.
 */
export function startPageChoice(input: {
  readonly sourcePlace?: PlaceItem | null;
  readonly lastChoice?: BrowserIdentityChoice | null;
}): BrowserIdentityChoice {
  const source = input.sourcePlace?.identity;
  return source?.kind === "profile"
    ? { kind: "profile", profileId: source.profileId }
    : source?.kind === "guest" && input.sourcePlace?.tab.openedBy === "person"
      ? { kind: "guest" }
      : (input.lastChoice ?? { kind: "guest" });
}

interface IndexedPlace {
  readonly fillText: string;
  readonly place: PlaceItem;
  readonly fields: readonly SearchField[];
}
interface IndexedApp {
  readonly app: ApprovedComputerApp;
  readonly group: StartPageGroup;
  readonly placeKey: string;
  readonly fields: readonly SearchField[];
  readonly available: boolean;
}
interface IndexedPlugin {
  readonly plugin: PluginSummaryView;
  readonly fields: readonly SearchField[];
}
/**
 * Everything typing searches, joined once per catalog, profile, placement or
 * approval change: a keystroke only filters it.
 */
export interface StartPageIndex {
  readonly profiles: readonly StartPageProfileChoice[];
  readonly groups: readonly StartPageGroup[];
  readonly places: readonly IndexedPlace[];
  readonly apps: readonly IndexedApp[];
  /** The person's own Opensteer apps, found by name; none unless the caller lists them. */
  readonly plugins: readonly IndexedPlugin[];
  readonly connected: boolean;
}
export function startPageIndex(input: {
  readonly snapshot: HostSnapshot;
  readonly places?: readonly PlaceItem[];
  readonly approvedApps?: readonly ApprovedComputerApp[];
  /** The person's own Opensteer apps (plugins with a page), as `plugins.installed.list` gives them. */
  readonly plugins?: readonly PluginSummaryView[];
  readonly localMachineId?: string | null;
  /** The current choice, listed even when its profile has gone, so it is refused, not swapped. */
  readonly choice?: BrowserIdentityChoice;
}): StartPageIndex {
  const { snapshot } = input;
  const connected = snapshot.connection === "connected";
  const identities: BrowserIdentityChoice[] = [
    ...snapshot.browserProfiles.map((profile) => ({
      kind: "profile" as const,
      profileId: profile.id,
    })),
    { kind: "guest" },
  ];
  const choice = input.choice;
  if (
    choice?.kind === "profile" &&
    !snapshot.browserProfiles.some((profile) => profile.id === choice.profileId)
  )
    identities.unshift(choice);
  const anyBrowser = snapshot.browserPlacements.some((placement) => placement.available);
  const profiles = identities.map((identity): StartPageProfileChoice => {
    const presentation = browserIdentity(
      identity.kind === "profile" ? identity.profileId : null,
      snapshot.browserProfiles,
    );
    const homeId =
      identity.kind === "profile"
        ? (snapshot.browserProfiles.find(({ id }) => id === identity.profileId)?.homeRunnerId ??
          null)
        : null;
    const home =
      homeId === null
        ? undefined
        : snapshot.machines.find((machine) => machineSelfRunnerId(machine) === homeId);
    const away = home && home.status !== "online" ? home.name : null;
    return {
      identity,
      presentation,
      device: deviceElsewhere(snapshot.machines, home?.id ?? null, input.localMachineId ?? null),
      away,
      // A profile with a home opens only there; Guest and a profile with no
      // home yet open wherever the Host places them.
      available:
        connected &&
        (presentation.kind === "guest" || presentation.available) &&
        (home ? away === null : anyBrowser),
    };
  });
  const groups: StartPageGroup[] = [];
  for (const app of input.approvedApps ?? []) {
    const machine = snapshot.machines.find((machine) => machine.id === app.machineId);
    if (!machine) continue;
    const kind = app.target.kind === "phone" ? "phone" : "apps";
    const held = groups.findIndex(
      (group) => group.machineId === app.machineId && group.kind === kind,
    );
    if (held < 0)
      groups.push({
        machineId: app.machineId,
        label: machine.name,
        local: app.machineId === input.localMachineId,
        kind,
        readiness: newOwnerViewReadiness(machine, kind === "phone"),
        items: [app],
      });
    else {
      const group = groups[held]!;
      groups[held] = {
        ...group,
        items: [...group.items, app].sort(
          (a, b) => a.name.localeCompare(b.name) || a.connectionId.localeCompare(b.connectionId),
        ),
      };
    }
  }
  groups.sort(
    (a, b) =>
      Number(a.readiness !== null) - Number(b.readiness !== null) ||
      Number(a.kind === "phone") - Number(b.kind === "phone") ||
      Number(b.local) - Number(a.local) ||
      a.label.localeCompare(b.label) ||
      a.machineId.localeCompare(b.machineId),
  );
  const listed = input.places ?? placeList(snapshot);
  const groupNames = tabGroupNames(snapshot.tabs.layout);
  // A tab is found here by what finds it in the sidebar.
  const places = listed.map((place) =>
    indexedPlace(place, groupNames.get(place.tab.tabId) ?? null),
  );
  const apps = groups.flatMap((group) =>
    group.items.map((app): IndexedApp => ({
      app,
      group,
      placeKey: approvedAppItemKey(app),
      fields: [
        { text: searchText(app.name), weight: 1 },
        { text: searchText(app.target.kind === "app" ? "" : "phone"), weight: 0.5 },
      ],
      available: connected && group.readiness === null,
    })),
  );
  const plugins = (input.plugins ?? []).map((plugin): IndexedPlugin => ({
    plugin,
    fields: [{ text: searchText(plugin.name), weight: 1, inside: true }],
  }));
  return { profiles, groups, places, apps, plugins, connected };
}

/**
 * A tab's search fields, kept with the tab: `placeOf` returns the same place until its tab or
 * profile changes, so a change to one tab folds only that tab's words again. Folding every tab's
 * on every change cost about 6 ms at a thousand tabs, on each update the start page or an address
 * bar saw.
 */
const indexedPlaces = new WeakMap<
  PlaceItem,
  { readonly group: string | null; readonly indexed: IndexedPlace }
>();

function indexedPlace(place: PlaceItem, group: string | null): IndexedPlace {
  const held = indexedPlaces.get(place);
  if (held && held.group === group) return held.indexed;
  const indexed: IndexedPlace = {
    place,
    fillText: place.kind === "page" ? (place.tab.url ?? place.site ?? place.title) : place.title,
    fields: placeSearchFields(place, group),
  };
  indexedPlaces.set(place, { group, indexed });
  return indexed;
}

const tabGroupNamesCache = new WeakMap<TabLayout, ReadonlyMap<string, string>>();

/** Each grouped tab's group name, read once per layout (as `tabGroupOf` finds it: the first). */
function tabGroupNames(layout: TabLayout): ReadonlyMap<string, string> {
  const held = tabGroupNamesCache.get(layout);
  if (held) return held;
  const names = new Map<string, string>();
  for (const item of layout.items)
    if (item.kind === "group")
      for (const tabId of item.group.tabIds)
        if (!names.has(tabId)) names.set(tabId, item.group.name);
  tabGroupNamesCache.set(layout, names);
  return names;
}

/** A completion is drawn only from URLs the person explicitly typed, never untyped visits. */
export function inlineAutocomplete(
  query: string,
  history: readonly BrowserHistoryPage[],
): string | null {
  if (!query || query.trim() !== query || /\s/u.test(query)) return null;
  const lower = query.toLocaleLowerCase();
  const matches = history.filter(
    (entry) =>
      entry.typedCount > 0 &&
      displayAddress(entry.url).toLocaleLowerCase().startsWith(lower) &&
      displayAddress(entry.url).length > query.length,
  );
  matches.sort((a, b) => b.typedCount - a.typedCount || b.lastVisitAt.localeCompare(a.lastVisitAt));
  const match = matches[0];
  return match ? query + displayAddress(match.url).slice(query.length) : null;
}

/** The default is stable and first. A navigate and a switch to the same URL are distinct actions. */
export function startPageResults(
  index: StartPageIndex,
  input: {
    readonly query: string;
    readonly choice: BrowserIdentityChoice;
    readonly history?: readonly BrowserHistoryPage[];
    readonly suggestions?: readonly string[];
    readonly completion?: string | null;
    readonly includeApps?: boolean;
  },
): readonly StartPageResult[] {
  const words = searchQuery(input.query);
  if (!words.length) return [];
  const target = { identity: input.choice };
  const selected =
    index.profiles.find((profile) => sameIdentity(profile.identity, input.choice)) ??
    index.profiles.at(-1)!;
  const name = selected.presentation.name;
  // A page opens in the profile it was visited in, so each says its own; one from a profile not
  // listed now is left out, as Recent leaves it.
  const visitedIn = new Map(
    index.profiles.flatMap((profile) =>
      profile.identity.kind === "profile" ? [[profile.identity.profileId, profile] as const] : [],
    ),
  );
  const history = (input.history ?? []).filter((entry) => visitedIn.has(entry.profileId));
  const text = input.completion ?? input.query;
  const completedEntry = history.find(
    (entry) =>
      entry.typedCount > 0 &&
      displayAddress(entry.url).toLocaleLowerCase() === text.toLocaleLowerCase(),
  );
  const detected = completedEntry
    ? { kind: "url" as const, url: completedEntry.url }
    : detectStartPageInput(text);
  if (detected.kind === "invalid" || detected.kind === "empty") return [];
  // What is typed opens with the chosen profile, so only that profile's page is the same page.
  const chosenProfileId = input.choice.kind === "profile" ? input.choice.profileId : null;
  const defaultHistory = history.find(
    (entry) =>
      entry.profileId === chosenProfileId && detected.kind === "url" && entry.url === detected.url,
  );
  const results: StartPageResult[] = [];
  if (detected.kind === "url" || detected.kind === "search")
    results.push({
      key: detected.kind === "url" ? "navigate" : "search",
      kind: detected.kind === "url" ? "address" : "search",
      title: text,
      fillText: text,
      ...(defaultHistory
        ? { historyUrl: defaultHistory.url, historyProfileId: defaultHistory.profileId }
        : {}),
      detail: null,
      label: `${detected.kind === "url" ? "Go to site" : "Search the web"} · ${name}`,
      available: selected.available,
      action:
        detected.kind === "url"
          ? { kind: "open-url", target, url: detected.url }
          : { kind: "search-web", target, query: detected.query },
    });
  for (const suggestion of input.suggestions ?? [])
    results.push({
      key: `suggest:${suggestion}`,
      kind: "search",
      title: suggestion,
      fillText: suggestion,
      detail: null,
      label: `Search the web · ${name}`,
      available: selected.available,
      action: { kind: "search-web", target, query: suggestion },
    });
  for (const entry of rankSearch(history, (entry) =>
    matchSearch(
      [
        { text: searchText(displayAddress(entry.url)), weight: 1 },
        { text: searchText(entry.url), weight: 1 },
        { text: searchText(new URL(entry.url).host), weight: 1 },
        { text: searchText(entry.title), weight: 0.8 },
      ],
      words,
    ),
  ).map((match) => match.item)) {
    const profile = visitedIn.get(entry.profileId)!;
    results.push({
      key: `history:${entry.profileId}:${entry.url}`,
      kind: "recent",
      title: displayAddress(entry.url),
      fillText: displayAddress(entry.url),
      detail: entry.title || null,
      historyUrl: entry.url,
      historyProfileId: entry.profileId,
      label: `Go to site · ${profile.presentation.name}`,
      available: profile.available,
      action: { kind: "open-url", target: { identity: profile.identity }, url: entry.url },
    });
  }
  const shownKeys = new Set<string>();
  for (const {
    item: { place, fillText },
  } of rankSearch(index.places, (entry) => {
    const address = parseNavigationInput(entry.fillText);
    return detected.kind === "url" && address.kind === "url" && detected.url === address.url
      ? { score: 100, ranges: [], hint: null }
      : matchSearch(entry.fields, words);
  })) {
    if (input.includeApps === false && place.kind !== "page") continue;
    shownKeys.add(place.key);
    if (place.tab.pluginId) shownKeys.add(pluginItemKey(place.tab.pluginId));
    results.push({
      key: place.key,
      kind: "tab",
      title: place.title,
      fillText,
      detail: place.kind === "page" ? fillText : place.device.name,
      label: "Switch to tab",
      available: place.availability !== "unavailable",
      action: { kind: "switch-to-place", destination: place.destination, placeKey: place.key },
      place,
    });
  }
  if (input.includeApps !== false)
    for (const { plugin, fields } of index.plugins) {
      const key = pluginItemKey(plugin.id);
      if (shownKeys.has(key) || !matchSearch(fields, words)) continue;
      results.push({
        key,
        kind: "app",
        title: plugin.name,
        fillText: plugin.name,
        detail: opensteerAppProvenance,
        label: `Open ${plugin.name}`,
        available: index.connected,
        action: { kind: "open-tab", target: { kind: "plugin", pluginId: plugin.id } },
        plugin,
      });
    }
  const notReady: StartPageResult[] = [];
  if (input.includeApps !== false)
    for (const app of index.apps) {
      if (shownKeys.has(app.placeKey) || !matchSearch(app.fields, words)) continue;
      const phone = app.app.target.kind === "phone";
      const readiness = app.group.readiness;
      (readiness ? notReady : results).push({
        key: `open:${app.app.connectionId}`,
        kind: phone ? "phone" : "app",
        title: app.app.name,
        fillText: app.app.name,
        detail: phone ? null : app.group.label,
        label: readiness
          ? computerNotReadyStatus(readiness).label
          : phone
            ? `Open ${app.app.name}`
            : `Open ${app.app.name} · ${app.group.label}`,
        available: app.available,
        action: {
          kind: "open-tab",
          target: approvedAppTarget(app.app),
        },
        app: app.app,
        ...(readiness ? { notReady: readiness } : {}),
      });
    }
  // The same address opened with another profile is another row: it signs in as someone else.
  const seen = new Set<string>();
  return [...results, ...notReady]
    .filter((row) => {
      const action = row.action;
      const key =
        action.kind === "open-url"
          ? `url:${identityKey(action.target.identity)}:${action.url}`
          : action.kind === "search-web"
            ? `url:${identityKey(action.target.identity)}:${webSearchUrl(action.query)}`
            : row.key;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, startPageResultLimit);
}

/** Where one of the person's own apps lives, said under its name beside the computers' apps. */
export const opensteerAppProvenance = "Opensteer app";

/** The stable key of the person's own app, on New tab and in its results. */
export function pluginItemKey(pluginId: string): string {
  return `plugin:${pluginId}`;
}

/** The stable key of an approved Mac app or phone: the same for every approval of it. */
export function approvedAppItemKey(app: ApprovedComputerApp): string {
  return app.target.kind === "app"
    ? `app:${app.machineId}:${computerAppIdentityKey(app.target.app)}`
    : `phone:${app.machineId}:${app.target.display}`;
}

/** Opening an approved app binds one of its windows; a phone opens its one tab. */
export function approvedAppTarget(app: ApprovedComputerApp): TabTarget {
  return (
    app.target.kind === "phone"
      ? { kind: "phone", computerId: app.machineId }
      : { kind: "window", computerId: app.machineId, bundleId: app.target.app.bundleId }
  ) as TabTarget;
}

function identityKey(identity: BrowserIdentityChoice): string {
  return identity.kind === "profile" ? identity.profileId : "guest";
}

export function sameIdentity(a: BrowserIdentityChoice, b: BrowserIdentityChoice): boolean {
  return a.kind === b.kind && (a.kind === "guest" || a.profileId === (b as typeof a).profileId);
}

/** An address as a person reads it: no scheme, no `www.`, no lone trailing slash. */
export function displayAddress(url: string): string {
  try {
    const parsed = new URL(url);
    const rest = `${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}${parsed.hash}`;
    return `${parsed.host.replace(/^www\./u, "")}${rest}`;
  } catch {
    return url;
  }
}

/** Computes presentation and explicit intents only. Placement and session reuse remain Host decisions. */
export function startPageModel(input: StartPageModelInput): StartPageModel {
  const { snapshot } = input;
  const choice = startPageChoice({
    sourcePlace: input.sourcePlace ?? null,
    lastChoice: input.lastChoice ?? null,
  });
  const index = startPageIndex({
    snapshot,
    approvedApps: input.approvedApps ?? [],
    localMachineId: input.localMachineId ?? null,
    choice,
  });
  return {
    choice,
    profiles: index.profiles,
    groups: index.groups,
    results: startPageResults(index, {
      query: input.query,
      choice,
      history: input.history ?? [],
    }),
  };
}
