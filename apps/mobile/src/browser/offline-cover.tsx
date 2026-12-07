import { useEffect, type ReactNode } from "react";
import { AccessibilityInfo, StyleSheet, View } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { color, radius, space } from "../theme.js";
import { GlassSurface } from "../ui/glass.js";
import { appear, exit } from "../ui/motion.js";
import { AppText, SecondaryButton } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";

/** Where a page on this phone stands while its Home is out of reach. */
export type PageOfflineStanding = "online" | "offline-covered" | "offline-expired";

export const offlineWords = {
  pill: "Offline · Browsing locally",
  pillHint: "This page keeps working on your phone and catches up when you’re back online.",
  coverTitle: "Browsing paused while offline",
  coverDetail:
    "This page is still on your phone. It picks up where you left off as soon as you’re back online.",
  retry: "Try again",
} as const;

/**
 * What a page on this phone shows of being offline, as two parts placed by the page's bar: a
 * small pill over the page's foot while the page is still browsed here, and a calm cover over the
 * whole page once local browsing has paused. Online, neither is drawn.
 */
export function useOfflineStanding(standing: PageOfflineStanding | null): {
  readonly pill: boolean;
  readonly cover: boolean;
} {
  // The page's own standing decides: a browser link down under a healthy app link is offline too.
  const pill = standing === "offline-covered";
  const cover = standing === "offline-expired";
  useEffect(() => {
    if (pill) AccessibilityInfo.announceForAccessibility(offlineWords.pill);
  }, [pill]);
  useEffect(() => {
    if (cover) AccessibilityInfo.announceForAccessibility(offlineWords.coverTitle);
  }, [cover]);
  return { cover, pill };
}

/**
 * A Liquid Glass chip saying the page is offline and still browsed here. It never takes a touch
 * from the page under it, and it leaves as soon as the connection is back.
 */
export function OfflinePill(): ReactNode {
  const reduceMotion = useReducedMotion();
  return (
    <Animated.View
      {...(reduceMotion ? {} : { entering: appear, exiting: exit })}
      pointerEvents="none"
      style={styles.pillRow}
      testID="offline-pill"
    >
      <GlassSurface shape="capsule" style={styles.pill}>
        <View
          accessibilityHint={offlineWords.pillHint}
          accessibilityLabel={offlineWords.pill}
          accessibilityLiveRegion="polite"
          accessible
          style={styles.pillFace}
        >
          <Symbol name="wifi.slash" size={12} tint={color.muted} weight="semibold" />
          <AppText numberOfLines={1} role="caption" tone="muted">
            {offlineWords.pill}
          </AppText>
        </View>
      </GlassSurface>
    </Animated.View>
  );
}

/**
 * The page, paused after being offline too long to keep browsing it here: said once, calmly,
 * over the whole page, with a way to ask the connection again. It resumes on its own.
 */
export function OfflineCover(props: { readonly onRetry: (() => void) | null }): ReactNode {
  const reduceMotion = useReducedMotion();
  return (
    <Animated.View
      {...(reduceMotion ? {} : { entering: appear, exiting: exit })}
      accessibilityViewIsModal
      style={styles.cover}
      testID="offline-cover"
    >
      <View accessibilityLiveRegion="polite" style={styles.coverBody}>
        <View style={styles.coverMark}>
          <Symbol name="wifi.slash" size={22} tint={color.muted} weight="medium" />
        </View>
        <AppText role="bodyMedium" style={styles.centred}>
          {offlineWords.coverTitle}
        </AppText>
        <AppText role="secondary" style={styles.centred} tone="muted">
          {offlineWords.coverDetail}
        </AppText>
        {props.onRetry === null ? null : (
          <SecondaryButton label={offlineWords.retry} onPress={props.onRetry} />
        )}
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  centred: { textAlign: "center" },
  cover: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    backgroundColor: color.background,
    justifyContent: "center",
    paddingHorizontal: space[24],
  },
  coverBody: { alignItems: "center", gap: space[10], maxWidth: 340, width: "100%" },
  coverMark: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.full,
    height: 48,
    justifyContent: "center",
    marginBottom: space[4],
    width: 48,
  },
  pill: { alignSelf: "center" },
  pillFace: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    paddingHorizontal: space[12],
    paddingVertical: space[6],
  },
  pillRow: { alignItems: "center", paddingBottom: space[8] },
});
