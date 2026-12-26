import { tabWorkOwner, type Tab, type TabId, type TabKind } from "@opensteer/core";
import type { PlaceOccupant } from "@opensteer/protocol";
import {
  browserIdentity,
  browserProfileMark,
  displayAddress,
  sameIdentity,
  type PlaceBrowserIdentity,
} from "./start-page-model.js";
import { searchText, type SearchField } from "./search.js";
import type { HostSnapshot } from "./client.js";
import type { TabDestination } from "./surfaces.js";
import { sameValue } from "./tab-store.js";
import type { TabStrip } from "./tab-strip.js";

export type { PlaceOccupant } from "@opensteer/protocol";

export type PlaceIcon =
  | { readonly kind: "opensteer-app" }
  | {
      readonly kind: "site";
      /** The icon its tab's row names, or `lastTabIcon` once that tab has closed; null for none. */
      readonly ref: string | null;
      readonly url: string | null;
      /** The page tab, whose bound session serves its icon; absent for a page named by a message. */
      readonly tabId?: string;
    }
  | {
      readonly kind: "app";
      readonly bundleId: string;
      readonly name: string;
      readonly machineId: string;
    }
  | { readonly kind: "phone" };

/**
 * One tab as every surface draws it: the Host's row plus what this device
 * derives for display. Any kind is closable, groupable and reopenable alike.
 */
export interface PlaceItem {
  readonly key: TabId;
  readonly tab: Tab;
  readonly kind: TabKind;
  readonly destination: TabDestination;
  readonly identity: PlaceBrowserIdentity | null;
  readonly title: string;
  /** A page's host name; null for other kinds and blank pages. */
  readonly site: string | null;
  readonly icon: PlaceIcon;
  readonly device: { readonly machineId: string; readonly name: string };
  readonly occupants: readonly PlaceOccupant[];
  readonly availability: "ready" | "unavailable";
  /** Why the tab cannot be shown now, as the Host words it ("Window closed", "This plugin's server is stopped."). */
  readonly unavailableReason: string | null;
  readonly asleep: boolean;
}

export function placeHasAgents(place: Pick<PlaceItem, "occupants">): boolean {
  return place.occupants.length > 0;
}
/**
 * What a tab is found by: its title most (part of a word will do), then its
 * site, its group, who it browses as and the computer it is on.
 */
export function placeSearchFields(place: PlaceItem, groupTitle: string | null): SearchField[] {
  return [
    { text: searchText(place.title), weight: 1, inside: true, name: "title" },
    { text: searchText(place.site ? displayAddress(place.site) : ""), weight: 0.8, name: "site" },
    { text: searchText(groupTitle ?? ""), weight: 0.6, name: "group" },
    {
      text: searchText(place.identity?.name ?? place.tab.appName ?? ""),
      weight: 0.5,
      name: "profile",
    },
    { text: searchText(place.device.name), weight: 0.5, name: "computer" },
  ];
}

export type PlaceListSource = Pick<HostSnapshot, "tabs" | "browserProfiles">;
export function samePlaceListSource(a: PlaceListSource, b: PlaceListSource): boolean {
  return a.tabs === b.tabs && a.browserProfiles === b.browserProfiles;
}

/**
 * An ordinary web address, whose host a parser would hand back as written. A list reads one for
 * every tab, and on a phone `URL` is a polyfill some 150 times slower than this. Whatever a parser
 * would rewrite or refuse (a port, credentials, capitals, an encoded name, an IP address) is
 * still its to read.
 */
const plainHost = /^https?:\/\/(?![^/?#]*xn--)((?:[a-z0-9-]+\.)+[a-z]+)(?:[/?#]|$)/u;

function siteOf(url: string | undefined): string | null {
  if (!url || url === "about:blank") return null;
  const plain = plainHost.exec(url)?.[1];
  if (plain !== undefined) return plain;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}
function fallbackTitle(tab: Tab): string {
  switch (tab.kind) {
    case "page":
      return siteOf(tab.url) ?? "New tab";
    case "window":
      return tab.appName ?? "Window";
    case "phone":
      return tab.computer.name || "Phone";
    case "plugin":
    default:
      return "Plugin";
  }
}
function iconOf(tab: Tab): PlaceIcon {
  switch (tab.kind) {
    case "page":
      return { kind: "site", ref: tab.iconRef ?? null, url: tab.url ?? null, tabId: tab.tabId };
    case "window":
      return {
        kind: "app",
        bundleId: tab.bundleId ?? "",
        name: tab.appName ?? "",
        machineId: tab.computer.computerId,
      };
    case "phone":
      return { kind: "phone" };
    case "plugin":
    default:
      return { kind: "opensteer-app" };
  }
}

const places = new WeakMap<Tab, { profiles: unknown; place: PlaceItem }>();
// Navigation details belong to the address bar, which reads the live tab directly.
function samePlaceTab(a: Tab, b: Tab): boolean {
  const transient = (key: keyof Tab) =>
    key === "progress" ||
    key === "pendingUrl" ||
    key === "history" ||
    key === "navigationError" ||
    key === "security";
  for (const key of Object.keys(a) as (keyof Tab)[])
    if (!transient(key) && !sameValue(a[key], b[key])) return false;
  for (const key of Object.keys(b) as (keyof Tab)[])
    if (!(key in a) && !transient(key) && b[key] !== undefined) return false;
  return true;
}

// Local patches preserve the computer object. The strip cache also covers replacement
// rows from a stream, which may have no shared references with the last snapshot.
const lastByComputer = new WeakMap<Tab["computer"], PlaceItem>();
const stripPlaces = new WeakMap<TabStrip, Map<TabId, PlaceItem>>();
export function placeOf(
  tab: Tab,
  profiles: HostSnapshot["browserProfiles"],
  previous = lastByComputer.get(tab.computer),
): PlaceItem {
  const held = places.get(tab);
  const profile =
    tab.kind === "page" && tab.profile
      ? profiles.find((item) => item.id === tab.profile!.profileId)
      : undefined;
  if (held && held.profiles === profile) return held.place;
  let identity: PlaceBrowserIdentity | null = null;
  if (tab.kind === "page") {
    identity = browserIdentity(tab.profile?.profileId ?? null, profiles);
    // A deleted, unread, or private engine sign-in profile keeps the name and initial
    // the tab recorded, and stays available while the tab itself is open.
    if (identity.kind === "profile" && !profile && tab.profile) {
      const name = tab.profile.name;
      identity = {
        ...identity,
        name,
        ...browserProfileMark(tab.profile.profileId, name),
        available: tab.state !== "unavailable",
      };
    }
  }
  const prior = previous ?? held?.place;
  if (
    prior &&
    prior.key === tab.tabId &&
    sameValue(prior.identity, identity) &&
    samePlaceTab(prior.tab, tab)
  ) {
    places.set(tab, { profiles: profile, place: prior });
    return prior;
  }
  const unavailable = tab.state === "unavailable";
  const title = tab.title.trim() || fallbackTitle(tab);
  const place: PlaceItem = {
    key: tab.tabId,
    tab,
    kind: tab.kind,
    destination: { kind: "tab", tabId: tab.tabId },
    identity,
    title,
    site: tab.kind === "page" ? siteOf(tab.url) : null,
    icon: iconOf(tab),
    device: { machineId: tab.computer.computerId, name: tab.computer.name },
    occupants: tab.usedBy.map((holder) => ({
      owner: tabWorkOwner(holder),
      holding: true,
      acting: false,
      lastActiveAt: tab.updatedAt,
    })),
    availability: unavailable ? "unavailable" : "ready",
    unavailableReason: unavailable ? (tab.unavailableReason ?? "Unavailable") : null,
    asleep: tab.state === "asleep",
  };
  places.set(tab, { profiles: profile, place });
  lastByComputer.set(tab.computer, place);
  return place;
}

const lists = new WeakMap<TabStrip, { rows: unknown; profiles: unknown; list: PlaceItem[] }>();
/** Every known tab in the one layout order. */
export function placeList(source: PlaceListSource): readonly PlaceItem[] {
  const strip = source.tabs.strip;
  const held = lists.get(strip);
  if (held && held.rows === source.tabs.rows && held.profiles === source.browserProfiles)
    return held.list;
  const next = strip.ordered.flatMap((id) => placeByKey(source, id) ?? []);
  const list =
    held && held.list.length === next.length && next.every((place, i) => place === held.list[i])
      ? held.list
      : next;
  lists.set(strip, { rows: source.tabs.rows, profiles: source.browserProfiles, list });
  return list;
}
/** What the tab filter reads of one tab: only who it browses as, where, and whether agents use it. */
export type PlaceFilterItem = Pick<PlaceItem, "key" | "identity" | "device" | "occupants">;
const filterLists = new WeakMap<
  object,
  { readonly places: readonly PlaceItem[]; readonly list: readonly PlaceFilterItem[] }
>();
/**
 * Every known tab as the filter reads it, in layout order. A row keeps its
 * item, and the list its identity, until something the filter reads changes,
 * so a title or a page loading costs one pass and recomputes no match.
 */
export function placeFilterList(source: PlaceListSource): readonly PlaceFilterItem[] {
  const places = placeList(source);
  const held = filterLists.get(source.tabs);
  if (held?.places === places) return held.list;
  const before = new Map(held?.list.map((item) => [item.key, item]));
  let same = held !== undefined && held.list.length === places.length;
  const list = places.map((place, index): PlaceFilterItem => {
    const old = before.get(place.key);
    const kept =
      old !== undefined &&
      old.device.machineId === place.device.machineId &&
      old.occupants.length > 0 === place.occupants.length > 0 &&
      (old.identity === place.identity ||
        (old.identity !== null &&
          place.identity !== null &&
          sameIdentity(old.identity, place.identity)));
    const item = kept
      ? old
      : {
          key: place.key,
          identity: place.identity,
          device: place.device,
          occupants: place.occupants,
        };
    if (item !== held?.list[index]) same = false;
    return item;
  });
  const result = same ? held!.list : list;
  filterLists.set(source.tabs, { places, list: result });
  return result;
}
export function placeByKey(source: PlaceListSource, key: string): PlaceItem | undefined {
  const tab = source.tabs.get(key as TabId);
  if (!tab) return undefined;
  const strip = source.tabs.strip;
  let cache = stripPlaces.get(strip);
  if (!cache) stripPlaces.set(strip, (cache = new Map()));
  const place = placeOf(tab, source.browserProfiles, cache.get(tab.tabId));
  cache.set(tab.tabId, place);
  return place;
}

/**
 * Whether a destination is gone from this device's list. A tab still listed
 * is not ended, whatever its state: an unavailable tab says why instead.
 */
export function placeDestinationEnded(
  source: Pick<HostSnapshot, "tabs">,
  destination: TabDestination,
): boolean {
  return source.tabs.complete && !source.tabs.get(destination.tabId as TabId);
}
