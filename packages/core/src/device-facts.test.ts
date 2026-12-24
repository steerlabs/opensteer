import { describe, expect, it } from "vitest";
import { DeviceIdSchema } from "./devices.js";
import {
  osPermissionNeed,
  DeviceNeedSchema,
  deviceNeedsKey,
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
      facts: { permissions: { accessibility: "denied" as const } },
    };
    expect(areAllDeviceNeedsMet(needs, asleepState)).toBe(false);
    expect(isDeviceNeedMet(needs[0]!, asleepState)).toBe(false);

    const partialState = {
      ...asleepState,
      online: true,
      asleep: false,
      facts: { permissions: { accessibility: "needs_restart" as const } },
    };
    expect(isDeviceNeedMet(needs[0]!, partialState)).toBe(true);
    expect(isDeviceNeedMet(needs[1]!, partialState)).toBe(false);
    expect(areAllDeviceNeedsMet(needs, partialState)).toBe(false);

    const readyState = {
      ...partialState,
      facts: { permissions: { accessibility: "granted" as const } },
    };
    expect(areAllDeviceNeedsMet(needs, readyState)).toBe(true);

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

  it("tells a plugin's own switch from Opensteer's", () => {
    const device = { deviceId, deviceName: "Studio Mac" };
    const plugin = { bundleId: "com.opensteer.plugin.apple-messages", name: "Opensteer Messages" };
    const messages = osPermissionNeed(device, "full-disk-access", "denied", plugin);
    const files = osPermissionNeed(device, "full-disk-access", "denied");
    expect(DeviceNeedSchema.parse(messages)).toEqual(messages);
    expect(deviceNeedsKey([messages])).not.toBe(deviceNeedsKey([files]));
    const only = (facts: Partial<DeviceFacts>) => ({
      deviceId,
      online: true,
      asleep: false,
      facts: { ...emptyDeviceFacts, ...facts },
    });
    const opensteers = only({ permissions: { "full-disk-access": "granted" } });
    const plugins = only({ plugins: { [plugin.bundleId]: { "full-disk-access": "granted" } } });
    expect(isDeviceNeedMet(messages, opensteers)).toBe(false);
    expect(isDeviceNeedMet(messages, plugins)).toBe(true);
    expect(isDeviceNeedMet(files, opensteers)).toBe(true);
    expect(isDeviceNeedMet(files, plugins)).toBe(false);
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

  it("keeps a plugin's own permission apart from Opensteer's and from another plugin's", () => {
    const device = { deviceId, deviceName: "Studio Mac" };
    const messages = {
      bundleId: "com.opensteer.plugin.apple-messages",
      name: "Opensteer Messages",
    };
    const need = osPermissionNeed(device, "full-disk-access", "denied", messages);
    expect(DeviceNeedSchema.parse(need)).toMatchObject({
      deviceName: "Studio Mac",
      plugin: messages,
    });
    expect(deviceNeedsKey([need])).not.toBe(
      deviceNeedsKey([osPermissionNeed(device, "full-disk-access", "denied")]),
    );
    const met = (facts: Partial<DeviceFacts>) =>
      isDeviceNeedMet(need, {
        deviceId,
        online: true,
        asleep: false,
        facts: { ...emptyDeviceFacts, ...facts },
      });
    expect(met({ permissions: { "full-disk-access": "granted" } })).toBe(false);
    expect(
      met({
        plugins: { "com.opensteer.plugin.apple-calendar": { "full-disk-access": "granted" } },
      }),
    ).toBe(false);
    expect(met({ plugins: { [messages.bundleId]: { "full-disk-access": "granted" } } })).toBe(true);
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
    // An iPhone that shares only some photos, or only takes new events, has it on.
    expect(
      devicePermissionsOff({ photos: "limited", calendars: "write-only" }, ["photos", "calendars"]),
    ).toEqual([]);
    expect(devicePermissionsOff({}, wanted)).toEqual([]);
    expect(devicePermissionsOff(null, wanted)).toEqual([]);
  });

  it("never takes the switch that reads Messages for the one files and commands use", () => {
    const plugins = {
      "com.opensteer.plugin.apple-messages": { "full-disk-access": "granted" },
    } as const;
    expect(fullDiskAccessOf({ permissions: {}, plugins })).toBeNull();
    expect(fullDiskAccessOf({ permissions: { "full-disk-access": "denied" }, plugins })).toBe(
      false,
    );
    expect(fullDiskAccessOf({ permissions: { "full-disk-access": "granted" } })).toBe(true);
    expect(fullDiskAccessOf({ permissions: { "full-disk-access": "unknown" } })).toBeNull();
    expect(fullDiskAccessOf(null)).toBeNull();
  });
});
