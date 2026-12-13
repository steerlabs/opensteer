import { useEffect, useState } from "react";
import { Keyboard, Platform } from "react-native";

function isKeyboardShowing(): boolean {
  if (!Keyboard.isVisible()) return false;
  const height = Keyboard.metrics?.()?.height;
  return height === undefined || height > 0;
}

/**
 * Whether the keyboard is up, for a composer docked at the bottom: while it
 * is, the keyboard covers the home indicator and the dock gives up that inset.
 *
 * iOS says so as the keyboard starts to move, so the dock moves with it;
 * Android only once it has arrived.
 */
export function useKeyboardVisible(): boolean {
  const [visible, setVisible] = useState(isKeyboardShowing);
  useEffect(() => {
    const show = Keyboard.addListener(
      Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow",
      (event) => {
        if ((event?.endCoordinates?.height ?? 1) > 0) setVisible(true);
      },
    );
    const hide = Keyboard.addListener(
      Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide",
      () => setVisible(false),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return visible;
}
