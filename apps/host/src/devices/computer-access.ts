import {
  isAgentWorkBinding,
  type CallableIntegrationTool,
  type IntegrationRequester,
} from "@opensteer/database";
import { OpensteerError, type Blocked, type RunId, type DeviceId } from "@opensteer/core";
import {
  computerAppIdentityKey,
  joinDesktopAppIdentity,
  macAppIdentityOf,
  parseDesktopAppKey,
} from "@opensteer/integration-core";
import { isPhoneDisplayDefinitionId } from "@opensteer/core";
import type { RunCapabilityClaims } from "../agents/run-capability.js";
import type { DeviceService } from "./device-service.js";
import {
  computerAppDiscovery,
  phoneDiscovery,
  computerToolRefs,
  computerMachineProblem,
} from "./computer-use-discovery.js";
import {
  computerUseDefinitionId,
  computerUseHolderKey,
} from "../computer-use/computer-use-service.js";
import { readTogether } from "./device-reads.js";

/**
 * The key a listed app is matched and held by: a Mac bundle id lowercased, exactly the stored key,
 * and a Windows or Linux app's stored key as it is (a Linux key keeps its case).
 */
function listingKey(bundleIdOrKey: string): string {
  const parsed = parseDesktopAppKey(bundleIdOrKey);
  return parsed && parsed.platform !== "macos" ? bundleIdOrKey : bundleIdOrKey.toLowerCase();
}

export async function gatherComputerAccess(
  platform: Pick<
    DeviceService,
    | "store"
    | "computerAppApprovals"
    | "listCallableTools"
    | "computerToolEnabled"
    | "computerUseVersion"
    | "localDeviceAccessBlocked"
    | "deviceLink"
  > & {
    readonly store: Pick<DeviceService["store"], "requesterShown">;
  },
  input: IntegrationRequester & {
    readonly runId?: RunId;
    /** A connected agent, which drives what it was granted through `computer_use` itself. */
    readonly direct?: true;
  },
  run?: RunCapabilityClaims<string>,
  callableTools?: readonly CallableIntegrationTool[],
) {
  const hasRun = !!(run || input.runId || input.direct);
  // A connected agent: its own discovery, its work's scripts, or its direct call.
  const connectedAgent =
    !!input.direct ||
    input.connectionId !== undefined ||
    (input.agentBindingId !== undefined && isAgentWorkBinding(input.agentBindingId));
  const [ownerInventory, tools, ownerSetupRequests, ownerAccessRequests, enabled] =
    await readTogether([
      platform.computerAppApprovals.computerUseInventory(input.ownerUserId),
      callableTools ?? platform.listCallableTools(input),
      platform.store.listDeviceComputerAppSetupRequests(input.ownerUserId),
      platform.store.integrationRequests.listPendingIntegrationAccessRequests(input.ownerUserId),
      run ? Promise.resolve().then(() => platform.computerToolEnabled(run)) : hasRun,
    ]);
  // Under a connection's grant, an approval on the person's devices is shown only as the one rule
  // lends it now (`grantedDeviceApprovals`): one blocked, on a removed device, made again as a new
  // row, or outside the grant is not there at all. A selected grant learns only the Devices it
  // names apps of, and the person's pending setup is none of its business.
  const shown = await platform.store.requesterShown(input);
  const grant = shown?.grant ?? null;
  const selected = grant?.scope === "selected" ? grant : null;
  const lent = shown && new Set(shown.approvals.map(({ id }) => id.toLowerCase()));
  const lends = (approvalId: string | null | undefined) =>
    !lent ||
    (approvalId !== null && approvalId !== undefined && lent.has(approvalId.toLowerCase()));
  const machines = lent
    ? ownerInventory.machines.flatMap((machine) => {
        const apps = machine.apps.filter((app) => lends(app.connectionId));
        return apps.length || !selected ? [{ ...machine, apps }] : [];
      })
    : ownerInventory.machines;
  const grantedMacs = new Set(
    machines
      .filter((machine) => machine.apps.some((app) => app.status === "approved"))
      .map((machine) => machine.deviceId),
  );
  const inventory = lent
    ? {
        ...ownerInventory,
        machines,
        phones: await readTogether(
          ownerInventory.phones
            .filter((phone) => {
              const approvalId = phone.connectionId ?? phone.connection?.connectionId;
              // A phone no approval is made for yet stays for a grant of everything, as its Mac.
              return approvalId
                ? isPhoneDisplayDefinitionId(phone.definitionId) && lends(approvalId)
                : !selected;
            })
            .map(async ({ setup, ...phone }) => {
              if (!selected || setup?.location !== "driver-mac")
                return { ...phone, ...(setup ? { setup } : {}) };
              const deviceId = grantedMacs.size
                ? await platform.store
                    .requireSelfDeviceId(setup.driverRunnerId)
                    .catch((error: unknown) => {
                      if (error instanceof OpensteerError && error.code === "not_found")
                        return null;
                      throw error;
                    })
                : null;
              return { ...phone, ...(deviceId && grantedMacs.has(deviceId) ? { setup } : {}) };
            }),
        ),
      }
    : ownerInventory;
  const setupRequests = selected ? [] : ownerSetupRequests;
  const accessRequests = selected ? [] : ownerAccessRequests;
  const runRequired: { blocked: Blocked; access?: never } = {
    blocked: {
      code: "unavailable",
      message: "Only a running task can operate phones and Mac apps.",
      next: 'Use opensteer_task_send with delivery "queue" to ask a task to do this work.',
    },
  };
  const grants = new Set(accessRequests.map((request) => request.requestedConnectionId));
  // Waiting approvals on a Mac or on a Windows or Linux computer, by the one app each names: a
  // portable app rides in `desktopApp` and is listed by its stored key where a bundle id goes.
  const onMacRequests = setupRequests.flatMap((request) => {
    const identity = request.kind === "app" ? joinDesktopAppIdentity(request) : null;
    return request.definitionId === computerUseDefinitionId && identity
      ? [
          {
            deviceId: request.deviceId,
            access: request.access,
            app: {
              displayName: identity.displayName,
              bundleId: macAppIdentityOf(identity)?.bundleId ?? computerAppIdentityKey(identity),
            },
            key: computerAppIdentityKey(identity),
          },
        ]
      : [];
  });
  // Keep these reads in one group. A nested Promise.all could reject
  // while its other devices still have reads in flight.
  const facts = await readTogether([
    ...[...inventory.machines, ...inventory.phones].map(async ({ deviceId }) => ({
      holders: [
        deviceId,
        await platform.computerAppApprovals.computerAppHolders(deviceId),
      ] as const,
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
                machine.accessPolicy === undefined
                  ? undefined
                  : { accessPolicy: machine.accessPolicy, name: machine.name, removed: false },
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
  const app = (
    machine: (typeof inventory.machines)[number],
    identity: { displayName: string; bundleId: string },
  ) => {
    const key = listingKey(identity.bundleId);
    const approved = machine.apps.find((entry) => listingKey(entry.bundleId) === key);
    const refs = approved ? computerToolRefs(tools, approved.connectionId) : {};
    if (!hasRun) return runRequired;
    const device = refusals.get(machine.deviceId);
    if (device) return { blocked: device };
    return computerAppDiscovery({
      app: identity.displayName,
      computerId: machine.deviceId,
      machine: machineFacts(machine),
      approval: approved ?? null,
      callable: !!refs.observe,
      canAct: input.direct ? approved?.access === "read-write" : !!refs.act,
      pendingOnMac: onMacRequests.some(
        (request) => request.deviceId === machine.deviceId && request.key === key,
      ),
      pendingPersonalGrant: !!approved && grants.has(approved.connectionId),
      heldByAnotherRun: held(machine.deviceId, key),
      connectedAgent,
    });
  };
  const phone = (entry: (typeof inventory.phones)[number]) => {
    const refs = entry.connection ? computerToolRefs(tools, entry.connection.connectionId) : {};
    if (!hasRun) return runRequired;
    const access = phoneDiscovery({
      phone: {
        ...entry,
        definitionId: entry.definitionId === "iphone-screen" ? "iphone-screen" : "android-phone",
        computerId: entry.deviceId,
        computerToolEnabled: enabled,
      },
      connection: entry.connection,
      blockedByOwner: entry.blockedByOwner,
      callable: !!refs.observe,
      canAct: input.direct ? entry.connection?.access === "read-write" : !!refs.act,
      pendingPhoneAccess: setupRequests.some(
        (request) =>
          request.kind === "app" &&
          isPhoneDisplayDefinitionId(request.definitionId) &&
          request.deviceId === entry.deviceId,
      ),
      pendingPersonalGrant: !!entry.connection && grants.has(entry.connection.connectionId),
      heldByAnotherRun: held(
        entry.deviceId,
        computerUseHolderKey({ kind: "display", definitionId: entry.definitionId }),
      ),
      connectedAgent,
    });
    return access;
  };
  return {
    ...inventory,
    /** Whether a selected grant scoped this inventory: it names apps, never a whole Mac. */
    grantScoped: selected !== null,
    tools,
    appEntries: (machine: (typeof inventory.machines)[number]) => [
      ...machine.apps.map((entry) => ({
        id: entry.connectionId,
        name: entry.name,
        bundleId: entry.bundleId,
        ...app(machine, { displayName: entry.name, bundleId: entry.bundleId }),
      })),
      ...onMacRequests
        .filter(
          (request) =>
            request.deviceId === machine.deviceId &&
            !machine.apps.some((entry) => listingKey(entry.bundleId) === request.key),
        )
        .map((request) => ({
          id: null,
          name: request.app.displayName,
          bundleId: request.app.bundleId,
          ...app(machine, request.app),
        })),
    ],
    app,
    phone,
    machine: (machine: (typeof inventory.machines)[number]) =>
      hasRun ? computerMachineProblem(machineFacts(machine)) : runRequired,
  };
}
