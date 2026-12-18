import { useState, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated, { LinearTransition, useReducedMotion } from "react-native-reanimated";
import { bottomBarGlyph } from "../shell/bottom-bar-glyph.js";
import { barRadius, color, radius, space, touchTarget } from "../theme.js";
import { GlassSurface } from "../ui/glass.js";
import { appear, duration, exit } from "../ui/motion.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import type { ComposerShape } from "./composer-model.js";

/**
 * The bar itself: one piece of glass at the bottom of the thread.
 *
 * At rest it is a capsule — `+`, the words, the trailing controls on one
 * line. Focused, or holding a draft, it opens into two: the words take the
 * whole width on top and the controls move to a toolbar underneath, with the
 * settings between them. The corner is the same 24 points in both shapes —
 * half the capsule's height, and the send circle's radius plus the gap around
 * it — so the bar grows without its corners ever changing.
 *
 * The field is never remounted between the two shapes: a TextInput that
 * remounts drops the keyboard mid-word. So the tree is fixed — the shelf's
 * slot, the field's line, then the toolbar — and only what fills the slots and
 * the toolbar's position change. At rest the toolbar lies over the field's
 * line and the line leaves room at either end for what the toolbar holds
 * there; open, it sits below.
 *
 * What the message carries beside its words — the message it answers, the
 * places and files on it — is the shelf, inside the glass above the words
 * while the bar is open. At rest the capsule keeps its one line: a page the
 * bar picked up by itself is only its mark in the lane, before the words. So a
 * shelf with something to say (a file uploading, an upload that failed) is
 * reason for the composer to hand the bar its open shape, focused or not.
 *
 * It is glass because it floats over the foot of the transcript, which scrolls
 * on under it to the pane's bottom edge (`composer-dock.tsx`). Where there is no Liquid Glass the same shape is the opaque
 * float material, and only the material differs.
 *
 * Nothing here decides anything. The bar is handed its slots already filled, so
 * the question of which control exists lives in `composer-model.ts` and the
 * question of what each control does lives in `composer.tsx`.
 */

/** The capsule's height: a 44-point control with two points of glass around it. */
const restHeight = 48;
const inset = (restHeight - touchTarget) / 2;
const composerBarRadius = barRadius;

/** The height of the field's line at rest: a control's, so words and controls share a centre. */
export const composerLaneHeight = touchTarget;

/** One spring for the bar changing shape, quick enough never to be waited on. */
const reshape = LinearTransition.springify().damping(26).stiffness(320).mass(0.9);

export function ComposerBar(props: {
  /** The settings row, when the bar is open. Animated on its first arrival. */
  readonly accessory?: ReactNode;
  /** The trailing controls: the microphone, then send or stop. */
  readonly action?: ReactNode;
  /** Known before native layout, including any controls still checking availability. */
  readonly restActionCount?: number;
  readonly field: ReactNode;
  /** The `+` and its menu. */
  readonly leading?: ReactNode;
  /**
   * At rest only, in the capsule's lane before the words: the mark of a page
   * the bar picked up by itself, so "Ask about this page…" says which page.
   */
  readonly restLeading?: ReactNode;
  readonly shape: ComposerShape;
  /** What the message carries beside its words, inside the glass above them while open. */
  readonly shelf?: ReactNode;
}): ReactNode {
  const reduceMotion = useReducedMotion();
  // Anything in the toolbar's middle — the settings, or dictation's live bar —
  // needs the toolbar on its own line, or it would sit over the words.
  const open = props.shape === "rounded" || props.accessory !== undefined;
  // At rest the field's line keeps clear of what the toolbar holds at each end;
  // their widths change with the controls present (a microphone, stop or send).
  // Reserve one target on first paint so the placeholder clears the + before native layout arrives.
  const [leadingWidth, setLeadingWidth] = useState(props.leading == null ? 0 : touchTarget);
  const [measuredWidth, setMeasuredWidth] = useState(props.action == null ? 0 : touchTarget);
  const actionWidth =
    props.restActionCount === undefined ? measuredWidth : props.restActionCount * touchTarget;
  const motion = reduceMotion ? {} : { layout: reshape };
  return (
    <Animated.View {...motion} style={styles.frame} testID="composer-bar">
      <GlassSurface radius={composerBarRadius} style={styles.bar} tint={color.floatTint}>
        {/* Each slot stays where it is whether filled or not, so the field after them never remounts. */}
        {open && props.shelf != null ? <View>{props.shelf}</View> : null}
        <Animated.View
          {...motion}
          style={
            open
              ? styles.fieldOpen
              : [styles.fieldRest, { paddingLeft: leadingWidth, paddingRight: actionWidth }]
          }
        >
          {!open && props.restLeading != null ? (
            <View style={styles.restLeading}>{props.restLeading}</View>
          ) : null}
          {props.field}
        </Animated.View>
        {/* The toolbar stays on the bottom edge. Animating its local origin independently
            lets the shrinking glass clip the buttons before they reach that edge. */}
        <View pointerEvents="box-none" style={[styles.toolbar, !open && styles.toolbarRest]}>
          <View onLayout={(event) => setLeadingWidth(event.nativeEvent.layout.width)}>
            {props.leading}
          </View>
          <View pointerEvents="box-none" style={styles.middle}>
            {props.accessory === undefined ? null : (
              <Animated.View
                {...(reduceMotion ? {} : { entering: appear.delay(duration.exit), exiting: exit })}
              >
                {props.accessory}
              </Animated.View>
            )}
          </View>
          <View
            onLayout={
              props.restActionCount === undefined
                ? (event) => setMeasuredWidth(event.nativeEvent.layout.width)
                : undefined
            }
          >
            {props.action}
          </View>
        </View>
      </GlassSurface>
    </Animated.View>
  );
}

/**
 * A control's glyph, bare in its 44-point target the way the system draws a
 * toolbar's: the glass around it is already the button's ground. It is the
 * bottom row's one glyph size and stroke, the tab dock's too.
 *
 * `count` is how many things the control holds that are out of sight, such as
 * the files and places on a draft while the bar rests as its one line: a small
 * figure on the glyph's corner, said by the control's own name.
 */
export function ComposerGlyph(props: {
  readonly count?: number;
  readonly icon: SFSymbolName;
}): ReactNode {
  const count = props.count ?? 0;
  return (
    <View style={styles.glyph}>
      <Symbol
        name={props.icon}
        size={bottomBarGlyph.size}
        tint={color.text}
        weight={bottomBarGlyph.weight}
      />
      {count === 0 ? null : (
        <View pointerEvents="none" style={styles.count} testID="composer-glyph-count">
          <Text allowFontScaling={false} style={styles.countText}>
            {count > 9 ? "9+" : String(count)}
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    borderColor: color.lineStrong,
    borderRadius: composerBarRadius,
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: restHeight,
    overflow: "hidden",
  },
  fieldOpen: { paddingHorizontal: space[14], paddingTop: space[10] },
  fieldRest: {
    alignItems: "center",
    flexDirection: "row",
    minHeight: restHeight,
    paddingVertical: inset,
  },
  // Over the glyph's top trailing corner, clear of its strokes.
  count: {
    alignItems: "center",
    backgroundColor: color.textSoft,
    borderRadius: radius.full,
    end: space[4],
    height: 15,
    justifyContent: "center",
    minWidth: 15,
    paddingHorizontal: 3,
    position: "absolute",
    top: space[6],
  },
  countText: {
    color: color.background,
    fontSize: 10,
    fontVariant: ["tabular-nums"],
    fontWeight: "700",
  },
  frame: { borderRadius: composerBarRadius },
  glyph: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  // Clear of the `+` before it, a gap from the words after it.
  restLeading: { marginLeft: space[2], marginRight: space[6] },
  // Between the ends at rest nothing is drawn, and a touch there reaches the field. What the
  // middle holds never reaches under the controls at either end.
  middle: { flex: 1, justifyContent: "center", minWidth: 0, overflow: "hidden" },
  toolbar: {
    alignItems: "center",
    flexDirection: "row",
    minHeight: touchTarget,
    paddingBottom: inset,
    paddingHorizontal: inset,
  },
  toolbarRest: {
    bottom: 0,
    left: 0,
    paddingTop: inset,
    position: "absolute",
    right: 0,
  },
});
