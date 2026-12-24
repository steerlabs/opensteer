import type { Kysely } from "kysely";
import type { DatabaseSchema } from "@opensteer/database";
import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import { DeviceService } from "./device-service.js";

type DeviceOptions = ConstructorParameters<typeof DeviceService>[0];

/** Everything the device service takes, as a test builds it. */
export type DeviceServicesTestOptions = Omit<DeviceOptions, "definitions" | "servers"> & {
  readonly definitions?: DeviceOptions["definitions"];
  readonly database: Kysely<DatabaseSchema>;
};

/** The device service as the Host wires it, for tests. */
export interface DeviceServicesTestHarness {
  readonly devices: DeviceService;
  readonly database: Kysely<DatabaseSchema>;
  close(): Promise<void>;
}

export function createDeviceServices(
  options: DeviceServicesTestOptions,
): DeviceServicesTestHarness {
  const devices = new DeviceService({
    ...options,
    definitions: options.definitions ?? deviceDefinitions,
    // No plugin server runs in these tests: a Run's end has no session of one to close.
    servers: { endRun: () => undefined },
  });
  return { devices, database: options.database, close: () => devices.close() };
}
