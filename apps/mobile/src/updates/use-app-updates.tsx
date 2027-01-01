import { feedbackActions } from "@opensteer/client/feedback";
import { lazy, Suspense, useMemo, useSyncExternalStore } from "react";
import { Alert } from "react-native";
import { useAppForeground } from "../ui/foreground.js";

// Loading the native updater must never hold up navigation or the connection gate.
const AppUpdates = lazy(() => import("./app-updates.js").catch(() => ({ default: () => null })));

export function useAppUpdates(mode: "background" | "blocked" | null) {
  const foreground = useAppForeground();
  if (mode === null) return null;
  return (
    <Suspense fallback={null}>
      <AppUpdates blocked={mode === "blocked"} foreground={foreground} />
    </Suspense>
  );
}

export async function updateNow() {
  const result = await import("./app-updates.js")
    .then((updates) => updates.updateNow())
    .catch(() => "failed" as const);
  if (result === "failed") Alert.alert("Couldn’t update Opensteer", "Please try again.");
  return result;
}

// A gate can close and reopen while the same tap is still waiting for a check.
let updating = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setUpdating(value: boolean) {
  updating = value;
  for (const listener of listeners) listener();
}

function onPress() {
  if (updating) return;
  setUpdating(true);
  void updateNow().finally(() => setUpdating(false));
}

export function useUpdateAction() {
  const busy = useSyncExternalStore(subscribe, () => updating);
  return useMemo(
    () => ({
      busy,
      label: busy ? "Updating…" : feedbackActions.update,
      onPress,
    }),
    [busy],
  );
}
