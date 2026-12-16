import { useState, useSyncExternalStore } from "react";
import { Linking } from "react-native";
import type { NativeSettingsRow } from "../screens/native-settings-page.types.js";
import { useOptionalIphoneApps } from "./context.js";
import { iphonePermissionOf } from "./controller.js";
import { iphonePermissionLabel, isIphoneAppId } from "./model.js";

const empty = () => null;
const idle = () => () => {};

/** A rule can't give Opensteer an OS permission. Keep these remedies on this
 * phone's own source only, without changing its rule or its tools. */
export function usePhonePluginRows(deploymentId: string, pluginId: string) {
  const controller = useOptionalIphoneApps();
  const state = useSyncExternalStore(
    controller?.subscribe ?? idle,
    controller?.getState ?? empty,
    empty,
  );
  const [failure, setFailure] = useState(false);
  return (id: string): NativeSettingsRow[] => {
    const snapshot = state?.snapshot;
    const enrollment = snapshot?.enrollment;
    if (
      !controller ||
      !snapshot ||
      !isIphoneAppId(pluginId) ||
      enrollment?.state !== "enrolled" ||
      enrollment.deploymentId !== deploymentId ||
      enrollment.runnerId !== id
    )
      return [];
    const permission = iphonePermissionOf(snapshot, pluginId);
    if (!permission) return [];
    const rows: NativeSettingsRow[] = [
      {
        kind: "text",
        key: "permission",
        label: "iPhone Settings",
        detail: iphonePermissionLabel(pluginId, permission, snapshot.locationAccuracy ?? null),
      },
    ];
    function button(label: string, work: () => Promise<unknown>) {
      rows.push({
        kind: "button",
        key: label,
        label,
        onPress: () => {
          setFailure(false);
          void work().catch(() => setFailure(true));
        },
      });
    }
    if (permission === "not-determined" || permission === "write-only")
      button("Allow on this iPhone", () => controller.requestPermission(pluginId));
    if (permission === "limited" && pluginId === "apple-contacts")
      button("Choose contacts", () => controller.chooseContacts());
    if (permission === "limited" && pluginId === "iphone-photos")
      button("Choose photos", () => controller.choosePhotos());
    if (permission !== "not-determined") button("Open Settings", () => Linking.openSettings());
    if (failure)
      rows.push({
        kind: "status",
        key: "failed",
        tone: "bad",
        label: "Couldn’t open iPhone settings. Try again.",
      });
    return rows;
  };
}
