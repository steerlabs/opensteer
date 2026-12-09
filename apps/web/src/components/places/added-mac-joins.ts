import { useEffect, useRef, useState } from "react";
import { desktopHomeUi } from "../../desktop/desktop-bridge.js";
import type { ThisDevice } from "../devices/this-device.js";
import { addThisMacAccess, addThisMacWish, forgetAddThisMac } from "./add-this-mac.js";

/**
 * Once the account's Opensteer opens on a Mac the person added with "Add this Mac to
 * Opensteer", that Mac joins it as a device with the answer they gave, through the device
 * flow that already exists (`ThisDevice.setUp`). The wish is taken once. The setup's closing
 * "ready" step is skipped, as the Add screen already said what happens; the macOS permission
 * step stays, as letting agents use this Mac needs it. Answers whether the join is under way,
 * so the shell shows that instead of the device setup screen.
 */
export function useAddedMacJoins(
  device: ThisDevice | null,
  account: { readonly issuer?: string | undefined; readonly subject?: string | undefined } | null,
): boolean {
  const taken = useRef<string | null>(null);
  const [joining, setJoining] = useState<string | null>(null);
  const wish = !desktopHomeUi && device && !device.hosting ? addThisMacWish(account) : null;
  const ours = wish !== null && device !== null && wish.deploymentId === device.deploymentId;
  const step = device?.step ?? null;
  const stage = device?.stage ?? null;
  useEffect(() => {
    if (!ours || !device || !wish) return;
    if (step !== "choose" || stage !== null || taken.current === device.deploymentId) return;
    const deploymentId = device.deploymentId;
    taken.current = deploymentId;
    setJoining(deploymentId);
    forgetAddThisMac();
    void device
      .setUp({
        access: addThisMacAccess(wish.agents),
        name: device.computerName,
        notifications: true,
      })
      .finally(() => setJoining((current) => (current === deploymentId ? null : current)));
  }, [device, ours, stage, step, wish]);
  useEffect(() => {
    if (!device || taken.current !== device.deploymentId) return;
    // Only the setup this hook started skips its closing step, and only once.
    if (step === "ready") {
      taken.current = null;
      device.goTo(null);
    }
  }, [device, step]);
  if (device === null) return false;
  if (joining === device.deploymentId) return true;
  return ours && step === "choose";
}
