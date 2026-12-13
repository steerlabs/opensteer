import * as Haptics from "expo-haptics";
import { memo, useCallback, useEffect, useRef, type ReactNode } from "react";
import {
  AccessibilityInfo,
  I18nManager,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type BoxShadowValue,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated from "react-native-reanimated";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { GlassSurface, useLiquidGlass } from "./glass.js";
import { appear, enter, exit, move } from "./motion.js";
import { useContentInsets } from "./pane.js";
import { physicalPadding } from "./physical-edges.js";
import { AppText } from "./primitives.js";
import { useReadingColumn } from "./screen.js";

/** One action offered at the trailing end of a floating toast, such as Undo. */
export interface ToastAction {
  readonly accessibilityLabel?: string;
  readonly label: string;
  readonly onPress: () => void;
}

/** A transient floating feedback pill. */
export interface ToastNotice {
  /** Changes for each new toast: keys the label cross-fade and screen-reader announcement. */
  readonly key: string;
  readonly message: string;
  readonly action?: ToastAction | null;
}

/** Vertical breathing room between a bottom bar and a toast floating over it. */
export const toastGap = space[12];

/** Cap on wide panes so the toast stays a compact centered pill rather than a full-width bar. */
export const toastMaxWidth = 420;

export interface FloatingToastProps {
  /** Distance from the container's bottom edge to the toast's foot; defaults above the bottom inset. */
  readonly bottom?: number;
  /** Reading-column container style (e.g. `bottomBar.column`); defaults to `useReadingColumn()`. */
  readonly column?: StyleProp<ViewStyle>;
  /** Leading inset inside the column; defaults to content insets plus gutter. */
  readonly left?: number;
  /** Trailing inset inside the column; defaults to content insets plus gutter. */
  readonly right?: number;
  readonly notice: ToastNotice | null;
  readonly testID?: string;
}

/**
 * A transient floating toast capsule anchored absolutely over the bottom edge of a pane.
 *
 * Because its anchor is `position: "absolute"` with `pointerEvents="box-none"`, showing,
 * updating, or dismissing a toast never participates in flex layout flow and never shifts
 * lists, bars, or sibling controls. The outer anchor stays mounted while `notice` transitions
 * so Reanimated's entering and exiting transitions always complete on the UI thread.
 */
export const FloatingToast = memo(function FloatingToast(props: FloatingToastProps): ReactNode {
  const { notice, testID } = props;
  const insets = useContentInsets();
  const readingColumn = useReadingColumn();
  const liquidGlass = useLiquidGlass();

  const bottom = props.bottom ?? (insets.bottom ?? 0) + toastGap;
  const left = props.left ?? space[12] + (insets.left ?? 0);
  const right = props.right ?? space[12] + (insets.right ?? 0);
  const column = props.column ?? readingColumn;
  const rtl = I18nManager?.isRTL === true;
  const sidePadding = physicalPadding(left, right, rtl);

  const lastKey = useRef<string | null>(null);
  useEffect(() => {
    if (notice === null) {
      lastKey.current = null;
      return;
    }
    if (lastKey.current === notice.key) return;
    lastKey.current = notice.key;
    void AccessibilityInfo.announceForAccessibility?.(notice.message);
  }, [notice]);

  const action = notice?.action ?? null;
  const onActionPress = action?.onPress;
  const handleAction = useCallback(() => {
    if (onActionPress === undefined) return;
    void Haptics.selectionAsync();
    onActionPress();
  }, [onActionPress]);

  return (
    <View pointerEvents="box-none" style={[styles.anchor, { bottom }]}>
      <View pointerEvents="box-none" style={[styles.stage, column, sidePadding]}>
        <View pointerEvents="box-none" style={styles.bound}>
          {notice === null ? null : (
            <Animated.View
              entering={enter}
              exiting={exit}
              layout={move}
              style={[styles.frame, !liquidGlass && styles.lift]}
              testID={testID}
            >
              <GlassSurface
                interactive={action !== null}
                shape="capsule"
                style={styles.pill}
                tint={color.floatTint}
              >
                <View
                  accessibilityLiveRegion="polite"
                  style={[styles.message, action === null && styles.messageAlone]}
                >
                  <Animated.View entering={appear} key={notice.key} style={styles.label}>
                    <AppText
                      ellipsizeMode="tail"
                      maxFontSizeMultiplier={controlFontScaleLimit}
                      numberOfLines={1}
                      role="secondary"
                      tone="default"
                    >
                      {notice.message}
                    </AppText>
                  </Animated.View>
                </View>
                {action === null ? null : (
                  <>
                    <View pointerEvents="none" style={styles.divider} />
                    <Pressable
                      accessibilityLabel={action.accessibilityLabel ?? action.label}
                      accessibilityRole="button"
                      hitSlop={rtl ? actionHitSlopRtl : actionHitSlopLtr}
                      onPress={handleAction}
                      style={({ pressed }) => [styles.action, pressed && styles.actionPressed]}
                      testID={testID === undefined ? undefined : `${testID}-action`}
                    >
                      <AppText
                        maxFontSizeMultiplier={controlFontScaleLimit}
                        numberOfLines={1}
                        role="secondaryMedium"
                        style={styles.actionText}
                        tone="ember"
                      >
                        {action.label}
                      </AppText>
                    </Pressable>
                  </>
                )}
              </GlassSurface>
            </Animated.View>
          )}
        </View>
      </View>
    </View>
  );
});

const actionHitSlopLtr = { bottom: space[8], left: 0, right: space[8], top: space[8] } as const;
const actionHitSlopRtl = { bottom: space[8], left: space[8], right: 0, top: space[8] } as const;

const toastLift: BoxShadowValue[] =
  Platform.OS === "android" && Number(Platform.Version) < 28
    ? []
    : [
        {
          blurRadius: 24,
          color: "rgba(0, 0, 0, 0.56)",
          offsetX: 0,
          offsetY: 10,
          spreadDistance: -10,
        },
      ];

const styles = StyleSheet.create({
  action: {
    flexShrink: 0,
    justifyContent: "center",
    minHeight: touchTarget,
    paddingEnd: space[16],
    paddingStart: space[12],
    paddingVertical: space[10],
  },
  actionPressed: { opacity: 0.6 },
  actionText: { fontWeight: "600" },
  anchor: {
    left: 0,
    position: "absolute",
    right: 0,
  },
  bound: {
    alignItems: "center",
    maxWidth: toastMaxWidth,
    width: "100%",
  },
  divider: {
    backgroundColor: color.lineStrong,
    flexShrink: 0,
    height: 18,
    width: StyleSheet.hairlineWidth,
  },
  frame: { maxWidth: "100%" },
  label: { flexShrink: 1, minWidth: 0 },
  lift: {
    borderRadius: radius.full,
    boxShadow: toastLift,
  },
  message: {
    flexShrink: 1,
    justifyContent: "center",
    minWidth: 0,
    paddingEnd: space[12],
    paddingStart: space[16],
    paddingVertical: space[10],
  },
  messageAlone: { paddingEnd: space[16] },
  pill: {
    alignItems: "center",
    borderColor: color.lineStrong,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    maxWidth: "100%",
    minHeight: touchTarget,
  },
  stage: { alignItems: "center", alignSelf: "stretch" },
});
