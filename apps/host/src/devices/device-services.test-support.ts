import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import type { UserId } from "@opensteer/core";
import type { CallableIntegrationTool, IntegrationPlatformStore } from "@opensteer/database";
import type { ToolCaller } from "../agents/tool-caller.js";
import { AccessRequests } from "./access-requests.js";
import { DeviceService } from "./device-service.js";

type DeviceOptions = ConstructorParameters<typeof DeviceService>[0];

/** Everything the device service takes, as a test builds it. */
export type DeviceServicesTestOptions = Omit<DeviceOptions, "definitions" | "servers" | "store"> & {
  readonly definitions?: DeviceOptions["definitions"];
  readonly store: IntegrationPlatformStore;
};

/** The device service as the Host wires it, with one call path for tests. */
export interface DeviceServicesTestHarness {
  readonly listDiscoveryInventory: DeviceService["listDiscoveryInventory"];
  readonly computerAccess: DeviceService["computerAccess"];
  readonly listCallableTools: DeviceService["listCallableTools"];
  readonly installCatalogDefinition: DeviceService["installDefinition"];
  /** Takes an installation away as the store does, and ends the sessions holding its apps. */
  uninstallIntegration(input: Parameters<IntegrationPlatformStore["uninstall"]>[0]): Promise<void>;
  readonly access: AccessRequests;
  readonly devices: DeviceService;
  readonly store: IntegrationPlatformStore;
  callTool(
    callable: CallableIntegrationTool,
    args: Readonly<Record<string, unknown>>,
    caller: ToolCaller,
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<Client["callTool"]>>>;
  close(): Promise<void>;
}

export function createDeviceServices(
  options: DeviceServicesTestOptions,
): DeviceServicesTestHarness {
  const definitions = options.definitions ?? deviceDefinitions;
  const onSettingsChanged =
    options.onSettingsChanged ??
    (async (_input: { installationId?: string; ownerUserId?: UserId }) => undefined);
  const devices = new DeviceService({
    ...options,
    definitions,
    // No plugin server runs in these tests: a Run's end has no session of one to close.
    servers: { endRun: () => undefined },
    onSettingsChanged,
  });
  const access = new AccessRequests({ definitions, devices, store: options.store });
  return {
    access,
    devices,
    store: options.store,
    listDiscoveryInventory: (input) => devices.listDiscoveryInventory(input),
    computerAccess: (input, run, tools) => devices.computerAccess(input, run, tools),
    listCallableTools: (input) => devices.listCallableTools(input),
    installCatalogDefinition: (input) => devices.installDefinition(input),
    uninstallIntegration: async (input) =>
      devices.endSessionsForRemovedApps((await options.store.uninstall(input)).removedApps),
    callTool: (callable, args, caller, signal) => devices.callTool(callable, args, caller, signal),
    close: () => devices.close(),
  };
}
