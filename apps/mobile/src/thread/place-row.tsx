import {
  placeDetail,
  placeEnding,
  type HostClient,
  type NamedPlace,
  type TabDestination,
} from "@opensteer/client/host";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { color, radius, space, touchTarget } from "../theme.js";
import { AddressText, HostLine } from "../ui/address-text.js";
import { AppText } from "../ui/primitives.js";
import { useStackedLayout } from "../ui/stacked-layout.js";
import { PlaceTile } from "./place-tile.js";

/** What pressing a place opens, as a screen reader is told before it does. */
export function placeHint(place: NamedPlace): string {
  return place.icon.kind === "site"
    ? "Opens this page"
    : place.icon.kind === "phone"
      ? "Opens this phone"
      : "Opens this app";
}

/** A place in words: its title, its site, and that it can no longer be opened. */
export function placeWords(place: NamedPlace): string {
  return [
    place.title,
    place.site === place.title ? null : place.site,
    placeEnding(place)?.toLowerCase() ?? null,
  ]
    .filter((part) => part !== null)
    .join(", ");
}

/**
 * One place in a list of them: its icon, its title and where it is, each on a line of its own. The
 * whole row opens it; one that has closed stays, dimmed, and says so. At a text size where a line
 * holds a word or two its words wrap instead, so two sites of one company still read apart.
 */
export function PlaceRow(props: {
  readonly hostClient: HostClient;
  readonly onOpen: (destination: TabDestination) => void;
  readonly place: NamedPlace;
}): ReactNode {
  const { onOpen, place } = props;
  const { destination } = place;
  const detail = placeDetail(place);
  const stacked = useStackedLayout();
  const ending = placeEnding(place);
  const state =
    ending === null ? null : (
      <AppText numberOfLines={1} role="secondary" tone="muted">
        {ending}
      </AppText>
    );
  return (
    <Pressable
      accessibilityHint={destination === null ? undefined : placeHint(place)}
      accessibilityLabel={placeWords(place)}
      accessibilityRole="button"
      accessibilityState={{ disabled: destination === null }}
      disabled={destination === null}
      onPress={destination === null ? undefined : () => onOpen(destination)}
      style={({ pressed }) => [
        styles.row,
        pressed && styles.pressed,
        destination === null && styles.closed,
      ]}
    >
      <PlaceTile hostClient={props.hostClient} place={place} size={tileSide} />
      <View style={styles.words}>
        <AppText numberOfLines={stacked ? 2 : 1} role="bodyMedium">
          {place.title}
        </AppText>
        {detail === null ? null : place.icon.kind === "site" ? (
          stacked ? (
            <AddressText role="secondary" tone="muted" value={detail} />
          ) : (
            <HostLine host={detail} oneLine role="secondary" tone="muted" />
          )
        ) : (
          <AppText numberOfLines={1} role="secondary" tone="muted">
            {detail}
          </AppText>
        )}
        {stacked ? state : null}
      </View>
      {stacked ? null : state}
    </Pressable>
  );
}

const tileSide = 40;

/** A row's own inset, which a list takes back from its gutter so the tiles stand on it. */
export const placeRowInset = space[8];

const styles = StyleSheet.create({
  closed: { opacity: 0.55 },
  pressed: { backgroundColor: color.surfacePressed },
  row: {
    alignItems: "center",
    borderCurve: "continuous",
    borderRadius: radius.lg,
    flexDirection: "row",
    gap: space[14],
    minHeight: touchTarget + space[18],
    paddingHorizontal: placeRowInset,
    paddingVertical: space[8],
  },
  words: { flex: 1, minWidth: 0 },
});
