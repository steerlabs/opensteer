import { withTimeout } from "@opensteer/shared/withTimeout";
import { createId, DeviceIdSchema, type DeviceDriverIdentity } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { DeviceDriverResolver, deviceDriverRouting } from "./device-drivers.js";

it("fences replacement on the same Runner and retains bindings across transport loss", async () => {
  const deviceId = DeviceIdSchema.parse(createId("device"));
  const runnerId = createId("runner");
  let binding: DeviceDriverIdentity = { deviceId, runnerId, role: "screen", generation: 1 };
  const invalidated: DeviceDriverIdentity[] = [];
  const resolver = new DeviceDriverResolver({
    store: {
      getDevice: async () => ({ id: deviceId, removedAt: null, platform: "ios", kind: "phone" }),
      listDeviceDrivers: async () => [{ ...binding, detachedAt: null }],
    },
    invalidated: (route) => invalidated.push(route),
  });
  await resolver.refresh();
  const old = await resolver.resolve(deviceId, "iphone-screen");
  binding = { ...binding, generation: 2 };
  await resolver.refresh();
  expect(resolver.current(old)).toBe(false);
  expect(invalidated).toEqual([old]);
  expect((await resolver.resolve(deviceId, "iphone-screen")).generation).toBe(2);
  expect(() => resolver.binding(deviceId, "macos-app")).toThrow();
});

describe("Device admissions", () => {
  it("serializes the same Device while other Devices proceed", async () => {
    const resolver = new DeviceDriverResolver({
      store: {
        getDevice: async () => null,
        listDeviceDrivers: async () => [],
      },
    });
    const first = DeviceIdSchema.parse(createId("device"));
    const second = DeviceIdSchema.parse(createId("device"));
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const a = resolver.withAdmission(first, async () => {
      order.push("first");
      await held;
    });
    const b = resolver.withAdmission(first, async () => {
      order.push("queued");
    });
    await resolver.withAdmission(second, async () => {
      order.push("second");
    });
    expect(order).toEqual(["first", "second"]);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(["first", "second", "queued"]);
  });
});

it("retains a detached Device in assignment snapshots until that Device is removed", async () => {
  const deviceId = createId("device");
  const runnerId = createId("runner");
  let removedAt: Date | null = null;
  const resolver = new DeviceDriverResolver({
    store: {
      getDevice: async () => ({ id: deviceId, removedAt, platform: "ios", kind: "phone" }),
      listDeviceDrivers: async (input) =>
        input?.includeDetached
          ? [{ deviceId, runnerId, role: "screen", generation: 1, detachedAt: new Date() }]
          : [],
    },
  });
  await resolver.refresh();
  expect(resolver.bindings()).toEqual([]);
  expect(resolver.retainedScreenDeviceIds(runnerId)).toEqual([deviceId]);
  removedAt = new Date();
  await resolver.refresh();
  expect(resolver.retainedScreenDeviceIds(runnerId)).toEqual([]);
});

it("admits overlapping Device sets in stable order and locks repeated Devices once", async () => {
  const resolver = new DeviceDriverResolver({
    store: { getDevice: async () => null, listDeviceDrivers: async () => [] },
  });
  const first = createId("device"),
    second = createId("device");
  const completed: string[] = [];
  await withTimeout(
    Promise.all([
      resolver.withAdmissions([second, first, second], async () => {
        completed.push("first");
      }),
      resolver.withAdmissions([first, second], async () => {
        completed.push("second");
      }),
    ]),
    1_000,
    { timeoutError: () => new Error("Overlapping Device admissions did not finish") },
  );
  expect(completed).toEqual(["first", "second"]);
});

it("keeps the default active screen Mac sticky across repairs and drops detached Macs when another remains attached", async () => {
  const deviceId = DeviceIdSchema.parse(createId("device"));
  const macA = createId("runner");
  const macB = createId("runner");
  let rows: Array<{
    deviceId: typeof deviceId;
    runnerId: typeof macA;
    role: "screen";
    generation: number;
    detachedAt: Date | null;
  }> = [
    { deviceId, runnerId: macA, role: "screen", generation: 1, detachedAt: null },
    { deviceId, runnerId: macB, role: "screen", generation: 2, detachedAt: null },
  ];
  const resolver = new DeviceDriverResolver({
    store: {
      getDevice: async () => ({ id: deviceId, removedAt: null, platform: "ios", kind: "phone" }),
      listDeviceDrivers: async (input) =>
        input?.includeDetached ? rows : rows.filter((row) => row.detachedAt === null),
    },
  });
  await resolver.refresh();
  // First resolution pins Mac A.
  expect(resolver.activeScreenRunner(deviceId)).toBe(macA);

  // Repairing Mac A bumps its generation past Mac B's; Mac A stays active instead of handing off.
  rows = [
    { deviceId, runnerId: macB, role: "screen", generation: 2, detachedAt: null },
    { deviceId, runnerId: macA, role: "screen", generation: 3, detachedAt: null },
  ];
  await resolver.refresh();
  expect(resolver.activeScreenRunner(deviceId)).toBe(macA);

  // Detaching Mac B while Mac A stays attached drops deviceId from Mac B's retainedDeviceIds
  // and marks it in preserveWifiScreenDeviceIds so Mac B does not disable global phone Wi-Fi.
  rows = [
    { deviceId, runnerId: macB, role: "screen", generation: 4, detachedAt: new Date() },
    { deviceId, runnerId: macA, role: "screen", generation: 3, detachedAt: null },
  ];
  await resolver.refresh();
  expect(resolver.retainedScreenDeviceIds(macB)).toEqual([]);
  expect(resolver.preserveWifiScreenDeviceIds(macB)).toEqual([deviceId]);
  expect(resolver.retainedScreenDeviceIds(macA)).toEqual([deviceId]);
  expect(resolver.preserveWifiScreenDeviceIds(macA)).toEqual([]);
  resolver.close();
});

describe("the one routing rule", () => {
  type Row = DeviceDriverIdentity & { readonly detachedAt: Date | null };
  const resolverFor = (
    rows: readonly Row[],
    device: { readonly platform: string; readonly kind: string },
  ) =>
    new DeviceDriverResolver({
      store: {
        getDevice: async (id) => ({ id, removedAt: null, name: "Pixel", ...device }),
        listDeviceDrivers: async (input) =>
          input?.includeDetached ? rows : rows.filter((row) => row.detachedAt === null),
      },
    });
  const appId = createId("runner");
  const helperId = createId("runner");
  const macId = createId("runner");

  it("names a Runner direct when it speaks for its device, relayed when a Mac drives an iPhone", () => {
    expect(deviceDriverRouting("self", "macos")).toBe("direct");
    expect(deviceDriverRouting("self", "android")).toBe("direct");
    expect(deviceDriverRouting("screen", "android")).toBe("direct");
    expect(deviceDriverRouting("screen", "ios")).toBe("relayed");
  });

  it("drives an Android phone's screen and computer use through its helper, the rest through its app", async () => {
    const phoneId = DeviceIdSchema.parse(createId("device"));
    const resolver = resolverFor(
      [
        { deviceId: phoneId, runnerId: appId, role: "self", generation: 1, detachedAt: null },
        { deviceId: phoneId, runnerId: helperId, role: "screen", generation: 3, detachedAt: null },
      ],
      { platform: "android", kind: "phone" },
    );
    await resolver.refresh();
    const helper: DeviceDriverIdentity = {
      deviceId: phoneId,
      runnerId: helperId,
      role: "screen",
      generation: 3,
    };
    expect(resolver.binding(phoneId, "android-phone")).toEqual(helper);
    expect(resolver.binding(phoneId, "macos-app")).toEqual(helper);
    // Its browser, saved sign-ins and anything else are the Opensteer app's.
    expect(resolver.binding(phoneId)).toMatchObject({ role: "self", runnerId: appId });
    expect(resolver.binding(phoneId, "browser")).toMatchObject({ role: "self", runnerId: appId });
    expect(() => resolver.binding(phoneId, "iphone-screen")).toThrow(
      "This Device has no driver for that capability.",
    );
    expect(resolver.defaultDefinitionId(phoneId)).toBe("android-phone");
    expect(resolver.relayed(helper)).toBe(false);
    expect(resolver.direct(helper)).toBe(true);
    expect(resolver.current(helper)).toBe(true);
    // Both of its Runners speak for the one phone.
    expect(resolver.directDevice(helperId)).toBe(phoneId);
    expect(resolver.directDevice(appId)).toBe(phoneId);
    // Nothing of a Mac's: no relay, no active screen election, nothing to assign or retain.
    expect(resolver.screenBindings(phoneId)).toEqual([]);
    expect(resolver.allScreenBindings()).toEqual([]);
    expect(resolver.activeScreenRunner(phoneId)).toBeUndefined();
    expect(resolver.retainedScreenDeviceIds(helperId)).toEqual([]);
    expect(resolver.preserveWifiScreenDeviceIds(helperId)).toEqual([]);
    expect(resolver.setActiveScreenRunner(phoneId, helperId).changed).toBe(false);
  });

  it("gives an Android phone without its helper no screen: its app serves none", async () => {
    const phoneId = DeviceIdSchema.parse(createId("device"));
    const resolver = resolverFor(
      [
        { deviceId: phoneId, runnerId: appId, role: "self", generation: 1, detachedAt: null },
        {
          deviceId: phoneId,
          runnerId: helperId,
          role: "screen",
          generation: 3,
          detachedAt: new Date(),
        },
      ],
      { platform: "android", kind: "phone" },
    );
    await resolver.refresh();
    expect(() => resolver.binding(phoneId, "android-phone")).toThrow();
    expect(resolver.binding(phoneId)).toMatchObject({ role: "self", runnerId: appId });
    expect(resolver.defaultDefinitionId(phoneId)).toBeUndefined();
    expect(resolver.directDevice(helperId)).toBeUndefined();
  });

  it("serves a phone migrated from its helper under the helper's own id", async () => {
    const phoneId = DeviceIdSchema.parse(helperId);
    const resolver = resolverFor(
      [{ deviceId: phoneId, runnerId: helperId, role: "screen", generation: 1, detachedAt: null }],
      { platform: "android", kind: "phone" },
    );
    await resolver.refresh();
    expect(await resolver.resolve(phoneId, "android-phone")).toMatchObject({
      role: "screen",
      runnerId: helperId,
    });
    expect(resolver.binding(phoneId)).toMatchObject({ role: "screen", runnerId: helperId });
    expect(resolver.directDevice(helperId)).toBe(phoneId);
  });

  it("relays an iPhone's screen through its Mac, its app serving the rest", async () => {
    const phoneId = DeviceIdSchema.parse(createId("device"));
    const resolver = resolverFor(
      [
        { deviceId: phoneId, runnerId: appId, role: "self", generation: 1, detachedAt: null },
        { deviceId: phoneId, runnerId: macId, role: "screen", generation: 2, detachedAt: null },
      ],
      { platform: "ios", kind: "phone" },
    );
    await resolver.refresh();
    const mac = resolver.binding(phoneId, "iphone-screen");
    expect(mac).toMatchObject({ role: "screen", runnerId: macId });
    expect(resolver.relayed(mac)).toBe(true);
    expect(resolver.binding(phoneId)).toMatchObject({ role: "self", runnerId: appId });
    expect(resolver.binding(phoneId, "apple-calendar")).toMatchObject({ runnerId: appId });
    expect(resolver.binding(phoneId, "macos-app")).toMatchObject({ role: "self", runnerId: appId });
    expect(() => resolver.binding(phoneId, "android-phone")).toThrow();
    expect(resolver.defaultDefinitionId(phoneId)).toBe("iphone-screen");
    expect(resolver.directDevice(macId)).toBeUndefined();
    expect(resolver.directDevice(appId)).toBe(phoneId);
    expect(resolver.screenBindings(phoneId)).toEqual([mac]);
    expect(resolver.activeScreenRunner(phoneId)).toBe(macId);
  });
});
