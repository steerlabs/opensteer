import {
  placesCount,
  replyPlaces,
  type HostClient,
  type HostSnapshot,
  type NamedPlace,
  type Turn,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { useContext, useMemo, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import {
  color,
  controlFontScaleLimit,
  pillHeight,
  radius,
  space,
  touchTarget,
} from "../theme.js";
import { usePressScale } from "../ui/press-scale.js";
import { AppText } from "../ui/primitives.js";
import { placeHint, placeWords } from "./place-row.js";
import { PlaceTile } from "./place-tile.js";
import { TranscriptSurfacesContext, type TranscriptSurfaces } from "./surface-chips.js";
import { useTabSource } from "./tab-source.js";

export type ReplyTurn = Pick<Turn, "runId" | "work" | "responseRuns">;

/** The pages, apps and phones a reply used, as their tabs are now. */
export function useReplyPlaces(hostClient: HostClient, turn: ReplyTurn): readonly NamedPlace[] {
  const source = useTabSource(hostClient);
  const uses = useHostSelector(hostClient, selectBrowserUses);
  return useMemo(() => replyPlaces(turn, uses, source), [source, turn, uses]);
}
const selectBrowserUses = (snapshot: HostSnapshot) => snapshot.browserUses;

/**
 * What a finished reply used, as one pill whatever it used: a single place is named and opened by
 * it; several are counted beside their icons, and it lists them.
 */
export function ReplyPlaces(props: {
  readonly turn: ReplyTurn;
  readonly turnKey?: string | null;
}): ReactNode {
  const surfaces = useContext(TranscriptSurfacesContext);
  if (surfaces === null || props.turn.runId === null) return null;
  return (
    <UsedPlaces
      surfaces={surfaces}
      turn={surfaces.turns?.get(props.turnKey ?? "") ?? props.turn}
    />
  );
}

function UsedPlaces(props: {
  readonly surfaces: TranscriptSurfaces;
  readonly turn: ReplyTurn;
}): ReactNode {
  const { surfaces } = props;
  const press = usePressScale();
  const places = useReplyPlaces(surfaces.hostClient, props.turn);
  const [first] = places;
  if (first === undefined) return null;
  const only = places.length === 1 ? first : null;
  const closed = only !== null && only.destination === null;
  const count = placesCount(places);
  return (
    <Animated.View style={[styles.frame, press.style]}>
      <Pressable
        accessibilityHint={
          only === null ? "Lists what this reply used" : closed ? undefined : placeHint(only)
        }
        accessibilityLabel={only === null ? `${count} used` : placeWords(only)}
        accessibilityRole="button"
        accessibilityState={{ disabled: closed }}
        disabled={closed}
        hitSlop={reach}
        onPress={() => {
          if (only === null) surfaces.list(places);
          else if (only.destination !== null) surfaces.open(only.destination);
        }}
        onPressIn={press.onPressIn}
        onPressOut={press.onPressOut}
        style={({ pressed }) => [
          styles.pill,
          pressed && styles.pressed,
          closed && styles.closed,
        ]}
      >
        <View style={styles.icons}>
          {places.slice(0, shownIcons).map((place, index) => (
            <View key={place.key} style={[styles.ring, index > 0 && styles.overlap]}>
              <PlaceTile hostClient={surfaces.hostClient} place={place} round size={iconSide} />
            </View>
          ))}
        </View>
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="captionMedium"
          style={styles.words}
          tone="soft"
        >
          {only === null ? count : only.title}
        </AppText>
      </Pressable>
    </Animated.View>
  );
}

const shownIcons = 3;
const iconSide = 20;
/** The pill's own colour around each icon, which cuts it out of the one it overlaps. */
const ringWidth = 2;
/** The pill is drawn slimmer than a finger: its target reaches the touch minimum. */
const reach = { bottom: (touchTarget - pillHeight) / 2, top: (touchTarget - pillHeight) / 2 };

const styles = StyleSheet.create({
  closed: { opacity: 0.55 },
  frame: { alignSelf: "flex-start", flexShrink: 1, maxWidth: "100%" },
  icons: { flexDirection: "row" },
  overlap: { marginLeft: -(space[6] + ringWidth) },
  pill: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.full,
    flexDirection: "row",
    gap: space[6],
    minHeight: pillHeight,
    paddingLeft: space[4],
    paddingRight: space[12],
  },
  pressed: { backgroundColor: color.surfacePressed },
  ring: {
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.full,
    padding: ringWidth,
  },
  words: { flexShrink: 1, minWidth: 0 },
});
