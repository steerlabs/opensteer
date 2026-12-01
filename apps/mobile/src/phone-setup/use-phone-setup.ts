import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import { useEffect } from "react";
import type { IphoneAppsController } from "../iphone-apps/controller.js";
import { useIphoneApps, useIphoneAppsState } from "../iphone-apps/context.js";
import { phoneMembership } from "./phone-setup.js";
import { useHostValue } from "../ui/mobile-client-context.js";

/** An unfinished enrollment is offered again next launch, even when its prompts are deferred. */
const notNow = new Set<string>();

export async function dismissPhoneSetup(
  controller: IphoneAppsController,
  deploymentId: string,
): Promise<void> {
  const progress = controller.getState().phoneSetups?.[deploymentId];
  await controller.savePhoneSetup(
    deploymentId,
    progress
      ? { ...progress, deferred: true }
      : {
          completed: [],
          deferred: true,
          draft: {
            name: controller.getState().snapshot.deviceName,
            browser: true,
            apps: {},
            notifications: true,
          },
          runnerId: null,
          browser: "waiting",
          notifications: "waiting",
          apps: {},
        },
  );
  notNow.add(deploymentId);
}

const selectSetupHost = (snapshot: HostSnapshot): string =>
  `${snapshot.connection === "connected"}:${snapshot.iphoneAppsAvailable}`;

/** True while setup is due, so the notifications intro waits: setup asks for them itself. */
export function usePhoneSetup(hostClient: HostClient | null, deploymentId: string): boolean {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const iphone = useIphoneAppsState(useIphoneApps());
  const host = useHostValue(hostClient, selectSetupHost, "false:false");
  const [connected, iphoneAppsAvailable] = host.split(":").map((part) => part === "true");
  const membership = phoneMembership({
    deploymentId,
    host: { iphoneAppsAvailable: iphoneAppsAvailable === true },
    iphone,
  });
  const due =
    hostClient !== null &&
    connected === true &&
    iphone.phoneSetups !== null &&
    !notNow.has(deploymentId) &&
    (membership.state === "needs-setup" || membership.state === "finish-setup");
  useEffect(() => {
    if (due && focused) navigation.navigate("SetUpPhone", { deploymentId });
  }, [deploymentId, due, focused, navigation]);
  return due || (connected === true && iphone.phoneSetups === null);
}
