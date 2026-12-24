import type { AccessDeviceView, PhoneRemedy } from "@opensteer/client/access";
import {
  deviceFeaturePermission,
  type DeviceFeature,
  type DevicePermissionsMap,
} from "@opensteer/core";
import { useState } from "react";
import { Linking } from "react-native";
import { useIphoneApps } from "./context.js";

/** This phone as its Home lists it, with what iOS says here and now: the Home hears it after. */
export function withPhonePermissions(
  device: AccessDeviceView,
  permissions: DevicePermissionsMap,
): AccessDeviceView {
  return {
    ...device,
    features: device.features.map((feature) => {
      const key = deviceFeaturePermission[feature.kind];
      return key === null ? feature : { ...feature, system: permissions[key] ?? null };
    }),
  };
}

/** What the person taps about a feature iOS keeps off or limits, and why it did not open. */
export function usePhoneRemedy(): {
  readonly failure: string | null;
  readonly remedy: (kind: DeviceFeature, remedy: PhoneRemedy) => void;
} {
  const controller = useIphoneApps();
  const [failure, setFailure] = useState<string | null>(null);
  const work = (kind: DeviceFeature, { act }: PhoneRemedy): Promise<void> => {
    if (act === "ask" && kind !== "screen") return controller.requestPermission(kind);
    if (act === "choose" && (kind === "contacts" || kind === "photos"))
      return controller.chooseShared(kind);
    return Linking.openSettings();
  };
  return {
    failure,
    remedy: (kind, remedy) => {
      setFailure(null);
      work(kind, remedy).catch(() => setFailure("That didn’t open. Try again."));
    },
  };
}
