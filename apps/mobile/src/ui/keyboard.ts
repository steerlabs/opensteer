import { useSyncExternalStore } from "react";
import * as ReactNative from "react-native";

const listeners = new Set<() => void>();
let showSub: { remove: () => void } | null = null;
let hideSub: { remove: () => void } | null = null;
let goneSub: { remove: () => void } | null = null;
let visible = false;

function readKeyboard(): typeof ReactNative.Keyboard | undefined {
  return "Keyboard" in ReactNative ? ReactNative.Keyboard : undefined;
}

function readVisible(): boolean {
  const keyboard = readKeyboard();
  if (!keyboard?.isVisible?.()) return false;
  const height = keyboard.metrics?.()?.height;
  return height === undefined || height > 0;
}

function setVisible(next: boolean): void {
  if (visible === next) return;
  visible = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    const keyboard = readKeyboard();
    const ios = ("Platform" in ReactNative ? ReactNative.Platform?.OS : undefined) === "ios";
    visible = readVisible();
    showSub =
      keyboard?.addListener?.(ios ? "keyboardWillShow" : "keyboardDidShow", (event) => {
        if ((event?.endCoordinates?.height ?? 1) > 0) setVisible(true);
      }) ?? null;
    hideSub =
      keyboard?.addListener?.(ios ? "keyboardWillHide" : "keyboardDidHide", () =>
        setVisible(false),
      ) ?? null;
    // Whoever starts listening while the keyboard is leaving has missed that it will hide, and
    // React Native still counts it as shown.
    goneSub = ios
      ? (keyboard?.addListener?.("keyboardDidHide", () => setVisible(false)) ?? null)
      : null;
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      showSub?.remove();
      hideSub?.remove();
      goneSub?.remove();
      showSub = null;
      hideSub = null;
      goneSub = null;
    }
  };
}

function getSnapshot(): boolean {
  return listeners.size === 0 ? readVisible() : visible;
}

/**
 * Whether a software keyboard is up over the app now. Not with a hardware keyboard, and not with
 * one that floats free of the window: neither covers what a tap away from a field would reveal.
 */
export function softKeyboardUp(): boolean {
  return readVisible();
}

/**
 * Whether the keyboard is up, for a composer docked at the bottom: while it
 * is, the keyboard covers the home indicator and the dock gives up that inset.
 *
 * iOS says so as the keyboard starts to move, so the dock moves with it;
 * Android only once it has arrived.
 */
export function useKeyboardVisible(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
