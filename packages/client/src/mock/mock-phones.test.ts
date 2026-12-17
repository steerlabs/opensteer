import { DeviceIdSchema, RunnerIdSchema } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { isPhoneMachine } from "../computers/devices-screen.js";
import { mockDeviceMachine } from "./mock-device-machine.js";
import {
  hasAndroidScreen,
  phoneHasApp,
  phoneScreenAccess,
  phoneScreenKeeps,
  phoneScreenStatus,
  screenControlAttached,
} from "../integrations/phone-screen.js";
import { MockHostClient } from "./mock-host-client.js";
import { mockGalaxyRunnerId, mockLabPixelDeviceId, mockPixelAppRunnerId } from "./mock-phones.js";
import { mockAgentPhoneRunnerId } from "./mock-integration-fixtures.js";
import { mockIphoneRunnerId } from "./mock-places.js";

const unified = () => {
  const client = new MockHostClient({ latencyMs: 0, iphoneScreen: "ready" });
  client.seedUnifiedPhones();
  return client;
};
const row = (client: MockHostClient, id: string) =>
  client.getSnapshot().machines.find((machine) => machine.id === id);

describe("unified phones in the preview", () => {
  it("lists one row per phone, with its app, its screen, or both", () => {
    const client = unified();
    try {
      const phones = client
        .getSnapshot()
        .machines.filter((machine) => isPhoneMachine(mockDeviceMachine(machine)));
      expect(
        phones.map((machine) => {
          const phone = mockDeviceMachine(machine);
          return [
            phone.name,
            phoneHasApp(phone),
            phone.phoneDisplay?.setup.location ?? null,
            phone.capabilities?.find(({ id }) => id === "apps")?.level ?? null,
          ];
        }),
      ).toEqual(
        expect.arrayContaining([
          ["Pixel 7", true, "android-usb", "read-write"],
          ["Sam’s Galaxy", true, null, null],
          ["Lab Pixel", false, "android-usb", "read"],
          ["Alex's iPhone", true, "driver-mac", "read-write"],
        ]),
      );
      expect(phones.filter(({ name }) => name === "Pixel 7")).toHaveLength(1);
    } finally {
      client.dispose();
    }
  });

  it("joins screen control to the phone it names, and turns it off without the app", async () => {
    const client = unified();
    try {
      const minted = await client.dispatch({
        type: "runner.enrollment.createPhone",
        name: "Sam’s Galaxy",
        idempotencyKey: crypto.randomUUID(),
        screen: {
          target: { kind: "phone", deviceId: DeviceIdSchema.parse(mockGalaxyRunnerId) },
          access: "read-write",
        },
      });
      if (minted.type !== "runner.enrollment.createPhone") throw new Error("Expected enrollment");
      // Nothing waits on the Devices page for screen control.
      expect(row(client, minted.enrollmentId)).toBeUndefined();

      const helper = RunnerIdSchema.parse(`rnr_${crypto.randomUUID()}`);
      const attached = await client.dispatch({
        type: "phone.screen.attach",
        idempotencyKey: crypto.randomUUID(),
        runnerId: helper,
        target: { kind: "phone", deviceId: DeviceIdSchema.parse(mockGalaxyRunnerId) },
        access: "read-write",
      });
      expect(attached).toEqual({ type: "phone.screen.attach", deviceId: mockGalaxyRunnerId });
      const galaxy = mockDeviceMachine(row(client, mockGalaxyRunnerId)!);
      expect(galaxy.drivers?.map(({ role }) => role)).toEqual(["self", "screen"]);
      expect(galaxy.access?.policy).toMatchObject({ use: true, apps: true });
      expect(galaxy.phoneDisplay?.control.state).toBe("ready");

      await client.dispatch({
        type: "phone.screen.detach",
        idempotencyKey: crypto.randomUUID(),
        deviceId: DeviceIdSchema.parse(mockGalaxyRunnerId),
      });
      const after = mockDeviceMachine(row(client, mockGalaxyRunnerId)!);
      expect(hasAndroidScreen(after)).toBe(false);
      expect(after.drivers?.map(({ role }) => role)).toEqual(["self"]);
      expect(after.capabilities?.map(({ id }) => id)).toEqual(["browser"]);
    } finally {
      client.dispose();
    }
  });

  it("turns an iPhone's screen control off on every Mac, keeping its app, removing its approval", async () => {
    const client = unified();
    try {
      const iphone = row(client, mockIphoneRunnerId)!;
      const macB = client
        .getSnapshot()
        .machines.find(
          (machine) =>
            machine.id !== iphone.phoneDisplay!.driver!.runnerId &&
            machine.device?.platform === "macos" &&
            machine.allowedModules.includes("integrations") &&
            machine.status === "online",
        )!;
      await client.attachIphoneScreen({
        driverRunnerId: RunnerIdSchema.parse(macB.id),
        target: {
          kind: "existing",
          deviceId: DeviceIdSchema.parse(iphone.id),
          expectedGeneration: iphone.phoneDisplay!.driver!.generation,
        },
      });
      expect(
        row(client, mockIphoneRunnerId)!.phoneDisplay?.drivers?.filter((d) => d.attached),
      ).toHaveLength(2);

      await client.dispatch({
        type: "phone.screen.detach",
        idempotencyKey: crypto.randomUUID(),
        deviceId: DeviceIdSchema.parse(mockIphoneRunnerId),
      });
      const after = mockDeviceMachine(row(client, mockIphoneRunnerId)!);
      expect(screenControlAttached(after)).toBe(false);
      expect(after.phoneDisplay?.drivers?.some(({ attached }) => attached)).toBe(false);
      expect(phoneHasApp(after)).toBe(true);
      expect(after.status).toBe(iphone.status);
      // As on the Home: setting it up again asks what agents may do.
      expect(phoneScreenAccess(after)).toBeNull();
      expect(phoneScreenStatus(after)).toMatchObject({ label: "Off", needsSetup: true });
      expect(phoneScreenKeeps(after)).toBe("It keeps its name and tab.");
    } finally {
      client.dispose();
    }
  });

  it("removes a phone of only its screen instead of turning screen control off", async () => {
    const client = unified();
    try {
      await expect(
        client.dispatch({
          type: "phone.screen.detach",
          idempotencyKey: crypto.randomUUID(),
          deviceId: mockLabPixelDeviceId,
        }),
      ).rejects.toThrow("Remove the phone instead.");
      await expect(
        client.dispatch({
          type: "runner.enrollment.createPhone",
          name: "Alex's iPhone",
          idempotencyKey: crypto.randomUUID(),
          screen: {
            target: { kind: "phone", deviceId: DeviceIdSchema.parse(mockIphoneRunnerId) },
            access: "read-write",
          },
        }),
      ).rejects.toThrow("Phone not found.");
    } finally {
      client.dispose();
    }
  });

  it("adds a new phone when screen control is set up on one Opensteer has never seen", async () => {
    const client = unified();
    try {
      const minted = await client.dispatch({
        type: "runner.enrollment.createPhone",
        name: "Pixel 8",
        idempotencyKey: crypto.randomUUID(),
        screen: { target: { kind: "new" }, access: "read" },
      });
      if (minted.type !== "runner.enrollment.createPhone") throw new Error("Expected enrollment");
      const attached = await client.dispatch({
        type: "phone.screen.attach",
        idempotencyKey: crypto.randomUUID(),
        runnerId: RunnerIdSchema.parse(`rnr_${crypto.randomUUID()}`),
        target: { kind: "new" },
        access: "read",
      });
      if (attached.type !== "phone.screen.attach") throw new Error("Expected attach");
      const phone = mockDeviceMachine(row(client, attached.deviceId)!);
      expect(phoneHasApp(phone)).toBe(false);
      expect(phone.capabilities?.find(({ id }) => id === "apps")?.level).toBe("read");
      expect(phone.phoneDisplay?.input.state).toBe("disabled");
    } finally {
      client.dispose();
    }
  });

  it("sets an iPhone's screen access in the same step as the attach", async () => {
    const client = new MockHostClient({ latencyMs: 0, iphoneScreen: "ready" });
    try {
      const driver = client
        .getSnapshot()
        .machines.find((machine) => machine.phoneDisplay?.definitionId === "iphone-screen")!
        .phoneDisplay!.driver!;
      const added = await client.attachIphoneScreen({
        driverRunnerId: driver.runnerId,
        target: { kind: "new", name: "Second iPhone" },
        screen: { access: "read-write" },
      });
      const phone = mockDeviceMachine(row(client, added.deviceId)!);
      expect(phone.access?.policy).toMatchObject({ use: true, apps: true });
      expect(phone.capabilities?.find(({ id }) => id === "apps")).toMatchObject({
        allowed: true,
        level: "read-write",
      });
    } finally {
      client.dispose();
    }
  });

  it("announces a phone that signs in, with agents off until the person turns them on", () => {
    const client = unified();
    try {
      const deviceId = client.mockPhoneSignIn({ name: "Kim’s Pixel", platform: "android" });
      const phone = mockDeviceMachine(row(client, deviceId)!);
      expect(phoneHasApp(phone)).toBe(true);
      expect(phone.access?.policy.use).toBe(false);
      expect(client.getSnapshot().deviceConnectedNotices).toContainEqual(
        expect.objectContaining({ deviceId, name: "Kim’s Pixel" }),
      );
    } finally {
      client.dispose();
    }
  });

  it("signs the app out and keeps a phone whose screen control stays; removes any other", async () => {
    const client = unified();
    try {
      await client.mockPhoneLeave(mockPixelAppRunnerId);
      const pixel = mockDeviceMachine(row(client, mockAgentPhoneRunnerId)!);
      expect(phoneHasApp(pixel)).toBe(false);
      expect(pixel.phoneDisplay?.setup.location).toBe("android-usb");
      expect(pixel.capabilities?.find(({ id }) => id === "apps")?.level).toBe("read-write");

      await client.mockPhoneLeave(mockGalaxyRunnerId);
      expect(row(client, mockGalaxyRunnerId)).toBeUndefined();
    } finally {
      client.dispose();
    }
  });
});
