import { useSyncExternalStore } from "react";
import * as ReactNative from "react-native";

const listeners = new Set<() => void>();
let showSub: { remove: () => void } | null = null;
let hideSub: { remove: () => void } | null = null;
let visible = false;

function readKeyboard(): typeof ReactNative.Keyboard | undefined {
  return "Keyboard" in ReactNative ? ReactNative.Keyboard : undefined;
}

function readVisible(): boolean {
  return readKeyboard()?.isVisible?.() ?? false;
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
    visible = keyboard?.isVisible?.() ?? false;
    showSub =
      keyboard?.addListener?.(ios ? "keyboardWillShow" : "keyboardDidShow", () =>
        setVisible(true),
      ) ?? null;
    hideSub =
      keyboard?.addListener?.(ios ? "keyboardWillHide" : "keyboardDidHide", () =>
        setVisible(false),
      ) ?? null;
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      showSub?.remove();
      hideSub?.remove();
      showSub = null;
      hideSub = null;
    }
  };
}

function getSnapshot(): boolean {
  return listeners.size === 0 ? readVisible() : visible;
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
