import { z } from "zod";
import {
  advertisedRunnerModules,
  runnerDeviceFactsCapability,
  type RunnerDescriptor,
} from "./runner.js";

/** 3: the phone names its own features and reports what iOS allows them as device facts. */
export const iphoneIntegrationsProtocolVersion = 3;
/**
 * What a runner's enrollment pinned it to be. `iphone`: the Opensteer app on an iPhone.
 * `android-screen`: the screen-control helper on an Android phone (the app people see as "Opensteer
 * Screen Control"); it is never a device of its own, only the screen driver of a phone.
 */
export const RunnerDeviceProfileSchema = z.enum(["iphone", "android-screen"]);
export type RunnerDeviceProfile = z.infer<typeof RunnerDeviceProfileSchema>;
export const iphoneOutdatedReason = "Update Opensteer on this iPhone.";
export const runnerDeviceProfileMismatchReason =
  "This device doesn't match how it was added to Opensteer. Remove it and add it again.";

/** The descriptor has already been parsed and its signature verified by the caller. */
export function runnerDescriptorProfileRefusal(
  profile: RunnerDeviceProfile | null,
  descriptor: RunnerDescriptor,
): { reason: "runner-device-profile-mismatch" | "iphone-app-outdated"; message: string } | null {
  const integrations = descriptor.modules.integrations;
  const mismatch = {
    reason: "runner-device-profile-mismatch" as const,
    message: runnerDeviceProfileMismatchReason,
  };
  if (profile === null)
    return descriptor.device?.platform === "ios" || integrations?.platform === "ios"
      ? mismatch
      : null;
  const modules = advertisedRunnerModules(descriptor.modules);
  if (profile === "android-screen") return isAndroidScreenDescriptor(descriptor) ? null : mismatch;
  if (
    descriptor.runnerKind !== "local" ||
    descriptor.capabilities.some(
      (capability) =>
        capability !== "builtin-plugins-v1" && capability !== runnerDeviceFactsCapability,
    ) ||
    descriptor.device?.form !== "phone" ||
    descriptor.device.platform !== "ios" ||
    !modules.includes("integrations") ||
    modules.some((module) => module !== "integrations" && module !== "browser") ||
    integrations?.platform !== "ios" ||
    integrations.loginText !== undefined ||
    integrations.passwordSignIn !== undefined ||
    integrations.ownerViewVersion !== undefined ||
    integrations.macWindowVideoVersion !== undefined
  )
    return mismatch;
  return integrations.protocolVersion === iphoneIntegrationsProtocolVersion
    ? null
    : { reason: "iphone-app-outdated", message: iphoneOutdatedReason };
}

/**
 * The Android screen-control helper, from what it says it is: a local phone runner on Android that
 * offers only its screen through `integrations` and is not the Opensteer app. Its protocol version
 * is not pinned: the helper is updated over USB and says what it speaks.
 */
export function isAndroidScreenDescriptor(descriptor: RunnerDescriptor): boolean {
  const modules = advertisedRunnerModules(descriptor.modules);
  return (
    descriptor.runnerKind === "local" &&
    descriptor.capabilities.length === 0 &&
    descriptor.device?.form === "phone" &&
    descriptor.device.platform === "android" &&
    descriptor.device.app === undefined &&
    modules.length === 1 &&
    modules[0] === "integrations" &&
    descriptor.modules.integrations?.platform === "android"
  );
}
