import { describe, expect, it } from "vitest";
import { DeviceIdSchema } from "./devices.js";
import {
  osPermissionNeed,
  needPermission,
  DeviceNeedSchema,
  deviceNeedsKey,
  type DevicePermissionsMap,
  DeviceFactsSchema,
  areAllDeviceNeedsMet,
  deviceFactsChanged,
  devicePermissionsOff,
  emptyDeviceFacts,
  fullDiskAccessOf,
  hasReportedDeviceFacts,
  isDeviceNeedMet,
  mergeDeviceFacts,
  type DeviceFacts,
  type DeviceNeed,
  type DevicePermissionKey,
} from "./device-facts.js";
import { createId } from "./ids.js";

describe("device-facts", () => {
  const deviceId = DeviceIdSchema.parse(createId("device"));

  it("merges permission maps cleanly and detects real changes ignoring reportedAt", () => {
    const initial = DeviceFactsSchema.parse({
      permissions: { accessibility: "denied", "full-disk-access": "granted" },
      power: "awake",
      reportedAt: "2026-12-01T10:00:00.000Z",
    });
    const sameTimestampOnly = mergeDeviceFacts(initial, {
      permissions: { accessibility: "denied" },
      reportedAt: "2026-12-01T10:05:00.000Z",
    });
    expect(deviceFactsChanged(initial, sameTimestampOnly)).toBe(false);

    const granted = mergeDeviceFacts(initial, {
      permissions: { accessibility: "granted" },
      reportedAt: "2026-12-01T10:06:00.000Z",
    });
    expect(granted.permissions["full-disk-access"]).toBe("granted");
    expect(granted.permissions.accessibility).toBe("granted");
    expect(deviceFactsChanged(initial, granted)).toBe(true);
  });

  it("evaluates every DeviceNeed kind accurately", () => {
    const needs: DeviceNeed[] = [
      { kind: "awake", deviceId, deviceName: "Alex's MacBook Pro", settledOn: "device" },
      {
        kind: "switch",
        deviceId,
        deviceName: "Alex's MacBook Pro",
        capability: "apps",
        settledOn: "any-client",
      },
      {
        kind: "app-approval",
        deviceId,
        deviceName: "Alex's MacBook Pro",
        appName: "Numbers",
        bundleId: "com.apple.iWork.Numbers",
        offerAlwaysAllow: true,
        settledOn: "device",
      },
      {
        kind: "os-permission",
        deviceId,
        deviceName: "Alex's MacBook Pro",
        permission: "accessibility",
        state: "denied",
        settledOn: "device",
      },
    ];

    const asleepState = {
      deviceId,
      online: false,
      asleep: true,
      switches: { browser: true, apps: false, files: true },
      facts: { permissions: { accessibility: "denied" as const } },
      appApprovalMode: "ask" as const,
      approvedBundleIds: new Set<string>(),
    };
    expect(areAllDeviceNeedsMet(needs, asleepState)).toBe(false);
    expect(isDeviceNeedMet(needs[0]!, asleepState)).toBe(false);

    const partialState = {
      ...asleepState,
      online: true,
      asleep: false,
      switches: { browser: true, apps: true, files: true },
      facts: { permissions: { accessibility: "needs_restart" as const } },
      approvedBundleIds: new Set(["com.apple.iwork.numbers"]),
    };
    expect(isDeviceNeedMet(needs[0]!, partialState)).toBe(true);
    expect(isDeviceNeedMet(needs[1]!, partialState)).toBe(true);
    expect(isDeviceNeedMet(needs[2]!, partialState)).toBe(true);
    expect(isDeviceNeedMet(needs[3]!, partialState)).toBe(false);
    expect(areAllDeviceNeedsMet(needs, partialState)).toBe(false);

    const readyState = {
      ...partialState,
      facts: { permissions: { accessibility: "granted" as const } },
    };
    expect(areAllDeviceNeedsMet(needs, readyState)).toBe(true);

    const automatic = {
      ...readyState,
      appApprovalMode: "automatic" as const,
      approvedBundleIds: new Set<string>(),
    };
    expect(isDeviceNeedMet(needs[2]!, automatic)).toBe(true);
    expect(
      isDeviceNeedMet(needs[2]!, {
        ...automatic,
        pausedBundleIds: new Set(["com.apple.iwork.numbers"]),
      }),
    ).toBe(false);
    expect(
      isDeviceNeedMet(
        {
          kind: "app-approval",
          deviceId,
          deviceName: "Mac",
          appName: "Calendar",
          bundleId: null,
          definitionId: "apple-calendar",
          offerAlwaysAllow: false,
          settledOn: "device",
        },
        automatic,
      ),
    ).toBe(false);

    // Version update need
    const updateNeed: DeviceNeed = {
      kind: "update",
      deviceId,
      deviceName: "Alex's MacBook Pro",
      minVersion: "0.2.0",
      settledOn: "device",
    };
    expect(isDeviceNeedMet(updateNeed, { ...readyState, runtimeVersion: "0.1.9" })).toBe(false);
    expect(isDeviceNeedMet(updateNeed, { ...readyState, runtimeVersion: "0.2.0" })).toBe(true);
    expect(isDeviceNeedMet(updateNeed, { ...readyState, runtimeVersion: "0.10.0" })).toBe(true);

    // Update need without minVersion requires updateRequired === false, never just online
    const genericUpdateNeed: DeviceNeed = {
      kind: "update",
      deviceId,
      deviceName: "Alex's MacBook Pro",
      settledOn: "device",
    };
    expect(isDeviceNeedMet(genericUpdateNeed, { ...readyState, online: true })).toBe(false);
    expect(
      isDeviceNeedMet(genericUpdateNeed, { ...readyState, online: true, updateRequired: true }),
    ).toBe(false);
    expect(
      isDeviceNeedMet(genericUpdateNeed, { ...readyState, online: true, updateRequired: false }),
    ).toBe(true);
    expect(
      isDeviceNeedMet(genericUpdateNeed, { ...readyState, online: false, updateRequired: false }),
    ).toBe(false);

    // hasReportedDeviceFacts ignores empty default
    expect(hasReportedDeviceFacts(emptyDeviceFacts)).toBe(false);
    expect(hasReportedDeviceFacts({ permissions: {} })).toBe(false);
    expect(hasReportedDeviceFacts({ permissions: { accessibility: "granted" } })).toBe(true);
  });

  it("tells Messages' own switch from Opensteer's in words a released app can read", () => {
    const device = { deviceId, deviceName: "Studio Mac" };
    const messages = osPermissionNeed(device, "messages", "denied");
    const files = osPermissionNeed(device, "full-disk-access", "denied");
    expect(messages.permission).toBe("full-disk-access");
    expect(needPermission(DeviceNeedSchema.parse(messages) as typeof messages)).toBe("messages");
    expect(needPermission(files)).toBe("full-disk-access");
    expect(deviceNeedsKey([messages])).not.toBe(deviceNeedsKey([files]));
    const only = (permissions: DevicePermissionsMap) => ({
      deviceId,
      online: true,
      asleep: false,
      switches: {},
      facts: { ...emptyDeviceFacts, permissions },
    });
    expect(isDeviceNeedMet(messages, only({ "full-disk-access": "granted" }))).toBe(false);
    expect(isDeviceNeedMet(messages, only({ messages: "granted" }))).toBe(true);
    expect(isDeviceNeedMet(files, only({ messages: "granted" }))).toBe(false);
  });

  it("goes on only once the device says every permission a task asked for is on", () => {
    const need = (permission: DevicePermissionKey): DeviceNeed =>
      osPermissionNeed({ deviceId, deviceName: "Studio Mac" }, permission, "denied");
    const asked = [need("screen-recording"), need("accessibility")];
    const met = (facts: DeviceFacts | null) =>
      areAllDeviceNeedsMet(asked, {
        deviceId,
        online: true,
        asleep: false,
        switches: {},
        facts,
      });
    expect(met({ permissions: { "screen-recording": "granted", accessibility: "granted" } })).toBe(
      true,
    );
    expect(met({ permissions: { "screen-recording": "granted", accessibility: "denied" } })).toBe(
      false,
    );
    expect(met({ permissions: { "screen-recording": "granted", accessibility: "unknown" } })).toBe(
      false,
    );
    expect(met({ permissions: { "screen-recording": "granted" } })).toBe(false);
    expect(met(null)).toBe(false);
  });

  it("calls a permission off only where the device has said so", () => {
    const wanted = ["screen-recording", "accessibility", "automation", "contacts"] as const;
    expect(
      devicePermissionsOff(
        { "screen-recording": "granted", accessibility: "needs_restart", automation: "unknown" },
        wanted,
      ),
    ).toEqual(["accessibility"]);
    expect(
      devicePermissionsOff({ contacts: "requestable", accessibility: "denied" }, wanted),
    ).toEqual(["accessibility", "contacts"]);
    expect(devicePermissionsOff({}, wanted)).toEqual([]);
    expect(devicePermissionsOff(null, wanted)).toEqual([]);
  });

  it("never takes the switch that reads Messages for the one files and commands use", () => {
    expect(fullDiskAccessOf({ permissions: { messages: "granted" } })).toBeNull();
    expect(
      fullDiskAccessOf({ permissions: { messages: "granted", "full-disk-access": "denied" } }),
    ).toBe(false);
    expect(
      fullDiskAccessOf({ permissions: { messages: "denied", "full-disk-access": "granted" } }),
    ).toBe(true);
    expect(fullDiskAccessOf({ permissions: { "full-disk-access": "unknown" } })).toBeNull();
    expect(fullDiskAccessOf(null)).toBeNull();
  });
});
