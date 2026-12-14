import { clientIssueActions } from "@opensteer/client/feedback";
import { lazy, Suspense, useMemo, useState } from "react";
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

export function useUpdateAction() {
  const [busy, setBusy] = useState(false);
  return useMemo(
    () => ({
      busy,
      label: busy ? "Updating…" : clientIssueActions.update,
      onPress: () => {
        if (busy) return;
        setBusy(true);
        void updateNow().finally(() => setBusy(false));
      },
    }),
    [busy],
  );
}
