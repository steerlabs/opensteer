import { useRef, type ReactNode } from "react";
import { StyleSheet, View, type GestureResponderEvent } from "react-native";
import { softKeyboardUp } from "./keyboard.js";
import { focusedNativeField, type NativeField } from "./native-field-focus.js";

/** How far, in points, a finger may drift and still have tapped. */
const tapSlop = 10;
/** A touch held this long is a long press, as React Native's Pressability counts one. */
const longPressMs = 500;

/**
 * A tap on the content under the docked composer, where nothing in it takes the tap, lowers the
 * keyboard, on every platform: the rule a scroll view with `keyboardShouldPersistTaps="handled"`
 * keeps for a React Native `TextInput`. React Native keeps it only for the fields its
 * `TextInputState` tracks, and the composer is a native editor of our own that it never sees
 * (`native-field-focus.ts`), so neither a scroll view's taps nor `Keyboard.dismiss` reach it.
 *
 * The content keeps the touch: this layer never becomes the responder, so a row's own press, a
 * swipe a child claims as it moves, and scrolling all go on as before. A tap reaches it only when
 * nothing under the finger took it; a scroll, a drag (iOS's interactive dismissal included), a
 * long press (selecting text), a second finger and a tap on the field itself leave focus where it
 * is.
 */
export function FieldTapAway(props: { readonly children: ReactNode }): ReactNode {
  const tap = useRef<Tap | null>(null);
  // Asked only after every view between the finger and here declined the touch: no press, no
  // pan and no capturing scroll view took it. Notes the tap and declines too.
  const unclaimed = (event: GestureResponderEvent): boolean => {
    tap.current = null;
    const field = focusedNativeField();
    const { pageX, pageY, timestamp, touches } = event.nativeEvent;
    if (field !== null && touches.length <= 1 && softKeyboardUp() && !field.owns(event.target))
      tap.current = { field, x: pageX, y: pageY, at: timestamp };
    return false;
  };
  // A finger that once drifted past the slop, or was joined by another, dragged or pinched,
  // wherever it ends: content that does not scroll never takes such a touch back.
  const moved = (event: GestureResponderEvent): void => {
    const started = tap.current;
    if (started === null) return;
    const { pageX, pageY, touches } = event.nativeEvent;
    if (touches.length > 1 || Math.hypot(pageX - started.x, pageY - started.y) > tapSlop)
      tap.current = null;
  };
  const ended = (event: GestureResponderEvent): void => {
    const started = tap.current;
    tap.current = null;
    if (started === null) return;
    const { pageX, pageY, timestamp, touches } = event.nativeEvent;
    if (
      touches.length > 0 ||
      Math.hypot(pageX - started.x, pageY - started.y) > tapSlop ||
      timestamp - started.at >= longPressMs
    )
      return;
    // The same tap may have moved focus on, to a page's own field. A field that has heard so is
    // left alone here; one that has not lets go only if it still holds focus (`blurEditor`).
    if (focusedNativeField() === started.field) started.field.release();
  };
  return (
    <View
      onStartShouldSetResponder={unclaimed}
      onTouchCancel={() => {
        // A scroll view or a native gesture that takes the touch back from React Native.
        tap.current = null;
      }}
      onTouchEnd={ended}
      onTouchMove={moved}
      style={styles.fill}
    >
      {props.children}
    </View>
  );
}

interface Tap {
  readonly field: NativeField;
  readonly x: number;
  readonly y: number;
  readonly at: number;
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
