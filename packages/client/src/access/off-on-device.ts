import {
  devicePermissionFeature,
  devicePermissionsOff,
  type DevicePermissionKey,
  type DevicePermissionsMap,
} from "@opensteer/core";
import type { AccessPluginSourceView, AccessPluginView } from "@opensteer/protocol";
import { pluginPermissions, turnOnFrom } from "../host/device-permissions.js";
import { accessCopy as words } from "./copy.js";

/**
 * How something allowed reads while the device's own system keeps off what it takes: turned on
 * here, or off and where to go.
 */
export function offOnDevice(
  row: { readonly detail: string | null; readonly summary: string },
  off: readonly DevicePermissionKey[],
  device: { readonly name: string; readonly here: boolean },
  about: {
    /** What is lost, where the thing itself still works. */
    readonly blocks?: string | undefined;
    /** Where to go for it, where "Turn it on" isn't what is done there. */
    readonly from?: string | undefined;
    /** Why it can't be turned on at all. */
    readonly cannot?: string | null | undefined;
  } = {},
) {
  if (about.cannot) return { detail: about.cannot, summary: words.off, turnOn: null };
  if (!off.length) return { ...row, turnOn: null };
  if (device.here) return { ...row, detail: about.blocks ?? row.detail, turnOn: off };
  const from = about.from ?? turnOnFrom(device.name);
  return about.blocks
    ? { ...row, detail: `${about.blocks}. ${from}`, turnOn: null }
    : { detail: from, summary: words.off, turnOn: null };
}

/**
 * The same for a plugin that comes with a device. It is `off` only while it can't read: Messages
 * with just sending off still reads, and says so.
 */
export function pluginOffOnDevice(
  row: { readonly detail: string | null; readonly summary: string },
  { pluginId }: Pick<AccessPluginView, "pluginId">,
  { decision, tools }: Pick<AccessPluginSourceView, "decision" | "tools">,
  permissions: DevicePermissionsMap | null | undefined,
  device: {
    readonly name: string;
    readonly here: boolean;
    /** How it says it is off, where its summary isn't shown. */
    readonly says?: string;
  },
) {
  const off = (readOnly: boolean) =>
    decision === "refuse"
      ? []
      : devicePermissionsOff(permissions, pluginPermissions(pluginId, readOnly));
  const wanted = off(tools.kind === "readOnly");
  const [first] = wanted;
  const reads = !off(true).length;
  return {
    ...offOnDevice(row, wanted, device, {
      blocks: first && reads ? `${devicePermissionFeature(first)} is off` : device.says,
    }),
    off: !reads,
  };
}
