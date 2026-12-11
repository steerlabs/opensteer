import type {
  ApprovedComputerApp,
  BrowserHistoryEntry,
  MachineSummary,
  PlaceOccupant,
  PluginSummaryView,
} from "@opensteer/protocol";
import { computerGlyph, deviceLendsApps } from "../computers/computers.js";
import { workOwnerKey } from "@opensteer/core";
import { newOwnerViewReadiness, type ComputerNotReady } from "../integrations/computer-reasons.js";
import type { PlaceItem } from "./places.js";
import {
  approvedAppItemKey,
  approvedAppTarget,
  opensteerAppProvenance,
  pluginItemKey,
  sameIdentity,
  type BrowserIdentityChoice,
  type StartPageIndex,
  type StartPageResult,
} from "./start-page-model.js";

/**
 * New tab's library: websites, the person's own Opensteer apps, each
 * computer's Mac apps and Agent Phones as one kind of thing to open, so every
 * client draws the same shelves from the same lists.
 */
export type StartPageItemKind = "site" | "opensteer-app" | "app" | "phone";

/** What a tile draws as its icon, from the source each kind already has. */
export type StartPageItemArt =
  /** The site's favicon, read from the selected profile's history by origin. */
  | { readonly kind: "site"; readonly origin: string }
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
   * Where it lives, said under its name wherever kinds mix: the computer's
   * name, "Phone", "Opensteer app". Null for a site, which lives on the web.
   */
  readonly provenance: string | null;
  readonly art: StartPageItemArt;
  /** How many tabs it is open in now. */
  readonly tabs: number;
  /** The tasks in those tabs, the one acting first. */
  readonly occupants: readonly PlaceOccupant[];
  /** When it was last used, as far as the client knows; null when it isn't. */
  readonly usedAt: string | null;
  /** What opening it does, through the same paths typing uses. */
  readonly result: StartPageResult;
}

/** A computer that lends its Mac apps, with them, or why it can't show them now. */
export interface StartPageComputer {
  readonly machineId: string;
  readonly name: string;
  readonly local: boolean;
  /** Null when it is ready; its items are then what it lends. */
  readonly readiness: ComputerNotReady | null;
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
  /** The last things used across every kind, newest first, leaving out what is pinned. */
  readonly recent: readonly StartPageItem[];
  /** The person's own Opensteer apps. */
  readonly apps: readonly StartPageItem[];
  /** Each computer that lends apps: ready ones first, then the one at hand, then by name. */
  readonly computers: readonly StartPageComputer[];
  /** Each Agent Phone; one that can't be shown says why in place of "Phone". */
  readonly phones: readonly StartPageItem[];
}

/** The library's tabs, in the order they are drawn. */
export type StartPageShelf = "recent" | "apps" | "computers" | "phones";

export const startPageShelfNames: Readonly<Record<StartPageShelf, string>> = {
  recent: "Recent",
  apps: "Apps",
  computers: "Computers",
  phones: "Phones",
};

/** Two rows of six. */
export const startPageRecentLimit = 12;

/** The word a phone wears under its name. */
export const phoneProvenance = "Phone";

export function siteItemKey(origin: string): string {
  return `site:${origin}`;
}

/** An item key's site origin, or null for every other kind and anything malformed. */
export function siteItemOrigin(key: string): string | null {
  if (!key.startsWith("site:")) return null;
  try {
    const url = new URL(key.slice("site:".length));
    return (url.protocol === "https:" || url.protocol === "http:") &&
      siteItemKey(url.origin) === key
      ? url.origin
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

/** At most two rows of six on New tab. */
export const startPagePinLimit = 12;

/** Why Pin is unavailable once the pins are full, wherever Pin is offered. */
export const startPagePinLimitReason = `You can pin up to ${startPagePinLimit}`;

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
}

export interface StartPageLibraryInput {
  readonly index: StartPageIndex;
  readonly machines: readonly MachineSummary[];
  /** Every listed tab (`placeList`). */
  readonly places: readonly PlaceItem[];
  /** The person's own Opensteer apps: plugins with a page. */
  readonly plugins: readonly PluginSummaryView[];
  /** The selected profile's history, newest first. */
  readonly history: readonly BrowserHistoryEntry[];
  /** The profile sites open with. */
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
 * Every list New tab draws, from what the client already holds. Recency is
 * only what is known: a site's last visit in the selected profile's history,
 * and for anything else the tabs it is open in now — when one last changed or
 * a task last worked there. An app that is not open has no known last use, so
 * it is in its own shelf, not in Recent.
 */
export function startPageLibrary(input: StartPageLibraryInput): StartPageLibrary {
  const { index, places, choice } = input;
  const selected =
    index.profiles.find((profile) => sameIdentity(profile.identity, choice)) ??
    index.profiles.at(-1);
  const pinnedKeys = input.pinned ?? [];
  const pinnedSet = new Set(pinnedKeys);

  const site = (origin: string, usedAt: string | null): StartPageItem => {
    const name = siteItemName(origin);
    const held = places.filter(
      (place) => place.kind === "page" && originOf(place.tab.url) === origin,
    );
    return {
      key: siteItemKey(origin),
      kind: "site",
      name,
      provenance: null,
      art: { kind: "site", origin },
      ...live(held),
      usedAt,
      result: {
        key: siteItemKey(origin),
        kind: "recent",
        title: name,
        detail: null,
        label: `Go to site · ${selected?.presentation.name ?? "Guest"}`,
        available: selected?.available ?? false,
        action: { kind: "open-url", target: { identity: choice }, url: `${origin}/` },
      },
    };
  };

  const own = new Map(
    input.plugins.map((plugin) => {
      const key = pluginItemKey(plugin.id);
      const held = places.filter((place) => place.tab.pluginId === plugin.id);
      const item: StartPageItem = {
        key,
        kind: "opensteer-app",
        name: plugin.name,
        provenance: opensteerAppProvenance,
        art: { kind: "opensteer-app", plugin },
        ...live(held),
        usedAt: lastUse(held),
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
      const held = places.filter(
        (place) =>
          place.device.machineId === app.machineId &&
          (app.target.kind === "app"
            ? place.kind === "window" &&
              place.tab.bundleId?.toLowerCase() === app.target.app.bundleId.toLowerCase()
            : place.kind === "phone"),
      );
      // A phone has one tab, which it switches to; an app opens another window tab.
      const open = phone ? (held[0] ?? null) : null;
      const readiness = group.readiness;
      const result: StartPageResult = open
        ? {
            key,
            kind: "tab",
            title: app.name,
            detail: null,
            label: "Switch to view",
            available: open.availability !== "unavailable",
            action: { kind: "switch-to-place", destination: open.destination, placeKey: open.key },
            place: open,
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
        usedAt: lastUse(held),
        result,
      };
      return [key, item] as const;
    }),
  );

  const pinned = pinnedKeys.flatMap((key) => {
    const origin = siteItemOrigin(key);
    const item = origin ? site(origin, null) : (own.get(key) ?? lent.get(key) ?? null);
    return item ? [item] : [];
  });

  const gone = pinnedKeys.filter((key) => {
    if (key.startsWith("site:")) return siteItemOrigin(key) === null;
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

  const seen = new Set<string>();
  const sites = input.history.flatMap((entry) => {
    const origin = originOf(entry.url);
    if (!origin || seen.has(origin)) return [];
    seen.add(origin);
    return [site(origin, entry.lastVisitAt)];
  });
  const recent = [
    ...sites,
    ...[...own.values(), ...lent.values()].filter((item) => item.usedAt !== null),
  ]
    .filter((item) => !pinnedSet.has(item.key))
    .map((item, order) => ({ item, order, at: Date.parse(item.usedAt ?? "") || 0 }))
    .sort((a, b) => b.at - a.at || a.order - b.order)
    .slice(0, startPageRecentLimit)
    .map(({ item }) => item);

  const computers: StartPageComputer[] = index.groups
    .filter((group) => group.kind === "apps")
    .map((group) => ({
      machineId: group.machineId,
      name: group.label,
      local: group.local,
      readiness: group.readiness,
      items: group.items.flatMap((app) => {
        const item = lent.get(approvedAppItemKey(app));
        return item ? [item] : [];
      }),
    }));
  // A computer that lends apps and has none approved yet is still where the
  // person adds the first one.
  for (const machine of input.machines)
    if (
      deviceLendsApps(machine) &&
      computerGlyph(machine) !== "phone" &&
      !index.groups.some((group) => group.machineId === machine.id) &&
      !computers.some((computer) => computer.machineId === machine.id)
    )
      computers.push({
        machineId: machine.id,
        name: machine.name,
        local: machine.id === input.localMachineId,
        readiness: newOwnerViewReadiness(machine, false),
        items: [],
      });
  computers.sort(
    (a, b) =>
      Number(a.readiness !== null) - Number(b.readiness !== null) ||
      Number(b.local) - Number(a.local) ||
      a.name.localeCompare(b.name) ||
      a.machineId.localeCompare(b.machineId),
  );

  const phones = index.groups
    .filter((group) => group.kind === "phone")
    .flatMap((group) =>
      group.items.flatMap((app) => {
        const item = lent.get(approvedAppItemKey(app));
        return item ? [item] : [];
      }),
    );

  return { pinned, gone, recent, apps: [...own.values()], computers, phones };
}

/**
 * The shelves worth a tab, in order: one with nothing to show is left out.
 * A single shelf is drawn without a tab row at all.
 */
export function startPageShelves(library: StartPageLibrary): readonly StartPageShelf[] {
  return (
    [
      ["recent", library.recent.length > 0],
      ["apps", library.apps.length > 0],
      ["computers", library.computers.length > 0],
      ["phones", library.phones.length > 0],
    ] as const
  ).flatMap(([shelf, shown]) => (shown ? [shelf] : []));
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

function lastUse(held: readonly PlaceItem[]): string | null {
  let latest: string | null = null;
  for (const place of held)
    for (const at of [place.tab.updatedAt, ...place.occupants.map((held) => held.lastActiveAt)])
      if ((Date.parse(at) || 0) > (Date.parse(latest ?? "") || 0)) latest = at;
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
