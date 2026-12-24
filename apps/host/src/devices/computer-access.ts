import {
  canonicalDesktopAppIdentity,
  computerUseDefinitionId,
  desktopAppStorageKey,
  deviceThingKey,
  isPhoneDisplayDefinitionId,
  OpensteerError,
  type AgentGrant,
  type Blocked,
  type DesktopAppIdentity,
  type DeviceId,
  type RuledTool,
  type RunId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  decideDeviceThing,
  deviceThingSubject,
  grantedThing,
  isAgentWorkBinding,
  type DeviceThingSubject,
} from "@opensteer/database";
import type { RunCapabilityClaims } from "../agents/run-capability.js";
import { computerUseHolderKey } from "../computer-use/computer-use-service.js";
import {
  computerAppDiscovery,
  computerMachineProblem,
  phoneDiscovery,
} from "./computer-use-discovery.js";
import { readTogether } from "./device-reads.js";
import type { DeviceService } from "./device-service.js";

/** Whose access is read: one exact execution, a connected agent, or a task. */
export type DeviceRequester = {
  readonly ownerUserId: UserId;
  /** The grant it works under, when its caller read it already; null for the person's own work. */
  readonly grant?: AgentGrant | null;
} & (
  | {
      readonly agentBindingId: string;
      readonly connectionId?: undefined;
      readonly threadId?: undefined;
    }
  | {
      readonly connectionId: string;
      readonly agentBindingId?: undefined;
      readonly threadId?: undefined;
    }
  | {
      readonly threadId: ThreadId;
      readonly agentBindingId?: undefined;
      readonly connectionId?: undefined;
    }
);

export const observeTool: RuledTool = { name: "observe", readOnly: true };
export const actTool: RuledTool = { name: "act", readOnly: false };

/** What an app or a phone comes to for one caller: how much of it, or why not. */
export async function gatherComputerAccess(
  platform: Pick<
    DeviceService,
    | "appResolver"
    | "computerToolEnabled"
    | "computerUseVersion"
    | "deviceLink"
    | "localDeviceAccessBlocked"
    | "requesterGrant"
    | "selfDeviceId"
  >,
  input: DeviceRequester & {
    readonly runId?: RunId;
    /** A connected agent, which drives what it was granted through `computer_use` itself. */
    readonly direct?: true;
  },
  run?: RunCapabilityClaims<string>,
) {
  const hasRun = !!(run || input.runId || input.direct);
  // A connected agent: its own discovery, its work's scripts, or its direct call.
  const connectedAgent =
    !!input.direct ||
    input.connectionId !== undefined ||
    (input.agentBindingId !== undefined && isAgentWorkBinding(input.agentBindingId));
  const [ownerInventory, grant, enabled] = await readTogether([
    platform.appResolver.computerUseInventory(input.ownerUserId),
    platform.requesterGrant(input),
    run ? Promise.resolve().then(() => platform.computerToolEnabled(run)) : hasRun,
  ]);
  // A selected grant learns only the devices and apps it was given. What it was not is not there
  // at all, never named as refused.
  const selected = grant?.scope === "selected" ? grant : null;
  const given = (subject: DeviceThingSubject) => grantedThing(grant, subject) !== null;
  // What the person refused is not there for a connected agent. A device that is off, or whose
  // apps are, says so itself.
  const hidden = ({ chosen, rule, accessPolicy, app }: DeviceThingSubject) =>
    connectedAgent &&
    chosen &&
    rule.decision === "refuse" &&
    accessPolicy.use !== false &&
    (!app || accessPolicy.apps !== false);
  const machines = selected
    ? ownerInventory.machines.flatMap((machine) => {
        const apps = platform.appResolver
          .grantedApps(machine, selected)
          .filter(({ subject }) => !hidden(subject));
        const whole = selected.resources.some(
          (resource) =>
            (resource.kind === "device" || resource.kind === "device-apps") &&
            resource.deviceId === machine.deviceId,
        );
        return apps.length || whole ? [{ ...machine, apps }] : [];
      })
    : ownerInventory.machines.map((machine) => ({
        ...machine,
        apps: machine.apps.filter(({ subject }) => !hidden(subject)),
      }));
  const shownMacs = new Set(machines.map(({ deviceId }) => deviceId));
  const phones = selected
    ? await readTogether(
        ownerInventory.phones
          .filter(({ screen }) => given(screen) && !hidden(screen))
          .map(async ({ setup, ...phone }) => {
            if (setup?.location !== "driver-mac") return { ...phone, ...(setup ? { setup } : {}) };
            const deviceId = shownMacs.size
              ? await platform.selfDeviceId(setup.driverRunnerId).catch((error: unknown) => {
                  if (error instanceof OpensteerError && error.code === "not_found") return null;
                  throw error;
                })
              : null;
            return { ...phone, ...(deviceId && shownMacs.has(deviceId) ? { setup } : {}) };
          }),
      )
    : ownerInventory.phones.filter(({ screen }) => !hidden(screen));
  const inventory = { ...ownerInventory, machines, phones };
  const runRequired: { blocked: Blocked; access?: never } = {
    blocked: {
      code: "unavailable",
      message: "Only a running task can operate phones and Mac apps.",
      next: 'Use opensteer_task_send with delivery "queue" to ask a task to do this work.',
    },
  };
  // Keep these reads in one group. A nested Promise.all could reject
  // while its other devices still have reads in flight.
  const facts = await readTogether([
    ...[...inventory.machines, ...inventory.phones].map(async ({ deviceId }) => ({
      holders: [deviceId, await platform.appResolver.computerAppHolders(deviceId)] as const,
    })),
    ...inventory.machines.map(async ({ deviceId }) => ({
      version: [deviceId, await platform.computerUseVersion(deviceId)] as const,
    })),
  ]);
  const holders = new Map(facts.flatMap((row) => ("holders" in row ? [row.holders] : [])));
  const versions = new Map(facts.flatMap((row) => ("version" in row ? [row.version] : [])));
  // What the device itself refuses now (its Apps switch, offline, asleep, agents stopped), from
  // the function a call to one of its apps refuses with, in the same words, and from the switch
  // the inventory already read: no read of its own.
  const refusals = new Map(
    await readTogether(
      inventory.machines.map(
        async (machine) =>
          [
            machine.deviceId,
            await platform
              .localDeviceAccessBlocked(
                machine.deviceId,
                connectedAgent,
                { accessPolicy: machine.device.accessPolicy, name: machine.name, removed: false },
                computerUseDefinitionId,
              )
              .catch(() => undefined),
          ] as const,
      ),
    ),
  );
  const held = (deviceId: DeviceId, key: string) => {
    const holder = holders.get(deviceId)?.get(key);
    return !!holder && holder.runId !== (run?.runId ?? input.runId);
  };
  const machineFacts = (machine: (typeof inventory.machines)[number]) => ({
    ...machine,
    computerToolEnabled: enabled,
    computerUseVersion: versions.get(machine.deviceId) ?? null,
    ...(connectedAgent ? { link: platform.deviceLink(machine.deviceId) } : {}),
  });
  const may = (subject: DeviceThingSubject | null) => ({
    decision: subject ? decideDeviceThing(subject, grant, observeTool).answer : ("refuse" as const),
    canAct: !!subject && decideDeviceThing(subject, grant, actTool).answer === "allow",
  });
  /** An app as its device names it, whether or not anyone ever made a choice for it. */
  const app = (machine: (typeof inventory.machines)[number], identity: DesktopAppIdentity) => {
    if (!hasRun) return runRequired;
    const device = refusals.get(machine.deviceId);
    if (device) return { blocked: device };
    const key = desktopAppStorageKey(identity);
    const known = machine.apps.find(({ subject }) => desktopAppStorageKey(subject.app!) === key);
    return computerAppDiscovery({
      app: identity.displayName,
      computerId: machine.deviceId,
      machine: machineFacts(machine),
      ...may(
        known?.subject ??
          deviceThingSubject(
            machine.device,
            deviceThingKey(identity),
            canonicalDesktopAppIdentity(identity),
            null,
          ),
      ),
      heldByAnotherRun: held(machine.deviceId, key),
      connectedAgent,
    });
  };
  const phone = (entry: (typeof inventory.phones)[number]) => {
    if (!hasRun) return runRequired;
    return phoneDiscovery({
      phone: {
        ...entry,
        definitionId: entry.definitionId === "iphone-screen" ? "iphone-screen" : "android-phone",
        computerId: entry.deviceId,
        computerToolEnabled: enabled,
      },
      ...may(entry.screen),
      heldByAnotherRun:
        isPhoneDisplayDefinitionId(entry.definitionId) &&
        held(
          entry.deviceId,
          computerUseHolderKey({ kind: "display", definitionId: entry.definitionId }),
        ),
      connectedAgent,
    });
  };
  return {
    ...inventory,
    /** Whether a selected grant scoped this inventory: it names apps, never a whole Mac. */
    grantScoped: selected !== null,
    appEntries: (machine: (typeof inventory.machines)[number]) =>
      machine.apps.map(({ id, name, bundleId, subject }) => ({
        id,
        name,
        bundleId,
        ...app(machine, subject.app!),
      })),
    app,
    phone,
    machine: (machine: (typeof inventory.machines)[number]) =>
      hasRun ? computerMachineProblem(machineFacts(machine)) : runRequired,
  };
}
