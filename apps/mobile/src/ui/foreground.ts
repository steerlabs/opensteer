import { useSyncExternalStore } from "react";
import * as ReactNative from "react-native";
import type { PhoneLifecyclePhase } from "../phone-browser/native-port.js";
import { getNativeLifecyclePhase, subscribeNativeLifecycle } from "../phone-browser/state.js";

export { publishNativeLifecycle, resetNativeLifecycle } from "../phone-browser/state.js";

function readAppState(): typeof ReactNative.AppState | undefined {
  return "AppState" in ReactNative ? ReactNative.AppState : undefined;
}

function appPhase(
  state: typeof ReactNative.AppState.currentState | undefined,
): PhoneLifecyclePhase {
  if (state === undefined || state === "active") return "active";
  if (state === "inactive") return "interrupted";
  return "background";
}

const appStateListeners = new Set<() => void>();
let appStateSub: { remove: () => void } | null = null;
let appStatePhase: PhoneLifecyclePhase = "active";

function subscribeAppState(listener: () => void): () => void {
  if (appStateListeners.size === 0) {
    const appState = readAppState();
    appStatePhase = appPhase(appState?.currentState);
    appStateSub =
      appState?.addEventListener?.("change", (state) => {
        const next = appPhase(state);
        if (next === appStatePhase) return;
        appStatePhase = next;
        for (const notify of appStateListeners) notify();
      }) ?? null;
  }
  appStateListeners.add(listener);
  return () => {
    appStateListeners.delete(listener);
    if (appStateListeners.size === 0) {
      appStateSub?.remove();
      appStateSub = null;
    }
  };
}

function getAppStatePhase(): PhoneLifecyclePhase {
  return appStateListeners.size === 0 ? appPhase(readAppState()?.currentState) : appStatePhase;
}

export function useAppLifecyclePhase(): PhoneLifecyclePhase {
  const fallback = useSyncExternalStore(subscribeAppState, getAppStatePhase, getAppStatePhase);
  const native = useSyncExternalStore(
    subscribeNativeLifecycle,
    getNativeLifecyclePhase,
    getNativeLifecyclePhase,
  );
  return native ?? fallback;
}

export function useAppForeground(): boolean {
  return useAppLifecyclePhase() === "active";
}

export function useAppNotBackground(): boolean {
  return useAppLifecyclePhase() !== "background";
}
