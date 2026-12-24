import { DeviceIdSchema, createId, type UserId } from "@opensteer/core";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { DeviceAccessRefusal } from "../administration/device-access.js";
import { devicePolicy, thingSubject } from "../mcp/device-things.test-support.js";
import { gatherComputerAccess } from "./computer-access.js";
import type { DeviceService } from "./device-service.js";
import { deviceAccessBlocked } from "./target-blocked.js";

const deviceId = DeviceIdSchema.parse(createId("runner"));

/** A Mac with Safari allowed, whose device refuses for `reason`, as the Home reads it. */
function platform(reason: DeviceAccessRefusal["reason"], connection: boolean) {
  const refusal = deviceAccessBlocked(
    new DeviceAccessRefusal(reason, deviceId, "apps", "Studio Mac"),
    connection,
  );
  const safari = thingSubject({
    deviceId,
    thing: { bundleId: "com.apple.Safari", displayName: "Safari", teamId: null },
    rule: "allow",
    policy: devicePolicy("ask", reason === "device-access-off"),
  });
  return {
    refusal,
    platform: {
      appResolver: {
        computerUseInventory: async () => ({
          machines: [
            {
              name: "Studio Mac",
              ready: true,
              state: "ready",
              device: safari,
              apps: [
                { id: safari.id, name: "Safari", bundleId: "com.apple.Safari", subject: safari },
              ],
              deviceId,
              definitionId: "macos-app",
            },
          ],
          phones: [],
        }),
        computerAppHolders: () => new Map(),
      },
      requesterGrant: async () => null,
      computerToolEnabled: () => true,
      computerUseVersion: () => 2,
      // The call's own check of the device: what its refusal says, in each caller's words.
      localDeviceAccessBlocked: async () => refusal,
    } as unknown as DeviceService,
  };
}

it.each(["grant", "holders"] as const)(
  "drains sibling reads and preserves the first %s refusal",
  async (source) => {
    const { platform: devices } = platform("device-stopped", true);
    const ownerUserId = createId("user") as UserId;
    const refusal = new Error("Stopped by the person");
    const release = Promise.withResolvers<void>();
    const order: string[] = [];
    const late = async (): Promise<never> => {
      await release.promise;
      order.push("read finished");
      throw new Error("A later device read failed");
    };
    if (source === "grant") {
      vi.spyOn(devices.appResolver, "computerUseInventory").mockImplementation(late);
      vi.spyOn(devices, "requesterGrant").mockRejectedValue(refusal);
    } else {
      const resolver = devices.appResolver;
      const inventory = await resolver.computerUseInventory(ownerUserId);
      const second = {
        ...inventory.machines[0]!,
        deviceId: DeviceIdSchema.parse(createId("runner")),
      };
      vi.spyOn(resolver, "computerUseInventory").mockResolvedValue({
        ...inventory,
        machines: [...inventory.machines, second],
      });
      vi.spyOn(resolver, "computerAppHolders")
        .mockRejectedValueOnce(refusal)
        .mockImplementationOnce(late);
      vi.spyOn(devices, "computerUseVersion").mockRejectedValue(new Error("Version unavailable"));
    }
    const result = gatherComputerAccess(devices, {
      ownerUserId,
      connectionId: "agc_test",
      direct: true,
    }).catch((error: unknown) => {
      order.push("refusal returned");
      return error;
    });
    // Let the rejection propagate through every microtask while the other
    // read is deliberately held. No database timing or sleeps are involved.
    await setImmediate();
    release.resolve();
    expect(await result).toBe(refusal);
    expect(order).toEqual(["read finished", "refusal returned"]);
  },
);

it.each([
  ["device-access-off", true],
  ["device-offline", true],
  ["device-stopped", true],
  ["device-asleep", true],
  ["device-stopped", false],
  ["device-asleep", false],
] as const)(
  "lists a Mac app whose device refuses (%s; connected agent %s) with the words a call to it gets",
  async (reason, connection) => {
    const { platform: source, refusal } = platform(reason, connection);
    const access = await gatherComputerAccess(source, {
      ownerUserId: createId("user") as UserId,
      ...(connection
        ? { connectionId: "agc_test", direct: true as const }
        : { agentBindingId: "run:test", runId: createId("run") as never }),
    } as never);
    const [machine] = access.machines;
    expect(access.appEntries(machine!)).toEqual([
      expect.objectContaining({ bundleId: "com.apple.Safari", blocked: refusal }),
    ]);
  },
);
