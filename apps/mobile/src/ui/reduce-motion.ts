import { useSyncExternalStore } from "react";
import { AccessibilityInfo } from "react-native";
import { useReducedMotion } from "react-native-reanimated";

/**
 * The system's Reduce Motion setting as it is now. Reanimated's own hook reads
 * it once, at launch; this one follows the setting while the app runs, so
 * turning it on stops what moves without a relaunch. Until the system first
 * answers, the launch-time reading stands.
 */
export function useReduceMotion(): boolean {
  const atLaunch = useReducedMotion();
  const current = useSyncExternalStore(subscribe, read, read);
  return current ?? atLaunch;
}

let setting: boolean | null = null;
const listeners = new Set<() => void>();
let release: (() => void) | null = null;

function read(): boolean | null {
  return setting;
}

function update(value: boolean): void {
  if (setting === value) return;
  setting = value;
  for (const listener of listeners) listener();
}

/** One watch on the setting, held while anything reads it. */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (release === null) {
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", update);
    release = () => subscription.remove();
    void AccessibilityInfo.isReduceMotionEnabled().then(update, () => undefined);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || release === null) return;
    release();
    release = null;
  };
}
