import { cleanPageTitle, pickablePlaces, recentPlaces } from "@opensteer/client/composer-shelf";
import {
  placeList,
  sameItems,
  type HostClient,
  type HostSnapshot,
  type PlaceItem,
} from "@opensteer/client/host";
import { useHostSelectorWhen } from "@opensteer/client/react";
import type { ComponentProps, ReactNode } from "react";
import {
  NativeMenu,
  type NativeMenuIcon,
  type NativeMenuOption,
  type NativeMenuSection,
} from "../composer-menu.js";
import type { ReferenceRow, ReferenceSection } from "../../ui/composer-reference-picker.js";
import type { DraftPlaces } from "./use-composer-shelf.js";

const noPlaces: readonly PlaceItem[] = [];
const selectRecent = (snapshot: HostSnapshot) => recentPlaces(placeList(snapshot));

/**
 * The bar's `+` menu. The system draws a menu from choices it already has, so this one follows the
 * places that changed last, and follows them alone: the bar around it is not drawn again.
 */
export function RecentPlacesMenu({
  hostClient,
  options,
  ...menu
}: Omit<ComponentProps<typeof NativeMenu>, "options"> & {
  readonly hostClient: HostClient | null;
  readonly options: (recent: readonly PlaceItem[]) => readonly NativeMenuSection[];
}): ReactNode {
  const recent = useHostSelectorWhen(hostClient, true, selectRecent, noPlaces, sameItems);
  return <NativeMenu {...menu} options={options(recent)} />;
}

/**
 * `+`'s places: the few most recently used, each checked while the message
 * includes it and a tap away from going on or off, then "Tabs & Apps…" for
 * every other. The system's menu draws only its own symbols, so each is marked
 * by its kind; the sheet shows their own icons.
 */
export function placeMenuOptions(
  places: DraftPlaces | null,
  recent: readonly PlaceItem[],
  openSheet: () => void,
  disabled: boolean,
): readonly NativeMenuOption[] {
  if (places === null || recent.length === 0) return [];
  return [
    ...recent.map((place): NativeMenuOption => ({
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
 * writing its name into the words. Read as the person types, like the rest of
 * what `@` offers.
 */
export function placeReferenceSection(places: DraftPlaces | null, query: string): ReferenceSection {
  const rows: ReferenceRow[] =
    places === null || places.hostClient === null
      ? []
      : pickablePlaces(placeList(places.hostClient.getSnapshot()), query)
          .filter((place) => !places.includes(place))
          .map((place) => ({
            key: `place:${place.key}`,
            kind: "place",
            label: placeLabel(place),
            place,
          }));
  return { rows, title: "Places" };
}
