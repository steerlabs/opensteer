import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import { useEffect } from "react";
import type { MobileClient } from "../client/mobile-client.js";
import type { IphoneAppsController } from "../iphone-apps/controller.js";
import { useIphoneApps, useIphoneAppsState } from "../iphone-apps/context.js";
import { resetToDeployment } from "../navigation-ref.js";
import { phoneMembership } from "./phone-membership.js";
import { useHostValue } from "../ui/mobile-client-context.js";

/** An unfinished enrollment is offered again next launch, even when its prompts are deferred. */
const notNow = new Set<string>();

export async function dismissPhoneSetup(
  controller: IphoneAppsController,
  deploymentId: string,
): Promise<void> {
  const { phoneSetups, snapshot } = controller.getState();
  await controller.savePhoneSetup(deploymentId, {
    name: snapshot.deviceName,
    rules: [],
    runnerId: null,
    ...phoneSetups?.[deploymentId],
    deferred: true,
  });
  notNow.add(deploymentId);
}

/**
 * "Set up again" on a phone its Home removed. Whatever was open, such as this phone's own page, was
 * about the device that is gone, so it starts at that Home's first screen, where setup is due.
 */
export async function setUpPhoneAgain(
  controller: IphoneAppsController,
  client: Pick<MobileClient, "signIn">,
  deploymentId: string,
): Promise<void> {
  notNow.delete(deploymentId);
  await controller.clearRemoved();
  resetToDeployment(deploymentId);
  await client.signIn(deploymentId);
}

const selectConnected = (snapshot: HostSnapshot): boolean => snapshot.connection === "connected";

/** True while setup is due, so the notifications intro waits: setup asks for them itself. */
export function usePhoneSetup(hostClient: HostClient | null, deploymentId: string): boolean {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const iphone = useIphoneAppsState(useIphoneApps());
  const connected = useHostValue(hostClient, selectConnected, false);
  const membership = phoneMembership({ deploymentId, iphone });
  const due =
    hostClient !== null &&
    connected &&
    iphone.phoneSetups !== null &&
    !notNow.has(deploymentId) &&
    (membership.state === "needs-setup" || membership.state === "finish-setup");
  useEffect(() => {
    if (due && focused) navigation.navigate("SetUpPhone", { deploymentId });
  }, [deploymentId, due, focused, navigation]);
  return due || (connected && iphone.phoneSetups === null);
}
