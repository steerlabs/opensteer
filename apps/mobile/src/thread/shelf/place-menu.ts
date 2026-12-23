import {
  cleanPageTitle,
  pickablePlaces,
  type ShelfPlaceKind,
} from "@opensteer/client/composer-shelf";
import type { PlaceItem } from "@opensteer/client/host";
import type { ReferenceRow, ReferenceSection } from "../../ui/composer-reference-picker.js";
import type { DraftPlaces } from "./use-composer-shelf.js";

/** What the field asks once the message carries a place: about the first one. */
export function askAbout(kind: ShelfPlaceKind): string {
  return `Ask about this ${kind}…`;
}

/** A place as a short list names it: a page by its title as a person reads it. */
export function placeLabel(place: PlaceItem): string {
  return place.kind === "page" ? cleanPageTitle(place.title, place.tab.url) : place.title;
}

/**
 * `@`'s places: those the message does not include yet, narrowed by what was
 * typed after the `@`. Picking one includes it, as Tabs on `+` does, rather than
 * writing its name into the words.
 */
export function placeReferenceSection(
  places: DraftPlaces | null,
  open: readonly PlaceItem[],
  query: string,
): ReferenceSection {
  const rows: ReferenceRow[] =
    places === null
      ? []
      : pickablePlaces(open, query)
          .filter((place) => !places.includes(place))
          .map((place) => ({
            key: `place:${place.key}`,
            kind: "place",
            label: placeLabel(place),
            place,
          }));
  return { rows, title: "Places" };
}
