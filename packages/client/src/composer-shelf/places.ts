import { DeviceIdSchema, PlaceContentPartSchema, type PlaceContentPart } from "@opensteer/core";
import { browserPagePart } from "../host/pending-send.js";
import type { HostSnapshot } from "../host/client.js";
import type { PlaceItem } from "../host/places.js";

/**
 * The one identity a place has on a draft, whatever was read of it: a page by
 * its tab (a newer document of the same tab replaces the older one), an app by
 * its bundle on its computer, a phone by its display.
 */
export function placePartKey(part: PlaceContentPart): string {
  switch (part.type) {
    case "browser-page":
      return part.tabId;
    case "phone":
      return `phone:${part.machineId}:${part.display}`;
    case "computer-app":
      return `app:${part.machineId}:${part.app.bundleId.toLowerCase()}`;
  }
}

/** The key a listed place's part would carry on a draft; null for one no message can carry. */
export function placeItemKey(place: PlaceItem): string | null {
  switch (place.kind) {
    case "page":
      return place.key;
    case "phone":
      return `phone:${place.device.machineId}:main`;
    case "window":
      return place.tab.bundleId
        ? `app:${place.device.machineId}:${place.tab.bundleId.toLowerCase()}`
        : null;
    case "plugin":
    default:
      return null;
  }
}

/** A place updated where it already stands, or added at the end. */
export function withPlace(
  places: readonly PlaceContentPart[],
  part: PlaceContentPart,
): readonly PlaceContentPart[] {
  const key = placePartKey(part);
  return places.some((item) => placePartKey(item) === key)
    ? places.map((item) => (placePartKey(item) === key ? part : item))
    : [...places, part];
}

/** The places without the one under `key`. */
export function withoutPlace(
  places: readonly PlaceContentPart[],
  key: string,
): readonly PlaceContentPart[] {
  return places.filter((item) => placePartKey(item) !== key);
}

/** What a draft can name: a plugin page has no place reference an agent could read. */
export function attachablePlaces(places: readonly PlaceItem[]): readonly PlaceItem[] {
  return places.filter(
    (place) => place.kind === "page" || place.kind === "window" || place.kind === "phone",
  );
}

/**
 * Each thing a message can name, once. A message names a Mac app and not one of its windows, so an
 * app stands where its first window is listed and shows the window used last.
 */
export function namedOnce(places: readonly PlaceItem[]): readonly PlaceItem[] {
  const usedAt = (place: PlaceItem) => Date.parse(place.tab.updatedAt) || 0;
  const named = new Map<string, PlaceItem>();
  for (const place of places) {
    const key = placeItemKey(place) ?? place.key;
    const held = named.get(key);
    if (held === undefined || usedAt(place) > usedAt(held)) named.set(key, place);
  }
  return [...named.values()];
}

/**
 * The places a message can carry, in the sidebar's order, narrowed by what was
 * typed: a title, a site or the computer it is on.
 */
export function pickablePlaces(places: readonly PlaceItem[], query: string): readonly PlaceItem[] {
  const needle = query.trim().toLocaleLowerCase();
  return places.filter(
    (place) =>
      (place.kind === "page" || place.kind === "window" || place.kind === "phone") &&
      place.availability !== "unavailable" &&
      (!needle ||
        place.title.toLocaleLowerCase().includes(needle) ||
        (place.site ?? "").toLocaleLowerCase().includes(needle) ||
        (place.device?.name ?? "").toLocaleLowerCase().includes(needle)),
  );
}

/**
 * A Mac app's or phone's exact reference: the place names it, with its
 * computer, so nothing has to be read. Null for a page, which is read
 * (`readPlacePart`), and for anything a message cannot carry.
 */
export function namedPlacePart(place: PlaceItem): PlaceContentPart | null {
  if (place.kind !== "window" && place.kind !== "phone") return null;
  const machineId = DeviceIdSchema.safeParse(place.device.machineId);
  if (!machineId.success) return null;
  if (place.kind === "window") {
    return place.tab.bundleId
      ? namedAppPart(
          machineId.data,
          place.tab.bundleId,
          place.tab.appName ?? place.title,
          place.title,
        )
      : null;
  }
  const part = PlaceContentPartSchema.safeParse({
    display: "main",
    machineId: machineId.data,
    name: place.title,
    type: "phone",
  });
  return part.success ? part.data : null;
}

/**
 * Any listed place as a message carries it, named from the list alone: a page by its tab, with the
 * title and address listed for it. Null for one there is nothing to say about, such as a blank page.
 * Needs a Home that serves `page-by-tab-v1` for a page.
 */
export function listedPlacePart(place: PlaceItem): PlaceContentPart | null {
  if (place.kind !== "page") return namedPlacePart(place);
  if (place.site === null || !place.tab.url) return null;
  return browserPagePart({
    auto: false,
    tabId: place.key,
    title: place.title,
    url: place.tab.url,
  });
}

/**
 * Whether a message can take this place from a list now. An older Home knows a page only by its
 * session, which a list does not tell.
 */
export function isListable(
  place: PlaceItem,
  home: Pick<HostSnapshot, "pageByTabAvailable">,
): boolean {
  return (
    place.availability !== "unavailable" &&
    (place.kind !== "page" || home.pageByTabAvailable !== false) &&
    listedPlacePart(place) !== null
  );
}

/** An app reference names the enrolled source computer, independently of where the task runs. */
export function namedAppPart(
  machineId: string,
  bundleId: string,
  displayName: string,
  name = displayName,
): PlaceContentPart | null {
  const part = PlaceContentPartSchema.safeParse({
    app: { bundleId, displayName, teamId: null },
    machineId,
    name,
    type: "computer-app",
  });
  return part.success ? part.data : null;
}
