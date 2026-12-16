import { describe, expect, it } from "vitest";
import { DeviceIdSchema } from "./devices.js";
import {
  DeviceFactsSchema,
  areAllDeviceNeedsMet,
  deviceFactsChanged,
  emptyDeviceFacts,
  hasReportedDeviceFacts,
  isDeviceNeedMet,
  mergeDeviceFacts,
  type DeviceNeed,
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
});
