import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, Pressable, StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { color, controlFontScaleLimit, material, radius, space } from "../theme.js";
import { pillPlacement } from "./header-clearance.js";
import { pillHeight } from "./pill-metrics.js";
import { publishPill } from "./pill-room.js";
import { appear, descend, exit, move } from "./motion.js";
import { AppText, StatusDot } from "./primitives.js";

/** What the pill says about one connection while it is interrupted. */
export interface ConnectionPillNotice {
  /** Changes only when the meaning changes; it keys the cross-fade and the announcement. */
  readonly key: string;
  readonly label: string;
  readonly tone: "muted" | "amber";
  /** An attempt is in flight: the dot breathes only then. */
  readonly trying: boolean;
  readonly action: {
    readonly label: string;
    readonly accessibilityLabel?: string;
    readonly onPress: () => void;
  } | null;
}

/**
 * Where an interrupted connection is said, once, for the whole app. It floats
 * over every screen under the focused header, so nothing moves under a reader
 * when it comes or goes. A change of state keeps the capsule and changes its
 * words; only arriving and leaving move it. While the focused screen's bar says
 * the connection's own trying, the capsule stays away and only the announcement
 * is the pill's.
 */
export const ConnectionPillView = memo(function ConnectionPillView(props: {
  readonly notice: ConnectionPillNotice | null;
  /** A gate is explaining instead: the pill steps aside without announcing a recovery. */
  readonly gated?: boolean;
  /** The focused screen's bar says this notice: nothing floats, and it is still announced once. */
  readonly inBar?: boolean;
  /** Opens the connection's details; without it the words are not a button. */
  readonly onOpenDetails?: (() => void) | undefined;
  /** Chrome that owns the top edge (a call bar, a full-screen picture) sets the pill's top. */
  readonly top?: number | undefined;
  readonly detailsHint?: string;
  readonly recoveredLabel?: string;
}): ReactNode {
  const notice = props.gated === true ? null : props.notice;
  useConnectionAnnouncements(
    props.gated === true ? undefined : notice,
    props.recoveredLabel ?? "Connected",
  );
  const fallbackTop = useSafeAreaInsets().top + navigationBarClearance;
  const override = props.top;
  const anchor = useAnimatedStyle(() => {
    const placement = pillPlacement.value;
    const top = override !== undefined ? override : placement.top > 0 ? placement.top : fallbackTop;
    return {
      paddingHorizontal: override !== undefined ? space[24] : placement.inset,
      transform: [{ translateY: top }],
    };
  });
  const [pressed, setPressed] = useState(false);
  const shown = notice !== null && props.inBar !== true;
  const floats = shown && override === undefined;
  useEffect(() => {
    if (!floats) return;
    publishPill(true);
    return () => publishPill(false);
  }, [floats]);
  return (
    <Animated.View pointerEvents="box-none" style={[styles.anchor, anchor]}>
      {notice === null || !shown ? null : (
        <Animated.View
          entering={descend}
          exiting={exit}
          layout={move}
          style={[styles.pill, pressed && styles.pillPressed]}
        >
          <Pressable
            accessibilityHint={
              props.onOpenDetails === undefined
                ? undefined
                : (props.detailsHint ?? "Opens connection details.")
            }
            accessibilityLabel={notice.label}
            accessibilityRole={props.onOpenDetails === undefined ? "text" : "button"}
            disabled={props.onOpenDetails === undefined}
            onPress={props.onOpenDetails}
            onPressIn={() => setPressed(true)}
            onPressOut={() => setPressed(false)}
            style={[styles.words, notice.action === null && styles.wordsAlone]}
          >
            <StatusDot live={notice.trying} tone={notice.tone} />
            <Animated.View entering={appear} exiting={exit} key={notice.key} style={styles.label}>
              <AppText
                maxFontSizeMultiplier={controlFontScaleLimit}
                numberOfLines={1}
                role="caption"
                style={styles.text}
                tone="soft"
              >
                {notice.label}
              </AppText>
            </Animated.View>
          </Pressable>
          {notice.action === null ? null : (
            <>
              <View style={styles.divider} />
              <Pressable
                accessibilityLabel={notice.action.accessibilityLabel ?? notice.action.label}
                accessibilityRole="button"
                hitSlop={space[12]}
                onPress={notice.action.onPress}
                style={({ pressed: down }) => [styles.action, down && styles.actionPressed]}
              >
                <AppText
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  numberOfLines={1}
                  role="caption"
                  style={styles.text}
                  tone="ember"
                >
                  {notice.action.label}
                </AppText>
              </Pressable>
            </>
          )}
        </Animated.View>
      )}
    </Animated.View>
  );
});

/**
 * Says a change of meaning once. A recovery is said only after an interruption
 * was; `undefined` (a gate explaining) leaves what was said alone.
 */
function useConnectionAnnouncements(
  notice: ConnectionPillNotice | null | undefined,
  recoveredLabel: string,
): void {
  const announced = useRef(false);
  const label = useRef<string | null>(null);
  label.current = notice?.label ?? null;
  const key = notice === undefined ? undefined : (notice?.key ?? null);
  useEffect(() => {
    if (key === undefined) return;
    if (key !== null) {
      announced.current = true;
      if (label.current !== null) void AccessibilityInfo.announceForAccessibility(label.current);
    } else if (announced.current) {
      announced.current = false;
      void AccessibilityInfo.announceForAccessibility(recoveredLabel);
    }
  }, [key, recoveredLabel]);
}

// Clear of a navigation bar on any platform, where no header said where it ends.
const navigationBarClearance = 60;

/**
 * A status capsule: a caption's size in medium weight, a dot, and an action set off by a
 * short rule, so it says a connection is interrupted without standing louder than the
 * conversation under it. It stays opaque rather than glass: it floats over the transcript,
 * where glass would bend the words under it into the pill's own.
 */
const styles = StyleSheet.create({
  action: {
    justifyContent: "center",
    minHeight: pillHeight,
    paddingHorizontal: space[14],
  },
  actionPressed: { opacity: 0.6 },
  anchor: { alignItems: "center", left: 0, position: "absolute", right: 0, top: 0 },
  divider: { backgroundColor: color.lineStrong, height: 16, width: StyleSheet.hairlineWidth },
  label: { flexShrink: 1 },
  pill: {
    ...material.float,
    alignItems: "center",
    borderRadius: radius.full,
    flexDirection: "row",
    maxWidth: "100%",
    minHeight: pillHeight,
  },
  pillPressed: material.floatPressed,
  text: { fontWeight: "500" },
  words: {
    alignItems: "center",
    flexDirection: "row",
    flexShrink: 1,
    gap: space[8],
    minHeight: pillHeight,
    paddingLeft: space[14],
    paddingRight: space[12],
  },
  wordsAlone: { paddingRight: space[14] },
});
