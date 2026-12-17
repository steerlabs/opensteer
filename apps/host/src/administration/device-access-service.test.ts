import {
  createId,
  type DeviceId,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { DeviceAccessService } from "./device-access-service.js";

const deviceId = createId("device") as DeviceId;
const appRunner = createId("runner") as RunnerId;

function service(options: {
  readonly self: RunnerId | null;
  readonly connected: readonly RunnerId[];
  readonly deviceOnline?: (id: DeviceId, capability: string) => boolean;
}) {
  const online: boolean[] = [];
  const access = new DeviceAccessService({
    store: {
      getDeviceSelfRunnerId: async () => options.self,
      requests: {
        createDeviceAccessRequest: async (_input: unknown, isOnline: () => boolean) => {
          online.push(isOnline());
          return { replayed: false, request: { id: "req_1", status: "pending" } };
        },
      },
    } as never,
    runners: { isRunnerConnected: (runnerId) => options.connected.includes(runnerId) },
    ...(options.deviceOnline ? { deviceOnline: options.deviceOnline } : {}),
  });
  const request = () =>
    access.request({
      callId: "call_1",
      machineId: deviceId,
      access: "apps",
      reason: "Open the calendar",
      claims: { threadId: createId("thread") as ThreadId, requestedBy: createId("user") as UserId },
    } as never);
  return { online, request };
}

describe("DeviceAccessService online check", () => {
  it("is online when the phone's screen serves apps while its own app is away", async () => {
    const away = service({ self: appRunner, connected: [], deviceOnline: () => true });
    await away.request();
    expect(away.online).toEqual([true]);
  });

  it("is online when the device's own app is connected, whatever its screen", async () => {
    const app = service({ self: appRunner, connected: [appRunner], deviceOnline: () => false });
    await app.request();
    expect(app.online).toEqual([true]);
  });

  it("is offline when neither the app nor a screen can serve", async () => {
    const neither = service({ self: appRunner, connected: [], deviceOnline: () => false });
    await neither.request();
    expect(neither.online).toEqual([false]);

    const screenless = service({ self: null, connected: [] });
    await screenless.request();
    expect(screenless.online).toEqual([false]);
  });
});
