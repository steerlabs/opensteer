import type { Request } from "@opensteer/core";
import {
  deviceAccess,
  isDevicePolicyCapability,
  withDeviceCapability,
  type DeviceInitialAccess,
  type DevicePolicyCapability,
  type MachineAccessPolicy,
} from "@opensteer/protocol";
import {
  requestDecision,
  type HostClient,
  type MachineAccessUpdateOutcome,
} from "../host/client.js";
import type { DeviceRevoke } from "./devices.js";

/** A policy capability, or "use": the device's "Let agents use" switch. */
export type DeviceSwitchName = DevicePolicyCapability | "use";

/**
 * The change that sets exactly one switch: only the shell fields and that one switch, so the Home
 * keeps every other switch as it stands.
 */
export function withDeviceSwitch(
  policy: MachineAccessPolicy,
  name: DeviceSwitchName,
  on: boolean,
): MachineAccessPolicy {
  const base = {
    reach: policy.reach,
    commands: policy.commands,
    forwarding: policy.forwarding,
    shares: policy.shares,
  };
  if (name === "files" || name === "commands") return withDeviceCapability(base, name, on);
  return { ...base, [name]: on };
}

export async function answerDeviceAccessRequest(
  client: Pick<HostClient, "dispatch" | "getSnapshot" | "refresh" | "updateMachineAccess">,
  request: Request,
  decision: "fulfilled" | "declined",
): Promise<MachineAccessUpdateOutcome | void> {
  if (request.status !== "pending" || request.payload.kind !== "device.access")
    throw new Error("Device access Request is no longer pending.");
  if (decision === "declined") {
    await client.dispatch({
      type: "request.respond",
      ...requestDecision(request),
      idempotencyKey: globalThis.crypto.randomUUID(),
      response: { kind: "external", value: { decision: "declined" } },
    });
    return;
  }
  const { expectedRevision } = requestDecision(request);
  if (!isDevicePolicyCapability(request.payload.access))
    throw new Error("This device does not offer that access switch.");
  return turnOnDeviceAccess(client, request.payload.machineId, request.payload.access, {
    requestId: request.id,
    revision: expectedRevision,
  });
}

export async function turnOnDeviceAccess(
  client: Pick<HostClient, "getSnapshot" | "refresh" | "updateMachineAccess">,
  machineId: string,
  access: DeviceSwitchName,
  requestReview?: { readonly requestId: string; readonly revision: string },
): Promise<MachineAccessUpdateOutcome> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const machine = client.getSnapshot().machines.find((entry) => entry.id === machineId);
    if (!machine?.access) throw new Error("This device can’t be changed from here right now.");
    if (access !== "use" && machine.capabilities) {
      const fact = machine.capabilities.find((entry) => entry.id === access);
      if (!fact || (fact.allowed && !fact.revocable))
        throw new Error("This device does not offer that access switch.");
    }
    const result = await client.updateMachineAccess({
      deviceId: machineId,
      expectedRevision: machine.access.revision,
      policy: withDeviceSwitch(machine.access.policy, access, true),
      ...(requestReview ? { requestReview } : {}),
    });
    if (result.outcome === "updated") return result;
    await client.refresh({ resources: ["machine"] });
  }
  throw new Error("It changed on another device. Look again and try once more.");
}

/**
 * Makes a device's switches match a setup's choices, whatever an earlier enrollment applied. A
 * device that is off takes them whole. One already on, from Devices or by an earlier attempt, is
 * only narrowed: what was turned off on it stays off. Answers with what the device then allows.
 */
export async function applyDeviceAccess(
  client: Pick<HostClient, "getSnapshot" | "refresh" | "updateMachineAccess">,
  machineId: string,
  wanted: DeviceInitialAccess,
): Promise<DeviceInitialAccess> {
  await client.refresh({ resources: ["machine"] });
  // Choosing what agents may use during setup lets agents use the device.
  const wantedUse =
    wanted.use ?? (wanted.browser || wanted.apps || wanted.files || wanted.agents === true);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const access = client
      .getSnapshot()
      .machines.find((machine) => machine.id === machineId)?.access;
    if (!access) throw new Error("This device’s access couldn’t be confirmed. Try again.");
    const current = deviceAccess(access.policy);
    const browser = wanted.browser && (!current.use || current.browser);
    const apps = wanted.apps && (!current.use || current.apps);
    const files = wanted.files && (!current.use || current.files);
    const agents =
      wanted.agents === undefined ? undefined : wanted.agents && (!current.use || current.agents);
    if (
      current.use === wantedUse &&
      current.browser === browser &&
      current.apps === apps &&
      current.files === files &&
      (agents === undefined || current.agents === agents)
    )
      return current;
    const result = await client.updateMachineAccess({
      deviceId: machineId,
      expectedRevision: access.revision,
      policy: {
        ...withDeviceSwitch(access.policy, "files", files),
        use: wantedUse,
        browser,
        apps,
        ...(agents === undefined ? {} : { agents }),
      },
    });
    if (result.outcome === "updated") {
      const stored = client.getSnapshot().machines.find((machine) => machine.id === machineId);
      return stored?.access ? deviceAccess(stored.access.policy) : wanted;
    }
    await client.refresh({ resources: ["machine"] });
  }
  throw new Error("This device’s access changed on another device. Try again.");
}

/** Turns "Let agents use this device" on or off. */
export async function setDeviceUse(
  client: Pick<HostClient, "getSnapshot" | "refresh" | "updateMachineAccess">,
  machineId: string,
  on: boolean,
): Promise<MachineAccessUpdateOutcome> {
  return await setDeviceSwitch(client, machineId, "use", on);
}

async function setDeviceSwitch(
  client: Pick<HostClient, "getSnapshot" | "refresh" | "updateMachineAccess">,
  machineId: string,
  name: DeviceSwitchName,
  on: boolean,
): Promise<MachineAccessUpdateOutcome> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const machine = client.getSnapshot().machines.find((entry) => entry.id === machineId);
    if (!machine?.access) throw new Error("This device can’t be changed from here right now.");
    const result = await client.updateMachineAccess({
      deviceId: machineId,
      expectedRevision: machine.access.revision,
      policy: withDeviceSwitch(machine.access.policy, name, on),
    });
    if (result.outcome === "updated") return result;
    await client.refresh({ resources: ["machine"] });
  }
  throw new Error("It changed on another device. Look again and try once more.");
}

/**
 * Revoke on the Allowed list: a policy capability's switch goes off; an app's approval is
 * disconnected.
 */
export async function revokeDeviceCapability(
  client: Pick<HostClient, "dispatch" | "getSnapshot" | "refresh" | "updateMachineAccess">,
  machineId: string,
  revoke: DeviceRevoke,
): Promise<void> {
  if (revoke.kind === "policy") {
    await setDeviceSwitch(client, machineId, revoke.capability, false);
    return;
  }
  const result = await client.dispatch({
    type: "integration.disconnect",
    connectionId: revoke.approvalId,
    idempotencyKey: globalThis.crypto.randomUUID(),
  });
  if (result.type !== "integration.disconnect")
    throw new Error("Opensteer couldn’t revoke that. Try again.");
}
