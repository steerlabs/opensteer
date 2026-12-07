import { cleanPageTitle, pickablePlaces } from "@opensteer/client/composer-shelf";
import type { PlaceItem } from "@opensteer/client/host";
import type { NativeMenuIcon, NativeMenuOption } from "../composer-menu.js";
import type { ReferenceRow, ReferenceSection } from "../../ui/composer-reference-picker.js";
import type { DraftPlaces } from "./use-composer-shelf.js";

/**
 * `+`'s places: the few most recently used, each checked while the message
 * includes it and a tap away from going on or off, then "Tabs & Apps…" for
 * every other. The system's menu draws only its own symbols, so each is marked
 * by its kind; the sheet shows their own icons.
 */
export function placeMenuOptions(
  places: DraftPlaces | null,
  openSheet: () => void,
  disabled: boolean,
): readonly NativeMenuOption[] {
  if (places === null || places.listed.length === 0) return [];
  return [
    ...places.recent.map((place): NativeMenuOption => ({
      disabled,
      icon: kindIcon[place.kind],
      id: `place:${place.key}`,
      label: placeLabel(place),
      onPress: () => places.toggle(place),
      selected: places.includes(place),
    })),
    {
      disabled,
      icon: "plus.square.on.square",
      id: "places",
      label: "Tabs & Apps…",
      onPress: openSheet,
    },
  ];
}

const kindIcon: Record<PlaceItem["kind"], NativeMenuIcon> = {
  app: "square.grid.2x2",
  plugin: "square.grid.2x2",
  page: "safari",
  phone: "smartphone",
  window: "laptopcomputer",
};

/** A place as a short list names it: a page by its title as a person reads it. */
export function placeLabel(place: PlaceItem): string {
  return place.kind === "page" ? cleanPageTitle(place.title, place.tab.url) : place.title;
}

/**
 * `@`'s places: those the message does not include yet, narrowed by what was
 * typed after the `@`. Picking one includes it, as `+` does, rather than
 * writing its name into the words.
 */
export function placeReferenceSection(places: DraftPlaces | null, query: string): ReferenceSection {
  const rows: ReferenceRow[] =
    places === null
      ? []
      : pickablePlaces(places.listed, query)
          .filter((place) => !places.includes(place))
          .map((place) => ({
            key: `place:${place.key}`,
            kind: "place",
            label: placeLabel(place),
            place,
          }));
  return { rows, title: "Places" };
}
