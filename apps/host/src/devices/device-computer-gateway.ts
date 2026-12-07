import type { KnownDevice } from "../administration/device-access.js";
import type { ComputerInventoryAuthority } from "../computer-use/computer-use-service.js";
import {
  DeviceIdSchema,
  androidPhoneDefinitionId,
  type DeviceId,
  type PhoneDisplayDefinitionId,
  type UserId,
} from "@opensteer/core";
import type { ComputerAppHub } from "../computer-apps/computer-app-hub.js";
import {
  type ComputerUseService,
  type ComputerUseMachineOption,
  type ComputerUseHolding,
  type ComputerUseScope,
  type ComputerUseDispatchResult,
} from "../computer-use/computer-use-service.js";
import {
  ComputerUseInstalledAppsParamsSchema,
  PhoneDisplayInstalledAppsParamsSchema,
  type PhoneDisplayObservation,
  type PhoneDisplayInstalledAppsParams,
  type PhoneDisplayInstalledAppsResult,
  type ComputerUseInstalledAppsParams,
  type ComputerUseInstalledAppsResultSchema,
  type DeviceAvailability,
  type PhoneDisplayView,
} from "@opensteer/protocol";
import type { IntegrationAccess } from "@opensteer/integration-core";
import type { z } from "zod";

export interface DeviceComputerOption extends Omit<
  ComputerUseMachineOption,
  "runnerId" | "definitionId"
> {
  readonly deviceId: DeviceId;
  readonly definitionId: "macos-app" | PhoneDisplayDefinitionId;
  readonly availability?: DeviceAvailability;
  readonly setup?: PhoneDisplayView["setup"];
}
export type DeviceComputerScope =
  | Exclude<ComputerUseScope, { kind: "display" }>
  | { readonly kind: "display"; readonly definitionId: PhoneDisplayDefinitionId };
export type DeviceComputerTarget = DeviceComputerScope & { readonly access: IntegrationAccess };
export type DeviceComputerResult =
  | Exclude<ComputerUseDispatchResult, { kind: "display" }>
  | (Omit<Extract<ComputerUseDispatchResult, { kind: "display" }>, "observation"> & {
      readonly observation: PhoneDisplayObservation | null;
    });
type Dispatch = Omit<Awaited<ReturnType<ComputerUseService["sendObserve"]>>, "settle"> & {
  settle(): Promise<DeviceComputerResult>;
};

export interface DeviceComputerUseGateway extends Pick<
  ComputerUseService,
  "stop" | "threadTitle" | "release"
> {
  eligibleInventory(owner: UserId): Promise<{
    readonly machines: readonly DeviceComputerOption[];
    readonly phones: readonly DeviceComputerOption[];
  }>;
  eligibleMachines(
    owner: UserId,
    definition: "macos-app" | PhoneDisplayDefinitionId,
  ): Promise<readonly DeviceComputerOption[]>;
  resolveApp(
    input: Omit<Parameters<ComputerUseService["resolveApp"]>[0], "runnerId"> & {
      readonly deviceId: DeviceId;
    },
  ): ReturnType<ComputerUseService["resolveApp"]>;
  installedApps(
    deviceId: DeviceId,
    owner: UserId,
    params: ComputerUseInstalledAppsParams,
    definition?: undefined,
    authority?: ComputerInventoryAuthority,
  ): Promise<z.infer<typeof ComputerUseInstalledAppsResultSchema>>;
  installedApps(
    deviceId: DeviceId,
    owner: UserId,
    params: PhoneDisplayInstalledAppsParams,
    definition: PhoneDisplayDefinitionId,
    authority?: ComputerInventoryAuthority,
  ): Promise<PhoneDisplayInstalledAppsResult>;
  holders(deviceId: DeviceId): Promise<ReturnType<ComputerUseService["holders"]>>;
  closeForConnection(deviceId: DeviceId, holding: ComputerUseHolding): Promise<void>;
  prepare(
    machine: {
      readonly deviceId: DeviceId;
      readonly deviceName: string;
      readonly ownerUserId: UserId;
    },
    context: Parameters<ComputerUseService["prepare"]>[1],
  ): ReturnType<ComputerUseService["prepare"]>;
  failoverPhoneScreen?(
    deviceId: DeviceId,
    options?: Parameters<ComputerUseService["failoverPhoneScreen"]>[1],
  ): Promise<boolean>;
  releaseSession(
    context: Parameters<ComputerUseService["releaseSession"]>[0],
    deviceId: DeviceId,
  ): Promise<boolean>;
  sendObserve(
    lease: Parameters<ComputerUseService["sendObserve"]>[0],
    target: DeviceComputerTarget,
    ...rest: Parameters<ComputerUseService["sendObserve"]> extends [unknown, unknown, ...infer Rest]
      ? Rest
      : never
  ): Promise<Dispatch>;
  sendAct(
    lease: Parameters<ComputerUseService["sendAct"]>[0],
    target: DeviceComputerTarget,
    ...rest: Parameters<ComputerUseService["sendAct"]> extends [unknown, unknown, ...infer Rest]
      ? Rest
      : never
  ): Promise<Dispatch>;
  sendWindowOperation(
    lease: Parameters<ComputerUseService["sendWindowOperation"]>[0],
    target: DeviceComputerTarget,
    ...rest: Parameters<ComputerUseService["sendWindowOperation"]> extends [
      unknown,
      unknown,
      ...infer Rest,
    ]
      ? Rest
      : never
  ): Promise<Dispatch>;
}
export interface DeviceComputerAppsPort {
  availability?(deviceId: DeviceId): Promise<DeviceAvailability | null>;
  withAdmissions<T>(deviceIds: readonly DeviceId[], action: () => Promise<T>): Promise<T>;
  withAdmission<T>(deviceId: DeviceId, action: () => Promise<T>): Promise<T>;
  appStatus(
    deviceId: DeviceId,
    definitionId: string,
  ): Promise<ReturnType<ComputerAppHub["appStatus"]>>;
  attached(deviceId: DeviceId, definitionId?: string): Promise<boolean>;
  reportsApp(
    deviceId: DeviceId,
    definitionId: string,
  ): Promise<ReturnType<ComputerAppHub["reportsApp"]>>;
  compatibilityReason(deviceId: DeviceId, definitionId?: string): Promise<string | null>;
  requireAgentAccess(
    deviceId: DeviceId,
    known?: KnownDevice,
    definitionId?: string,
  ): Promise<void>;
  agentSessionGuardsSupported(deviceId: DeviceId): Promise<boolean>;
  refuseOutdatedForAgentSession(deviceId: DeviceId, doing: string): Promise<string>;
}
export type ComputerUseGateway = Pick<
  ComputerUseService,
  | "closeForConnection"
  | "eligibleMachines"
  | "eligibleInventory"
  | "holders"
  | "installedApps"
  | "resolveApp"
  | "stop"
  | "threadTitle"
  | "prepare"
  | "release"
  | "releaseSession"
  | "sendAct"
  | "sendObserve"
  | "sendWindowOperation"
> &
  Partial<Pick<ComputerUseService, "failoverPhoneScreen">>;
export function deviceComputerApps(
  hub: Pick<
    ComputerAppHub,
    | "withDeviceAdmission"
    | "withDeviceAdmissions"
    | "appStatus"
    | "attached"
    | "reportsApp"
    | "compatibilityReason"
    | "requireDeviceAgentAccess"
    | "deviceStatus"
    | "agentSessionGuardsSupported"
    | "refuseOutdatedForAgentSession"
  >,
): DeviceComputerAppsPort {
  return {
    availability: async (id) => hub.deviceStatus(id)?.availability ?? null,
    withAdmission: (id, action) => hub.withDeviceAdmission(id, action),
    withAdmissions: (ids, action) => hub.withDeviceAdmissions(ids, action),
    appStatus: async (id, definition) => hub.appStatus(id, definition),
    attached: async (id, definition) => hub.attached(id, definition),
    reportsApp: async (id, definition) => hub.reportsApp(id, definition),
    compatibilityReason: async (id, definition) => hub.compatibilityReason(id, definition),
    requireAgentAccess: async (id, known, definition) =>
      hub.requireDeviceAgentAccess(id, known, definition),
    agentSessionGuardsSupported: async (id) => hub.agentSessionGuardsSupported(id),
    refuseOutdatedForAgentSession: (id, doing) => hub.refuseOutdatedForAgentSession(id, doing),
  };
}

export function deviceComputerUse(service: ComputerUseGateway): DeviceComputerUseGateway {
  const inventory = async (owner: UserId) => {
    const result = await service.eligibleInventory(owner);
    const project = (
      rows: readonly ComputerUseMachineOption[],
      definitionId: DeviceComputerOption["definitionId"],
    ) =>
      Promise.all(
        rows.map(async ({ runnerId, ...row }) => ({
          ...row,
          deviceId: DeviceIdSchema.parse(row.deviceId ?? runnerId),
          definitionId: row.definitionId ?? definitionId,
        })),
      );
    return {
      machines: await project(result.machines, "macos-app"),
      phones: await project(result.phones, androidPhoneDefinitionId),
    };
  };
  async function installedApps(
    id: DeviceId,
    owner: UserId,
    params: ComputerUseInstalledAppsParams,
    definition?: undefined,
    authority?: ComputerInventoryAuthority,
  ): Promise<z.infer<typeof ComputerUseInstalledAppsResultSchema>>;
  async function installedApps(
    id: DeviceId,
    owner: UserId,
    params: PhoneDisplayInstalledAppsParams,
    definition: PhoneDisplayDefinitionId,
    authority?: ComputerInventoryAuthority,
  ): Promise<PhoneDisplayInstalledAppsResult>;
  async function installedApps(
    id: DeviceId,
    owner: UserId,
    params: ComputerUseInstalledAppsParams | PhoneDisplayInstalledAppsParams,
    definition?: PhoneDisplayDefinitionId,
    authority?: ComputerInventoryAuthority,
  ): Promise<
    z.infer<typeof ComputerUseInstalledAppsResultSchema> | PhoneDisplayInstalledAppsResult
  > {
    return definition
      ? service.installedApps(
          id,
          owner,
          PhoneDisplayInstalledAppsParamsSchema.parse(params),
          definition,
          authority,
        )
      : service.installedApps(
          id,
          owner,
          ComputerUseInstalledAppsParamsSchema.parse(params),
          undefined,
          authority,
        );
  }

  return {
    eligibleInventory: inventory,
    eligibleMachines: async (owner, definition) => {
      const rows = await inventory(owner);
      return (definition === "macos-app" ? rows.machines : rows.phones).filter(
        (row) => row.definitionId === definition,
      );
    },
    resolveApp: async ({ deviceId, ...input }) => service.resolveApp({ ...input, deviceId }),
    installedApps,
    holders: async (id) => service.holders(id),
    closeForConnection: async (id, holding) => service.closeForConnection(id, holding),
    stop: (id, owner) => service.stop(id, owner),
    threadTitle: (id, owner) => service.threadTitle(id, owner),
    prepare: async ({ deviceId, deviceName, ...machine }, context) =>
      service.prepare(
        {
          ...machine,
          deviceId,
          deviceName,
        },
        context,
      ),
    ...(service.failoverPhoneScreen
      ? { failoverPhoneScreen: (id, options) => service.failoverPhoneScreen!(id, options) }
      : {}),
    release: (lease) => service.release(lease),
    releaseSession: async (context, id) => service.releaseSession(context, id),
    sendObserve: (lease, value, ...rest) => service.sendObserve(lease, value, ...rest),
    sendAct: (lease, value, ...rest) => service.sendAct(lease, value, ...rest),
    sendWindowOperation: (lease, value, ...rest) =>
      service.sendWindowOperation(lease, value, ...rest),
  };
}
