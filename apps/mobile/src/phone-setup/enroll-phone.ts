import { accessChangeTarget } from "@opensteer/protocol";
import {
  accessCopy as words,
  accessRevision,
  saveAccess,
  setupAccessChanges,
  setupEnrollmentAccess,
  type AccessView,
} from "@opensteer/client/access";
import type { HostClient } from "@opensteer/client/host";
import { DeviceIdSchema } from "@opensteer/core";
import type { IphoneAppsController } from "../iphone-apps/controller.js";
import { addIphoneFailureText } from "../iphone-apps/model.js";
import type { PhoneSetupProgress } from "./setup-file.js";

/** This is the only path from the rules form to enrollment. Persist the
 * draft before asking for a runner, so interruption can't lose a restriction.
 * Until the last command succeeds, the new device stays at No access. */
export async function enrollPhone(input: {
  controller: IphoneAppsController;
  deploymentId: string;
  host: HostClient;
  view: AccessView;
  noun: string;
  home: string;
}): Promise<string | null> {
  const { controller, deploymentId, host, view, noun, home } = input;
  const device = view.devices[0]!;
  const progress: PhoneSetupProgress = {
    rules: setupAccessChanges(view, device),
    runnerId: null,
    completed: [],
    deferred: false,
    draft: { name: device.name, browser: true, apps: {}, notifications: false },
    apps: {},
    browser: "waiting",
    notifications: "waiting",
  };
  await controller.savePhoneSetup(deploymentId, progress);
  const added = await controller.add({
    deploymentId,
    hostClient: host,
    iphoneAppsAvailable: host.getSnapshot().iphoneAppsAvailable,
    name: device.name,
    // A phone hosts tabs, but never files. This is a capability, kept
    // behind use:false until the person’s rules have been applied.
    access: { ...setupEnrollmentAccess(device), browser: true },
  });
  if (added.kind !== "added")
    return addIphoneFailureText(
      added.kind === "failed" ? added.failure : { kind: "failed" },
      home,
      noun,
    );
  const id = DeviceIdSchema.parse(added.runnerId);
  await controller.savePhoneSetup(deploymentId, { ...progress, runnerId: id });
  const changes = setupAccessChanges(view, device, id);
  let live = await host.getAccess();
  const current = live.devices.find((d) => d.deviceId === id);
  if (!current) return "Waiting for this " + noun + " to appear in Devices. Try again.";
  // A retry after a lost final answer must never reset an enabled phone.
  if (current.access !== "none") {
    await controller.savePhoneSetup(deploymentId, null);
    return "This " + noun + " is already enabled. Check its settings in Devices.";
  }
  // A retry can carry fewer exceptions than the interrupted attempt. A phone that is off is its
  // setup's until setup turns it on: no agent can use it, and what the person confirms on it
  // replaces what it holds, from an earlier attempt or from elsewhere.
  if (current.changed)
    changes.unshift({ kind: "device", deviceId: id, access: "none", reset: true });
  for (const change of changes) {
    if (live.devices.find((d) => d.deviceId === id)?.access !== "none") return words.conflict;
    const result = await saveAccess(host, live, change);
    if (result.outcome === "conflict") return words.conflict;
    if (change.kind !== "device" || change.reset) {
      live = await host.getAccess();
      // A change made elsewhere since this save, such as a refusal cleared, stops setup too.
      if (result.revision !== accessRevision(live, accessChangeTarget(change)))
        return words.conflict;
    }
  }
  await controller.savePhoneSetup(deploymentId, null);
  return null;
}
