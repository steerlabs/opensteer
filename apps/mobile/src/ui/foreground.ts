import { useEffect, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import type { PhoneLifecyclePhase } from "../phone-browser/native-port.js";
import { getNativeLifecyclePhase, subscribeNativeLifecycle } from "../phone-browser/state.js";

export { publishNativeLifecycle, resetNativeLifecycle } from "../phone-browser/state.js";

function appPhase(state: typeof AppState.currentState): PhoneLifecyclePhase {
  if (state === "active") return "active";
  if (state === "inactive") return "interrupted";
  return "background";
}

export function useAppLifecyclePhase(): PhoneLifecyclePhase {
  const [fallback, setFallback] = useState(() => appPhase(AppState.currentState));
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) =>
      setFallback(appPhase(state)),
    );
    setFallback(appPhase(AppState.currentState));
    return () => subscription.remove();
  }, []);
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
