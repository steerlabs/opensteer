import type {
  ApprovedComputerApp,
  MachineSummary,
  PlaceOccupant,
  PluginSummaryView,
} from "@opensteer/protocol";
import { computerGlyph, deviceLendsApps, type ComputerGlyph } from "../computers/computers.js";
import { workOwnerKey } from "@opensteer/core";
import {
  computerNotReadyStatus,
  computerReasonWords,
  newOwnerViewReadiness,
  type ComputerNotReady,
} from "../integrations/computer-reasons.js";
import { BrowserProfileIdSchema } from "@opensteer/core";
import type { BrowserHistoryPage } from "./browser-history.js";
import type { PlaceItem } from "./places.js";
import {
  approvedAppItemKey,
  approvedAppTarget,
  opensteerAppProvenance,
  pluginItemKey,
  sameIdentity,
  startPageProfile,
  type BrowserIdentityChoice,
  type StartPageIndex,
  type StartPageResult,
} from "./start-page-model.js";

/**
 * New tab's library: websites, the person's own Opensteer apps, each
 * computer's Mac apps and Agent Phones as one kind of thing to open, so every
 * client draws the same Recent and the same places from the same lists.
 */
export type StartPageItemKind = "site" | "opensteer-app" | "app" | "phone";

/** What a tile draws as its icon, from the source each kind already has. */
export type StartPageItemArt =
  /**
   * The site's favicon, as the profile it opens in keeps it; a pin from before sites named their
   * profile (`profileId` null) has none to show.
   */
  | { readonly kind: "site"; readonly origin: string; readonly profileId: string | null }
  /** The app's cover: its glyph and the colour of the task that made it. */
  | { readonly kind: "opensteer-app"; readonly plugin: PluginSummaryView }
  /** The Mac app's own icon, or the phone's picture. */
  | { readonly kind: "app" | "phone"; readonly app: ApprovedComputerApp };

export interface StartPageItem {
  /** Stable across sessions and devices: what a pin keeps. */
  readonly key: string;
  readonly kind: StartPageItemKind;
  /** Its whole name; never shortened here. */
  readonly name: string;
  /**
   * Where it lives, said under its name wherever kinds mix: the computer's name, "Phone", or the
   * profile a site opens in once the person has more than one. Null for the person's own Opensteer
   * app, which lives here and wears its own cover, and for a site while there is one profile.
   */
  readonly provenance: string | null;
  readonly art: StartPageItemArt;
  /** How many tabs it is open in now. */
  readonly tabs: number;
  /** The tasks in those tabs, the one acting first. */
  readonly occupants: readonly PlaceOccupant[];
  /**
   * When the person last used it themselves, as far as the client knows (`personUse`); null
   * when nothing says they did. What Recent is ordered by.
   */
  readonly usedAt: string | null;
  /** What opening it does, through the same paths typing uses. */
  readonly result: StartPageResult;
}

/** What kind of place holds a set of New tab's apps. */
export type StartPagePlaceKind = "own-apps" | "computer" | "phones";

/**
 * Where the things New tab opens live, apart from the web: the person's own Opensteer apps, each
 * computer that lends its Mac apps, and their phones together. New tab lists the places, each
 * with how many it holds or why it can't show them now, and draws the chosen one's beside them.
 */
export interface StartPagePlace {
  /** Stable across openings and devices: what New tab remembers as the place last chosen. */
  readonly key: string;
  readonly kind: StartPagePlaceKind;
  readonly name: string;
  /** What it is drawn as: a computer's own shape, a phone, or the person's own apps. */
  readonly glyph: ComputerGlyph | "own-apps";
  /** The computer it is, for a computer. */
  readonly machineId: string | null;
  /** Whether it is the computer the reader is at. */
  readonly local: boolean;
  /**
   * Why the computer can't show its apps now, or null when it can. Only a computer has one: a
   * phone that can't be shown says so on its own tile.
   */
  readonly readiness: ComputerNotReady | null;
  /** What it holds, in the order drawn. A computer's may be none yet: it is where the first is added. */
  readonly items: readonly StartPageItem[];
}

export interface StartPageLibrary {
  /** What the person pinned that is known now, in their order. */
  readonly pinned: readonly StartPageItem[];
  /**
   * Pinned keys that are certainly gone: an Opensteer app no longer installed, an app no longer
   * lent by a computer that is here and showing its apps, a removed device. Each would hold a
   * place among the pins without ever being drawn, so the person could not unpin it. A key this
   * client cannot judge from a fresh read during this opening (a cached list, an in-flight or
   * failed read, a computer offline or unknown) is never among them.
   */
  readonly gone: readonly string[];
  /**
   * The last things the person used across every kind, newest first, leaving out what is
   * pinned. Only the person's own use counts: never a task's work, never a tab's own updates.
   * A site is here once for each profile they visited it in, and opens in that profile.
   */
  readonly recent: readonly StartPageItem[];
  /**
   * Every place, in the order listed: the person's own apps when they have any, each computer
   * that can show its apps (the one at hand first, then by name), the phones when there are any,
   * then each computer that can't show its apps now.
   */
  readonly places: readonly StartPagePlace[];
}

/** The person's own Opensteer apps, as a place. */
export const ownAppsPlaceKey = "own-apps";

/** Every Agent Phone, as one place. */
export const phonesPlaceKey = "phones";

/** A computer, as a place: keyed by the device, so a rename keeps it chosen. */
export function computerPlaceKey(machineId: string): string {
  return `computer:${machineId}`;
}

/**
 * The place New tab shows: the one the person last chose while it is still listed, else the
 * first that has something to open, else the first. Null only when there are no places at all.
 */
export function chosenStartPagePlace(
  places: readonly StartPagePlace[],
  remembered: string | null,
): StartPagePlace | null {
  return (
    places.find((place) => place.key === remembered) ??
    places.find((place) => place.readiness === null && place.items.length > 0) ??
    places[0] ??
    null
  );
}

/** How a place's size reads: "14 apps", "1 phone", or "No apps yet" for a computer with none. */
export function startPagePlaceCount(place: StartPagePlace): string {
  const noun = place.kind === "phones" ? "phone" : "app";
  const count = place.items.length;
  return count === 0 ? `No ${noun}s yet` : `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * What kind of trouble keeps a place's apps from showing, for its notice's glyph: each client
 * draws it in its own hand. `waiting` is something already under way (connecting, updating), so
 * it is drawn as working rather than as a picture.
 */
export type StartPageNoticeSign =
  | "permission"
  | "update"
  | "offline"
  | "waiting"
  | "paused"
  | "asleep"
  | "locked"
  | "setup"
  | "problem";

/**
 * Why a computer can't show its apps now, as New tab says it over the apps it last lent: a word or
 * two that names its state (the same its place says in the list), and one sentence that says what
 * to do, or what it means for its apps, without saying the state again.
 */
export interface StartPagePlaceNotice {
  /** `attention` is its owner's to fix, on the computer's own page; `away` is only waited for. */
  readonly tone: "away" | "attention";
  readonly sign: StartPageNoticeSign;
  readonly title: string;
  readonly detail: string;
}

/** The notice a place shows over its apps, or null while it can show them. */
export function startPagePlaceNotice(place: StartPagePlace): StartPagePlaceNotice | null {
  const reason = place.readiness;
  if (reason === null) return null;
  const { label, tone } = computerNotReadyStatus(reason);
  const machine = place.name;
  // Only a computer is ever not ready: own apps and phones say so on each tile.
  const words = (said: string) =>
    computerReasonWords(said, { machine, phone: false, target: "its apps" });
  const notice = (sign: StartPageNoticeSign, detail: string): StartPagePlaceNotice => ({
    tone,
    sign,
    title: label,
    detail,
  });
  switch (reason) {
    case "permission-required":
      return notice("permission", `Allow what Opensteer asks for on ${machine} to see its apps.`);
    case "screen-recording-required":
    case "accessibility-required":
    case "access-off":
    case "approval-required":
      return notice("permission", words(reason));
    // Too old to connect, or to show its apps: the same step either way.
    case "needs-update":
    case "unsupported":
      return notice("update", words("computer-view-unsupported"));
    case "update-pending":
      return notice("update", words(reason));
    case "offline":
      return notice("offline", "You can open its apps once it’s back online.");
    case "connecting":
      return notice("waiting", "You can open its apps once it’s connected.");
    case "not-connected":
      return notice("offline", "You can open its apps once it’s connected.");
    case "updating":
      return notice("waiting", "You can open its apps once the update finishes.");
    case "driver-offline":
      return notice("offline", words(reason));
    case "paused":
      return notice("paused", "You can open its apps once it’s resumed.");
    case "driver-stopped":
      return notice("paused", words(reason));
    case "driver-asleep":
      return notice("asleep", "You can open its apps once its Mac wakes up.");
    case "locked":
      return notice("locked", `Unlock ${machine} to see its apps.`);
    case "protected":
      return notice("locked", words(reason));
    case "setup-required":
      return notice("setup", words(reason));
    case "runtime-failed":
    case "native-unavailable":
      return notice("problem", `Opensteer on ${machine} can’t open apps right now.`);
  }
}

/**
 * Recent's most rows, as many as fit across each, so the places stay in view under it: the rest
 * are a few letters away in the field.
 */
export const startPageRecentRows = 2;

/** Two rows of eight on a wide New tab. */
export const startPageRecentLimit = 16;

/** The word a phone wears under its name. */
export const phoneProvenance = "Phone";

/**
 * A site's key: the site in the profile it opens in. Without a profile it is a pin from before
 * sites named theirs, which opens with the profile chosen for typing.
 */
export function siteItemKey(origin: string, profileId: string | null = null): string {
  return profileId === null ? `site:${origin}` : `site:${profileId}:${origin}`;
}

/** A site item key's origin and profile, or null for every other kind and anything malformed. */
export function siteItemOf(
  key: string,
): { readonly origin: string; readonly profileId: string | null } | null {
  if (!key.startsWith("site:")) return null;
  const rest = key.slice("site:".length);
  const colon = rest.indexOf(":");
  const named = colon > 0 && BrowserProfileIdSchema.safeParse(rest.slice(0, colon)).success;
  const profileId = named ? rest.slice(0, colon) : null;
  try {
    const url = new URL(named ? rest.slice(colon + 1) : rest);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      siteItemKey(url.origin, profileId) === key
      ? { origin: url.origin, profileId }
      : null;
  } catch {
    return null;
  }
}

/** A site as a person names it: its host, without `www.`. */
export function siteItemName(origin: string): string {
  try {
    return new URL(origin).host.replace(/^www\./u, "");
  } catch {
    return origin;
  }
}

/** At most a row and a half on a wide New tab: favorites are a few, not a second Recent. */
export const startPagePinLimit = 12;

/** Why "Add to Favorites" is unavailable once Favorites is full, wherever it is offered. */
export const startPagePinLimitReason = `You can have up to ${startPagePinLimit} favorites`;

/** Whether `key` can be pinned now: there is room for it. Unpinning is always possible. */
export function canPin(pinned: readonly string[], key: string): boolean {
  return pinned.includes(key) || pinned.length < startPagePinLimit;
}

/** Pins `key` at the end, or unpins it where it was; full pins take no more. */
export function togglePinnedItem(pinned: readonly string[], key: string): readonly string[] {
  if (pinned.includes(key)) return pinned.filter((held) => held !== key);
  return canPin(pinned, key) ? [...pinned, key] : pinned;
}

/**
 * Which lists come from a read that completed during this opening of New tab for the current
 * person and Opensteer. Display uses whatever cached list the client already holds; pruning
 * (`gone`) trusts only a fresh read, never a cached list, an in-flight read or a failed one.
 */
export interface StartPageLibraryFresh {
  /** Every page of the person's own Opensteer apps was read during this opening. */
  readonly plugins: boolean;
  /** The Mac apps and phones lent to agents were read during this opening. */
  readonly approvedApps: boolean;
  /** The removed-devices list comes from a live read for the current person and Opensteer. */
  readonly removedDevices: boolean;
  /** The person's browser profiles come from a live read for them and this Opensteer. */
  readonly profiles?: boolean;
}

export interface StartPageLibraryInput {
  readonly index: StartPageIndex;
  readonly machines: readonly MachineSummary[];
  /** Every listed tab (`placeList`). */
  readonly places: readonly PlaceItem[];
  /** The person's own Opensteer apps: plugins with a page. */
  readonly plugins: readonly PluginSummaryView[];
  /** The person's history across every profile they own, newest first (`everyProfile`). */
  readonly history: readonly BrowserHistoryPage[];
  /** The profile what is typed opens with, and a pin from before sites named their profile. */
  readonly choice: BrowserIdentityChoice;
  readonly pinned?: readonly string[];
  readonly localMachineId?: string | null;
  /**
   * Which lists come from a fresh successful read for this opening, person and Opensteer; a pin
   * of any kind without one is never called gone.
   */
  readonly fresh?: StartPageLibraryFresh;
  /** Devices removed from this Opensteer: their apps and phones are gone with them. */
  readonly removedDevices?: readonly { readonly id: string }[];
}

/**
 * Every list New tab draws, from what the client already holds. Recent is the
 * person's own use, one measure for every kind (`personUse`): a site's last
 * visit in any of their profiles, anything else's newest tab the person opened.
 * An app that is not open, or that only tasks opened, has no known use by the
 * person, so it is found in its place, not in Recent.
 */
export function startPageLibrary(input: StartPageLibraryInput): StartPageLibrary {
  const { index, choice } = input;
  const selected =
    index.profiles.find((profile) => sameIdentity(profile.identity, choice)) ??
    index.profiles.at(-1);
  const pinnedKeys = input.pinned ?? [];
  const pinnedSet = new Set(pinnedKeys);
  const open = placesByItem(input.places);

  // The profiles the person has now. A chosen profile that has gone is in the index only so opening
  // it is refused; it is not one of theirs.
  const profiles = new Map(
    index.profiles.flatMap((profile) =>
      profile.presentation.kind === "profile" && profile.presentation.available
        ? [[profile.presentation.profileId, profile] as const]
        : [],
    ),
  );
  // A site says which profile it opens in once there is more than one it could be.
  const namesProfiles = profiles.size > 1;
  const site = (origin: string, profileId: string | null, usedAt: string | null): StartPageItem => {
    const name = siteItemName(origin);
    const key = siteItemKey(origin, profileId);
    const identity: BrowserIdentityChoice =
      profileId === null ? choice : { kind: "profile", profileId };
    const named = profileId === null ? null : startPageProfile(index, identity);
    const profile = named ?? selected;
    const held = open.sites.get(siteKey(identity, origin)) ?? none;
    return {
      key,
      kind: "site",
      name,
      provenance: namesProfiles && named ? named.presentation.name : null,
      art: { kind: "site", origin, profileId },
      ...live(held),
      usedAt,
      result: {
        key,
        kind: "recent",
        title: name,
        detail: null,
        label: `Go to site · ${profile?.presentation.name ?? "Guest"}`,
        available: profile?.available ?? false,
        action: { kind: "open-url", target: { identity }, url: `${origin}/` },
      },
    };
  };

  const own = new Map(
    input.plugins.map((plugin) => {
      const key = pluginItemKey(plugin.id);
      const held = open.plugins.get(plugin.id) ?? none;
      const item: StartPageItem = {
        key,
        kind: "opensteer-app",
        name: plugin.name,
        provenance: null,
        art: { kind: "opensteer-app", plugin },
        ...live(held),
        usedAt: personUse(held),
        result: {
          key,
          kind: "app",
          title: plugin.name,
          detail: opensteerAppProvenance,
          label: `Open ${plugin.name}`,
          available: index.connected,
          action: { kind: "open-tab", target: { kind: "plugin", pluginId: plugin.id } },
          plugin,
        },
      };
      return [key, item] as const;
    }),
  );

  const lent = new Map(
    index.apps.map(({ app, group, available }) => {
      const key = approvedAppItemKey(app);
      const phone = app.target.kind === "phone";
      const held =
        (app.target.kind === "app"
          ? open.windows.get(windowKey(app.machineId, app.target.app.bundleId))
          : open.phones.get(app.machineId)) ?? none;
      // A phone has one tab, which it switches to; an app opens another window tab.
      const tab = phone ? (held[0] ?? null) : null;
      const readiness = group.readiness;
      const result: StartPageResult = tab
        ? {
            key,
            kind: "tab",
            title: app.name,
            detail: null,
            label: "Switch to view",
            available: tab.availability !== "unavailable",
            action: { kind: "switch-to-place", destination: tab.destination, placeKey: tab.key },
            place: tab,
            ...(readiness ? { notReady: readiness } : {}),
          }
        : {
            key,
            kind: phone ? "phone" : "app",
            title: app.name,
            detail: phone ? null : group.label,
            label: phone ? `Open ${app.name}` : `Open ${app.name} · ${group.label}`,
            available,
            action: { kind: "open-tab", target: approvedAppTarget(app) },
            app,
            ...(readiness ? { notReady: readiness } : {}),
          };
      const item: StartPageItem = {
        key,
        kind: phone ? "phone" : "app",
        name: app.name,
        provenance: phone ? phoneProvenance : group.label,
        art: { kind: phone ? "phone" : "app", app },
        ...live(held),
        usedAt: personUse(held),
        result,
      };
      return [key, item] as const;
    }),
  );

  const pinned = pinnedKeys.flatMap((key) => {
    const pinnedSite = siteItemOf(key);
    const item = pinnedSite
      ? site(pinnedSite.origin, pinnedSite.profileId, null)
      : (own.get(key) ?? lent.get(key) ?? null);
    return item ? [item] : [];
  });

  const gone = pinnedKeys.filter((key) => {
    if (key.startsWith("site:")) {
      const pinnedSite = siteItemOf(key);
      // A site in a profile the person no longer has could never open again.
      return (
        pinnedSite === null ||
        (pinnedSite.profileId !== null &&
          input.fresh?.profiles === true &&
          !profiles.has(pinnedSite.profileId))
      );
    }
    if (key.startsWith("plugin:")) return input.fresh?.plugins === true && !own.has(key);
    const lentOn = /^(app|phone):([^:]+):/u.exec(key);
    if (!lentOn || lent.has(key)) return false;
    const machineId = lentOn[2]!;
    const machine = input.machines.find(({ id }) => id === machineId);
    if (!machine) {
      return (
        input.fresh?.removedDevices === true &&
        input.removedDevices?.some(({ id }) => id === machineId) === true
      );
    }
    // Only a computer that is here and showing its apps can say one is no longer lent.
    return (
      input.fresh?.approvedApps === true &&
      newOwnerViewReadiness(machine, lentOn[1] === "phone") === null
    );
  });

  // A pin from before sites named their profile opens with the chosen one: a site visited there is
  // that pin, not another to list.
  const chosen = choice.kind === "profile" ? choice.profileId : null;
  const legacySiteKey = (item: StartPageItem) =>
    item.art.kind === "site" && item.art.profileId === chosen ? siteItemKey(item.art.origin) : "";

  const recent = [
    // Only a profile listed now: one read before the list could only say it is unavailable.
    ...visitedSites(input.history)
      .filter(({ profileId }) => profiles.has(profileId))
      .map(({ origin, profileId, lastVisitAt }) => site(origin, profileId, lastVisitAt)),
    ...[...own.values(), ...lent.values()].filter((item) => item.usedAt !== null),
  ]
    .filter((item) => !pinnedSet.has(item.key) && !pinnedSet.has(legacySiteKey(item)))
    .map((item, order) => ({ item, order, at: Date.parse(item.usedAt ?? "") || 0 }))
    .sort((a, b) => b.at - a.at || a.order - b.order)
    .slice(0, startPageRecentLimit)
    .map(({ item }) => item);

  const items = (apps: readonly ApprovedComputerApp[]) =>
    apps.flatMap((app) => {
      const item = lent.get(approvedAppItemKey(app));
      return item ? [item] : [];
    });
  const computer = (
    machineId: string,
    name: string,
    readiness: ComputerNotReady | null,
    held: readonly StartPageItem[],
  ): StartPagePlace => {
    const machine = input.machines.find(({ id }) => id === machineId);
    return {
      key: computerPlaceKey(machineId),
      kind: "computer",
      name,
      glyph: machine ? computerGlyph(machine) : "computer",
      machineId,
      local: machineId === input.localMachineId,
      readiness,
      items: held,
    };
  };
  const computers = index.groups
    .filter((group) => group.kind === "apps")
    .map((group) => computer(group.machineId, group.label, group.readiness, items(group.items)));
  // A computer that lends apps and has none approved yet is still where the
  // person adds the first one.
  for (const machine of input.machines)
    if (
      deviceLendsApps(machine) &&
      computerGlyph(machine) !== "phone" &&
      !index.groups.some((group) => group.machineId === machine.id) &&
      !computers.some((each) => each.machineId === machine.id)
    )
      computers.push(computer(machine.id, machine.name, newOwnerViewReadiness(machine, false), []));
  computers.sort(
    (a, b) =>
      Number(b.local) - Number(a.local) ||
      a.name.localeCompare(b.name) ||
      a.key.localeCompare(b.key),
  );

  const phones = items(
    index.groups.filter((group) => group.kind === "phone").flatMap((group) => group.items),
  );
  const ownApps = [...own.values()];
  const places: StartPagePlace[] = [
    ...(ownApps.length === 0
      ? []
      : [
          {
            key: ownAppsPlaceKey,
            kind: "own-apps",
            name: "Your apps",
            glyph: "own-apps",
            machineId: null,
            local: false,
            readiness: null,
            items: ownApps,
          } satisfies StartPagePlace,
        ]),
    ...computers.filter((each) => each.readiness === null),
    ...(phones.length === 0
      ? []
      : [
          {
            key: phonesPlaceKey,
            kind: "phones",
            name: "Phones",
            glyph: "phone",
            machineId: null,
            local: false,
            readiness: null,
            items: phones,
          } satisfies StartPagePlace,
        ]),
    ...computers.filter((each) => each.readiness !== null),
  ];

  return { pinned, gone, recent, places };
}

const none: readonly PlaceItem[] = [];

/** Every listed tab under what it is open as, so finding an item's tabs is one lookup. */
interface PlacesByItem {
  /** Page tabs, by the profile they browse with and their site's origin (`siteKey`). */
  readonly sites: ReadonlyMap<string, readonly PlaceItem[]>;
  /** The tabs of the person's own apps, by plugin. */
  readonly plugins: ReadonlyMap<string, readonly PlaceItem[]>;
  /** Mac app window tabs, by computer and app (`windowKey`). */
  readonly windows: ReadonlyMap<string, readonly PlaceItem[]>;
  /** Phone tabs, by the computer the phone is. */
  readonly phones: ReadonlyMap<string, readonly PlaceItem[]>;
}

/**
 * Kept per list: `placeList` returns the same list until a tab changes, and New tab draws its
 * library again for other reasons (history read, a pin, an approval) without one.
 */
const placesByItemCache = new WeakMap<readonly PlaceItem[], PlacesByItem>();

/**
 * One pass over the tabs, in their order. Matching every item against every tab instead parsed
 * each page's address once per site in history: about 25 ms at a thousand tabs, run again on
 * every tab update while New tab is open.
 */
function placesByItem(places: readonly PlaceItem[]): PlacesByItem {
  const held = placesByItemCache.get(places);
  if (held) return held;
  const sites = new Map<string, PlaceItem[]>();
  const plugins = new Map<string, PlaceItem[]>();
  const windows = new Map<string, PlaceItem[]>();
  const phones = new Map<string, PlaceItem[]>();
  const add = (map: Map<string, PlaceItem[]>, key: string, place: PlaceItem) => {
    const list = map.get(key);
    if (list) list.push(place);
    else map.set(key, [place]);
  };
  for (const place of places) {
    const { tab } = place;
    if (tab.pluginId) add(plugins, tab.pluginId, place);
    if (place.kind === "page") {
      const origin = originOf(tab.url);
      if (origin)
        add(
          sites,
          siteKey(
            place.identity?.kind === "profile"
              ? { kind: "profile", profileId: place.identity.profileId }
              : { kind: "guest" },
            origin,
          ),
          place,
        );
    } else if (place.kind === "window" && tab.bundleId)
      add(windows, windowKey(place.device.machineId, tab.bundleId), place);
    else if (place.kind === "phone") add(phones, place.device.machineId, place);
  }
  const grouped = { sites, plugins, windows, phones };
  placesByItemCache.set(places, grouped);
  return grouped;
}

/** A site as browsed with one identity: its open tabs are counted apart from another profile's. */
function siteKey(identity: BrowserIdentityChoice, origin: string): string {
  return `${identity.kind === "profile" ? identity.profileId : "guest"}\0${origin}`;
}

/** A Mac app's windows on one computer; a bundle identifier is matched without case. */
function windowKey(machineId: string, bundleId: string): string {
  return `${machineId}\0${bundleId.toLowerCase()}`;
}

interface VisitedSite {
  readonly origin: string;
  readonly profileId: string;
  readonly lastVisitAt: string;
}

/** Kept per read: the history client returns the same entries until the history changes. */
const visitedSitesCache = new WeakMap<readonly BrowserHistoryPage[], readonly VisitedSite[]>();

/**
 * Each site once for each profile it was visited in, at its newest visit there, newest first (as
 * history is ordered).
 */
function visitedSites(history: readonly BrowserHistoryPage[]): readonly VisitedSite[] {
  const held = visitedSitesCache.get(history);
  if (held) return held;
  const seen = new Set<string>();
  const sites = history.flatMap((entry) => {
    const origin = originOf(entry.url);
    if (!origin) return [];
    const key = siteKey({ kind: "profile", profileId: entry.profileId }, origin);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ origin, profileId: entry.profileId, lastVisitAt: entry.lastVisitAt }];
  });
  visitedSitesCache.set(history, sites);
  return sites;
}

function live(held: readonly PlaceItem[]): Pick<StartPageItem, "tabs" | "occupants"> {
  const byOwner = new Map<string, PlaceOccupant>();
  for (const occupant of held.flatMap((place) => place.occupants)) {
    const key = workOwnerKey(occupant.owner);
    const known = byOwner.get(key);
    if (!known || (occupant.acting && !known.acting)) byOwner.set(key, occupant);
  }
  return {
    tabs: held.length,
    occupants: [...byOwner.values()].sort(
      (a, b) => Number(b.acting) - Number(a.acting) || b.lastActiveAt.localeCompare(a.lastActiveAt),
    ),
  };
}

/**
 * When the person last opened one of these tabs themselves: the newest `createdAt` of a tab
 * whose `openedBy` is the person. It is the one fact the Host keeps about a tab that is the
 * person's act and never moves afterwards, so it measures the same thing a site's history does
 * (the Host records only the person's own navigations there).
 *
 * Neither `updatedAt` nor a task's time in the tab is a use: the Host moves `updatedAt` for its
 * own reasons (a new title, a fresh picture, a page bound again after a restart), and a task's
 * work is the task's. Counting either let every tab an agent opened or touched read as just
 * used, which pushed the sites the person visited out of Recent.
 */
function personUse(held: readonly PlaceItem[]): string | null {
  let latest: string | null = null;
  for (const { tab } of held)
    if (
      tab.openedBy === "person" &&
      (Date.parse(tab.createdAt) || 0) > (Date.parse(latest ?? "") || 0)
    )
      latest = tab.createdAt;
  return latest;
}

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.origin : null;
  } catch {
    return null;
  }
}
