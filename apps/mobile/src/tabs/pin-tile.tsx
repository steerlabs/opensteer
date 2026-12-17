import type { HostClient, PlaceItem } from "@opensteer/client/host";
import { usePlace } from "@opensteer/client/react";
import type { TabId } from "@opensteer/core";
import { memo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { agentWorkingLabel } from "../browser/acting-dot.js";
import { usePlaceStanding } from "../browser/place-agents.js";
import { color, material } from "../theme.js";
import { PlaceMark } from "../thread/shelf/place-mark.js";
import { AppText } from "../ui/primitives.js";
import { tabTitle } from "./tab-entries.js";

type Standing = ReturnType<typeof usePlaceStanding>;

/**
 * A pinned tab: its site's or app's icon alone, always in the same place. One mark on its corner
 * says an agent in it waits on the person (amber) or works there (green), as on the Tabs button;
 * a letter says which profile it browses as, where tabs use more than one.
 */
export const PinTile = memo(function PinTile(props: {
  /** A filter leaves it out, or a move cannot land on it. */
  readonly dimmed?: boolean;
  readonly hostClient: HostClient;
  /** The tab this phone showed last, or the one in front. */
  readonly selected?: boolean;
  readonly showProfile: boolean;
  readonly size: number;
  readonly tabId: TabId;
}): ReactNode {
  const { hostClient, size } = props;
  const place = usePlace(hostClient, props.tabId);
  const standing = usePlaceStanding(hostClient, props.tabId);
  const unavailable = place?.availability === "unavailable";
  const identity = props.showProfile ? place?.identity : null;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[styles.tile, { height: size, width: size }]}
    >
      <View style={[styles.face, (props.dimmed === true || unavailable) && styles.dimmed]}>
        {place === undefined ? null : (
          <PlaceMark hostClient={hostClient} icon={place.icon} size={Math.round(size / 2)} />
        )}
        {identity?.kind === "profile" ? (
          <View style={[styles.profile, material.mark, { backgroundColor: identity.tint }]}>
            <AppText maxFontSizeMultiplier={1} role="caption" style={styles.initial}>
              {identity.initial}
            </AppText>
          </View>
        ) : null}
      </View>
      {props.selected === true ? <View style={styles.ring} /> : null}
      {standing === null ? null : (
        <View
          style={[
            styles.mark,
            { backgroundColor: standing === "needs-you" ? color.amber : color.green },
          ]}
          testID={`pin-mark-${standing}`}
        />
      )}
    </View>
  );
});

/** The same in words: its title, the profile where tabs use more than one, and who is in it. */
export function pinWords(
  place: Pick<PlaceItem, "identity" | "tab">,
  showProfile: boolean,
  standing: Standing,
): string {
  return [
    tabTitle(place.tab),
    showProfile ? place.identity?.name : null,
    place.tab.state === "unavailable" ? (place.tab.unavailableReason ?? "Unavailable") : null,
    standing === "needs-you" ? "Waiting for you" : standing === "acting" ? agentWorkingLabel : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** Concentric with the glass around it: `pinPlateRadius` less its padding. */
export const pinTileRadius = 18;
export const pinPlateRadius = 24;

const styles = StyleSheet.create({
  dimmed: { opacity: 0.35 },
  face: {
    alignItems: "center",
    backgroundColor: "rgba(255, 255, 255, 0.08)",
    borderRadius: pinTileRadius,
    flex: 1,
    justifyContent: "center",
  },
  initial: { color: color.inkOnEmber, fontSize: 9, fontWeight: "700", lineHeight: 12 },
  // As the dock draws it on Tabs: clear of the icon's strokes, cut out of what is under it.
  mark: {
    borderColor: color.surfaceElevated,
    borderRadius: 6,
    borderWidth: 2,
    end: 1,
    height: 12,
    position: "absolute",
    top: 1,
    width: 12,
  },
  profile: {
    alignItems: "center",
    borderRadius: 7,
    bottom: 6,
    end: 6,
    height: 14,
    justifyContent: "center",
    position: "absolute",
    width: 14,
  },
  ring: {
    ...StyleSheet.absoluteFill,
    borderColor: color.ember,
    borderRadius: pinTileRadius,
    borderWidth: 2,
  },
  tile: { borderRadius: pinTileRadius },
});
