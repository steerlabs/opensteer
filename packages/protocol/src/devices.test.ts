import { createId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  deviceKind,
  DeviceCapabilityReasonSchema,
  normalizeDeviceCapabilityReason,
  PhoneDisplayViewSchema,
  PhoneDisplayNavigationButtonsSchema,
} from "./devices.js";
import { hostApi } from "./host-api.js";
import {
  DeviceMachineSummarySchema,
  MachineSummarySchema,
  RemovedDeviceSummarySchema,
} from "./machines.js";

const ready = { state: "ready", reason: null };
const phone = {
  definitionId: "iphone-screen",
  driver: {
    runnerId: createId("runner"),
    runnerName: "Mac",
    role: "screen",
    generation: 1,
    attached: true,
  },
  control: { state: "disabled", reason: { kind: "access-off" } },
  view: ready,
  input: ready,
  navigationButtons: [{ id: "home", label: "Home" }],
  actions: ["navigate"],
  wake: false,
  lock: null,
  setup: { location: "driver-mac", driverRunnerId: createId("runner"), driverRunnerName: "Mac" },
};
describe("Device projection and commands", () => {
  it("keeps independent agent and owner availability with conservative unknown reasons", () => {
    expect(PhoneDisplayViewSchema.parse(phone)).toMatchObject({
      control: { state: "disabled" },
      view: ready,
    });
    expect(
      PhoneDisplayViewSchema.parse({
        ...phone,
        control: { state: "future", reason: { kind: "future" } },
      }).control,
    ).toEqual({ state: "unavailable", reason: { kind: "runtime-failed" } });
    const buttons = [{ id: "home", label: "Home", futureField: true }];
    expect(
      PhoneDisplayViewSchema.parse({ ...phone, navigationButtons: buttons }).navigationButtons,
    ).toEqual(phone.navigationButtons);
    expect(PhoneDisplayNavigationButtonsSchema.safeParse(buttons).success).toBe(false);
    expect(DeviceCapabilityReasonSchema.safeParse({ kind: "future" }).success).toBe(false);
    expect(normalizeDeviceCapabilityReason({ kind: "future" })).toEqual({ kind: "runtime-failed" });
  });
  it("accepts legacy machine rows and screen-only Devices without a Runner grant", () => {
    const legacy = {
      id: createId("runner"),
      kind: "phone",
      apps: null,
      access: null,
      computerUse: null,
      detail: null,
      device: { platform: "ios", form: "phone" },
      enrollmentId: null,
      expiresAt: null,
      fullDiskAccess: null,
      lastSeenAt: null,
      runtimeVersion: null,
      allowedModules: ["integrations"],
      modules: {},
      name: "Phone",
      ownership: "mine",
      revocable: true,
      status: "offline",
    };
    expect(MachineSummarySchema.parse(legacy)).toStrictEqual(legacy);
    const device = {
      ...legacy,
      id: createId("device"),
      allowedModules: [],
      selfRunnerId: null,
      drivers: [phone.driver],
      capabilities: [
        {
          id: "apps",
          name: "Screen",
          allowed: false,
          revocable: false,
          state: "disabled" as const,
          reason: { kind: "access-off" as const },
        },
      ],
      phoneDisplay: phone,
    };
    expect(DeviceMachineSummarySchema.parse(device)).toEqual(device);
    expect(DeviceMachineSummarySchema.safeParse({ ...device, id: "not-a-device" }).success).toBe(
      false,
    );
  });
  it("leaves removed device history unchanged", () => {
    const device = {
      id: createId("device"),
      name: "Cloud Computer",
      runnerId: createId("runner"),
      environmentIds: [createId("environment")],
      removedAt: "2026-12-01T00:00:00.000Z",
    };
    expect(RemovedDeviceSummarySchema.parse(device)).toStrictEqual(device);
  });

  it("declares attach/detach CAS commands without hardware identity", () => {
    const dispatch = hostApi["commands.dispatch"];
    const command = {
      type: "iphone.screen.attach",
      idempotencyKey: "attach-1",
      driverRunnerId: createId("runner"),
      target: { kind: "new", name: "iPhone" },
    };
    expect(dispatch.payload.parse(command)).toEqual(command);
    const deviceId = createId("device");
    expect(
      dispatch.payload.parse({
        ...command,
        target: { kind: "existing", deviceId, expectedGeneration: 3 },
      }),
    ).toMatchObject({ target: { deviceId, expectedGeneration: 3 } });
    // From an iPhone's own page: the screen joins the phone's own row.
    expect(
      dispatch.payload.parse({ ...command, target: { kind: "phone", deviceId } }),
    ).toMatchObject({ target: { kind: "phone", deviceId } });
    for (const target of [
      { kind: "phone" },
      { kind: "existing", deviceId },
      { kind: "new", name: "Phone", udid: "forbidden" },
      { kind: "existing", deviceId, expectedGeneration: 0 },
    ])
      expect(dispatch.payload.safeParse({ ...command, target }).success).toBe(false);
    const detach = {
      type: "iphone.screen.detach",
      idempotencyKey: "detach-1",
      deviceId,
      expectedGeneration: 3,
    };
    expect(dispatch.payload.parse(detach)).toEqual(detach);
    expect(
      dispatch.success.parse({ type: "iphone.screen.detach", deviceId, generation: 4 }),
    ).toEqual({ type: "iphone.screen.detach", deviceId, generation: 4 });
    for (const type of ["machine.rename", "machine.revoke"])
      expect(
        dispatch.payload.safeParse({
          type,
          machineId: deviceId,
          idempotencyKey: "edit-1",
          ...(type === "machine.rename" ? { name: "Phone" } : {}),
        }).success,
      ).toBe(true);
  });
});

describe("deviceKind", () => {
  const phoneGrant = ["browser", "integrations"] as const;
  it("names the iPhone app's own device a phone, whatever its grant", () => {
    for (const allowedModules of [phoneGrant, ["integrations"] as const])
      expect(
        deviceKind({
          main: false,
          allowedModules,
          device: { form: "phone", platform: "ios" },
        }),
      ).toBe("phone");
  });
  it("keeps every other kind as the device reports it", () => {
    const kind = (device: Parameters<typeof deviceKind>[0]["device"], main = false) =>
      deviceKind({ main, allowedModules: phoneGrant, device });
    expect(kind({ form: "laptop", platform: "macos", app: "opensteer" }, true)).toBe("home");
    // An Android phone is a phone, whether the app or the screen helper reports it.
    expect(kind({ form: "phone", platform: "android" })).toBe("phone");
    expect(
      deviceKind({
        main: false,
        allowedModules: ["agents"],
        device: { form: "phone", platform: "android" },
      }),
    ).toBe("unknown");
    expect(kind({ form: "phone", platform: "android", app: "opensteer" })).toBe("phone");
    expect(kind({ form: "laptop", platform: "macos", app: "opensteer" })).toBe("computer");
    expect(kind({ form: "server", platform: "linux" })).toBe("server");
    expect(kind({ form: null, platform: "linux" })).toBe("unknown");
    expect(kind(null)).toBe("unknown");
  });
});
