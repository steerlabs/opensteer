import { pageSiteLabel, type HostClient, type TabDestination } from "@opensteer/client/host";
import { useRunPageView, useRunPlaceView, type RunPlaceView } from "@opensteer/client/react";
import { useIsFocused } from "@react-navigation/native";
import { memo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet } from "react-native";
import Animated from "react-native-reanimated";
import { agentWorkingLabel } from "../browser/acting-dot.js";
import { useSidebarVisible } from "../sidebar/sidebar-context.js";
import { space } from "../theme.js";
import { useAppForeground } from "../ui/foreground.js";
import { appear } from "../ui/motion.js";
import {
  ActingRing,
  PictureCover,
  PlaceSurface,
  pictureRadius,
  pictureWords,
} from "./live-place.js";

/** Small enough to sit inside a 34pt dock capsule, so it asks for a small picture. */
const size = { height: 22, width: 34 } as const;
const inset = space[2];

/** What the folded page takes in the bar. */
export const foldedPageWidth = size.width + 2 * inset;

/**
 * A conversation's Run page, folded into the bar: a small live picture of
 * the place. Tapping it opens the page above the conversation, or
 * the full tab where there is no room for the page.
 */
export const FoldedPage = memo(function FoldedPage(props: {
  readonly hostClient: HostClient;
  readonly onOpen: (destination: TabDestination) => void;
  readonly onUnfold: () => void;
  readonly onWords: (words: string | null) => void;
  /** Whether the page fits above the conversation; without room the tab opens instead. */
  readonly room: boolean;
  readonly runId: string;
  readonly threadId: string;
}): ReactNode {
  const { acting, place } = useRunPlaceView(props.hostClient, props.runId, props.threadId);
  if (place === null) return null;
  return <FoldedPicture {...props} key={place.placeKey} acting={acting} place={place} />;
});

function FoldedPicture(props: {
  readonly acting: boolean;
  readonly place: RunPlaceView;
  readonly hostClient: HostClient;
  readonly onOpen: (destination: TabDestination) => void;
  readonly onUnfold: () => void;
  readonly onWords: (words: string | null) => void;
  readonly room: boolean;
  readonly threadId: string;
}): ReactNode {
  const { acting, place, hostClient, threadId } = props;
  const { destination } = place;
  const focused = useIsFocused();
  const sidebarVisible = useSidebarVisible();
  const foreground = useAppForeground();
  const active = focused && !sidebarVisible && foreground;
  // The picture the page itself would show: the conversation's pane holds it.
  const [{ picture }] = useRunPageView(hostClient, threadId);
  const [painted, setPainted] = useState(false);
  const { title, site } = place;
  const siteLabel = site ? pageSiteLabel(site) : null;
  return (
    <Pressable
      accessibilityHint={props.room ? "Shows the page above the conversation" : "Opens the page"}
      accessibilityLabel={`${title}${siteLabel && siteLabel !== title ? `, ${siteLabel}` : ""}${acting ? `, ${agentWorkingLabel}` : ""}${pictureWords(picture)}`}
      accessibilityRole="button"
      disabled={!props.room && destination === null}
      hitSlop={6}
      onPress={() => {
        if (props.room) props.onUnfold();
        else if (destination) props.onOpen(destination);
      }}
      style={({ pressed }) => [styles.button, pressed && styles.pressed]}
      testID="folded-page"
    >
      <Animated.View entering={appear} pointerEvents="none" style={styles.picture}>
        <PlaceSurface
          active={active}
          place={place}
          hostClient={hostClient}
          onPainted={setPainted}
          onWords={props.onWords}
          threadId={threadId}
        />
        <PictureCover place={place} glyph={13} painted={painted} picture={picture} />
        {acting ? <ActingRing radius={pictureRadius} /> : null}
      </Animated.View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 30,
    paddingHorizontal: inset,
  },
  pressed: { opacity: 0.6 },
  picture: { ...size, borderRadius: pictureRadius, overflow: "hidden" },
});
