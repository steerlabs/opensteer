import { useRef, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { color, material, radius, touchTarget } from "../theme.js";
import { useArrivalGuard } from "./arrival-guard.js";
import type { ComposerActionProps } from "./composer-action.types.js";

/**
 * One circle, drawn at 34 points inside the 44 a finger is owed.
 *
 * The Pressable itself is the full touch target and the circle is painted
 * inside it, rather than a 34-point control with slop around it: slop is a
 * courtesy the platform extends to a stray touch, and the accessibility frame a
 * switch-control or a pointer lands on is the view's own bounds.
 */
export function ComposerAction(props: ComposerActionProps): ReactNode {
  const { kind } = props;
  // Stop takes Send's place in this same button as the box empties: neither the end of a press
  // that began on Send (held to queue) nor the second tap of a double one is a press on it.
  const settled = useArrivalGuard(kind);
  const pressed = useRef<ComposerActionProps["kind"] | null>(null);
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      accessibilityState={{ busy: props.busy, disabled: props.disabled || props.busy }}
      disabled={props.disabled || props.busy}
      {...(props.longPress
        ? {
            accessibilityActions: [
              { label: props.label, name: "activate" },
              { label: props.longPress.label, name: "alternate" },
            ],
            accessibilityHint: `Hold to ${props.longPress.label.toLowerCase()}`,
            onAccessibilityAction: ({ nativeEvent }) =>
              (nativeEvent.actionName === "alternate"
                ? props.longPress?.onPress
                : props.onPress)?.(),
            onLongPress: props.longPress.onPress,
          }
        : {})}
      onPress={() => {
        // An assistive tap has no beginning of its own.
        const began = pressed.current ?? kind;
        pressed.current = null;
        if (began === kind && (kind !== "stop" || settled())) props.onPress();
      }}
      onPressIn={() => {
        pressed.current = kind;
      }}
      style={styles.target}
    >
      {({ pressed }) => (
        // The touch is the button's, never the glyph's: a glyph that goes while a finger is on it
        // takes that touch's end with it, and the next tap is lost.
        <View
          pointerEvents="none"
          style={[
            styles.button,
            props.kind === "stop" && styles.stop,
            (props.disabled || props.busy) && styles.disabled,
            pressed && (props.kind === "stop" ? styles.stopPressed : styles.pressed),
          ]}
        >
          {props.busy ? (
            <ActivityIndicator color={color.inkOnEmber} />
          ) : props.kind === "stop" ? (
            <View style={styles.square} />
          ) : props.kind === "resume" ? (
            <View style={styles.play} />
          ) : (
            <View style={[styles.arrow, props.kind === "next" && styles.arrowNext]}>
              <View style={styles.arrowHead} />
              <View style={styles.arrowStem} />
            </View>
          )}
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    ...material.accent,
    alignItems: "center",
    borderRadius: radius.full,
    height: 34,
    justifyContent: "center",
    width: 34,
  },
  stop: { ...material.destructive },
  disabled: { opacity: 0.4 },
  pressed: { ...material.accentPressed },
  stopPressed: {
    ...material.platePressed,
    backgroundColor: material.destructive.backgroundColor,
    borderTopColor: material.destructive.borderColor,
  },
  square: { backgroundColor: color.inkOnEmber, borderRadius: 2, height: 11, width: 11 },
  // A triangle pointing on, nudged right so it sits in the circle's optical centre.
  play: {
    borderBottomColor: "transparent",
    borderBottomWidth: 7,
    borderLeftColor: color.inkOnEmber,
    borderLeftWidth: 11,
    borderTopColor: "transparent",
    borderTopWidth: 7,
    height: 0,
    marginLeft: 3,
    width: 0,
  },
  target: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  // Borders swap sides right to left, which would break a glyph drawn with them.
  arrow: {
    direction: "ltr",
    alignItems: "center",
    height: 17,
    justifyContent: "center",
    width: 17,
  },
  arrowHead: {
    borderLeftColor: color.inkOnEmber,
    borderTopColor: color.inkOnEmber,
    borderLeftWidth: 2,
    borderTopWidth: 2,
    height: 9,
    position: "absolute",
    top: 2,
    transform: [{ rotate: "45deg" }],
    width: 9,
  },
  arrowNext: { transform: [{ rotate: "90deg" }] },
  arrowStem: { backgroundColor: color.inkOnEmber, height: 14, width: 2 },
});
