import { AgentGrantSchema, DeviceIdSchema, type AgentGrant } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { mockConnectedAgents, mockCoveringDevices } from "../mock/mock-connected-agents.js";
import {
  coveringCovers,
  coveringResourceLabel,
  deviceGrantSummaries,
  grantCoveringFor,
  grantDevices,
  namedResourcesCovered,
  type GrantDevice,
} from "./agent-grant-coverage.js";
import { grantSummary } from "./connected-agent-view.js";

const mac = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-0000000000a1");
const phone = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-0000000000b1");
const gone = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-0000000000c1");
const macRunner = "rnr_00000000-0000-4000-8000-0000000000a1";
const profile = "bpr_00000000-0000-4000-8000-000000000001";
const elsewhere = "bpr_00000000-0000-4000-8000-000000000002";
const app = "con_00000000-0000-4000-8000-0000000000aa";
const screen = "con_00000000-0000-4000-8000-0000000000bb";
const devices: readonly GrantDevice[] = [
  { id: mac, name: "Work Mac", kind: "computer", selfRunnerId: macRunner },
  { id: phone, name: "iPhone", kind: "phone", selfRunnerId: null },
];
const grant = (...resources: unknown[]): AgentGrant =>
  AgentGrantSchema.parse({ scope: "selected", tasks: false, resources });
const namedApp = {
  kind: "computer-app",
  approvalId: app,
  deviceId: mac,
  app: { kind: "mac-app", bundleId: "com.apple.notes", teamId: null },
} as const;
const facts = {
  devices,
  profileHomes: new Map([
    [profile, macRunner],
    [elsewhere, "rnr_00000000-0000-4000-8000-0000000000ff"],
  ]),
  pluginDevices: new Map<string, string | null>(),
};

describe("what a covering resource covers, as a screen shows it", () => {
  it("reads devices from the device list: a phone holds no apps or Guest browser", () => {
    const machines = [
      { id: mac, name: "Work Mac", kind: "computer", selfRunnerId: macRunner },
      { id: phone, name: "iPhone", kind: "phone" },
      { id: "dev_00000000-0000-4000-8000-0000000000d1", name: "Pixel", kind: "agent-phone" },
    ] as unknown as MachineSummary[];
    expect(grantDevices(machines).map(({ kind, selfRunnerId }) => [kind, selfRunnerId])).toEqual([
      ["computer", macRunner],
      ["phone", null],
      ["phone", null],
    ]);
  });

  it("covers a profile by its home, never where it is open, and each kind only its own things", () => {
    const whole = { kind: "device", deviceId: mac } as const;
    const apps = { kind: "device-apps", deviceId: mac } as const;
    const guest = { kind: "guest-browser", deviceId: mac } as const;
    const homed = { kind: "browser-profile", profileId: profile, homeRunnerId: macRunner } as const;
    const away = { kind: "browser-profile", profileId: elsewhere, homeRunnerId: "rnr_x" } as const;
    const macApp = {
      kind: "computer-app",
      approvalId: app,
      deviceId: mac,
      app: "mac-app",
    } as const;
    const phoneScreen = {
      kind: "computer-app",
      approvalId: screen,
      deviceId: phone,
      app: "phone-screen",
    } as const;
    const installed = {
      kind: "plugin",
      target: { kind: "installed", pluginId: "gmail" },
      deviceId: null,
    } as const;
    const server = {
      kind: "plugin",
      target: { kind: "local-server", serverId: "isv_00000000-0000-4000-8000-0000000000ee" },
      deviceId: mac,
    } as const;
    expect(coveringCovers(whole, homed, devices)).toBe(true);
    expect(coveringCovers(whole, away, devices)).toBe(false);
    expect(coveringCovers(whole, macApp, devices)).toBe(true);
    expect(coveringCovers(whole, server, devices)).toBe(true);
    expect(coveringCovers(whole, installed, devices)).toBe(false);
    expect(coveringCovers(whole, { kind: "guest-browser", deviceId: mac }, devices)).toBe(true);
    expect(coveringCovers(apps, macApp, devices)).toBe(true);
    expect(coveringCovers(apps, homed, devices)).toBe(false);
    expect(coveringCovers({ kind: "device-apps", deviceId: phone }, phoneScreen, devices)).toBe(
      false,
    );
    expect(coveringCovers({ kind: "device", deviceId: phone }, phoneScreen, devices)).toBe(true);
    expect(coveringCovers(guest, { kind: "guest-browser", deviceId: mac }, devices)).toBe(true);
    expect(coveringCovers(guest, macApp, devices)).toBe(false);
    // A device that is gone covers nothing.
    expect(
      coveringCovers({ kind: "device", deviceId: gone }, { ...macApp, deviceId: gone }, devices),
    ).toBe(false);
    // The widest covering resource is the one shown.
    expect(grantCoveringFor(grant(apps, whole), macApp, devices)).toEqual(whole);
    expect(grantCoveringFor(grant(guest), macApp, devices)).toBeNull();
    expect(grantCoveringFor({ scope: "everything" }, macApp, devices)).toBeNull();
  });

  it("names the named things a covering resource also covers: what stays when it is taken away", () => {
    const held = grant(
      { kind: "device", deviceId: mac },
      { kind: "guest-browser", deviceId: mac },
      { kind: "browser-profile", profileId: profile },
      { kind: "browser-profile", profileId: elsewhere },
      namedApp,
    );
    expect(namedResourcesCovered(held, { kind: "device", deviceId: mac }, facts)).toEqual(
      expect.arrayContaining([
        { kind: "guest-browser", deviceId: mac },
        { kind: "browser-profile", profileId: profile },
        namedApp,
      ]),
    );
    expect(
      JSON.stringify(namedResourcesCovered(held, { kind: "device", deviceId: mac }, facts)),
    ).not.toContain(elsewhere);
    expect(namedResourcesCovered(held, { kind: "device-apps", deviceId: mac }, facts)).toEqual([
      namedApp,
    ]);
  });

  it("labels each kind, a removed device, and one with no device list in hand", () => {
    expect(coveringResourceLabel({ kind: "device", deviceId: mac }, devices)).toBe(
      "Everything on Work Mac",
    );
    expect(coveringResourceLabel({ kind: "device-apps", deviceId: mac }, devices)).toBe(
      "All apps on Work Mac",
    );
    expect(coveringResourceLabel({ kind: "guest-browser", deviceId: mac }, devices)).toBe(
      "Guest browser on Work Mac",
    );
    expect(coveringResourceLabel({ kind: "device", deviceId: gone }, devices)).toBe(
      "Everything on a removed device",
    );
    expect(coveringResourceLabel({ kind: "device", deviceId: mac }, null)).toBe(
      "Everything on a device",
    );
    expect(grantSummary(grant({ kind: "device", deviceId: mac }), { profiles: [], devices })).toBe(
      "Everything on Work Mac",
    );
  });

  it("sums up a grant per device, with covering resources whose device is gone apart", () => {
    const { devices: rows, removed } = deviceGrantSummaries(
      grant(
        { kind: "device-apps", deviceId: mac },
        { kind: "browser-profile", profileId: profile },
        namedApp,
        { kind: "device", deviceId: gone },
      ),
      facts,
    );
    expect(
      rows.map(({ device, whole, allApps, guestBrowser, named, line }) => [
        device.name,
        whole,
        allApps,
        guestBrowser,
        named.length,
        line,
      ]),
    ).toEqual([
      ["Work Mac", false, true, false, 2, "All apps on Work Mac"],
      ["iPhone", false, false, false, 0, null],
    ]);
    expect(removed).toEqual([{ kind: "device", deviceId: gone }]);
    expect(
      deviceGrantSummaries({ scope: "everything" }, facts).devices.map(({ whole, line }) => [
        whole,
        line,
      ]),
    ).toEqual([
      [true, "Everything"],
      [true, "Everything"],
    ]);
  });
});

describe("the covering preview", () => {
  it("lists agents whose grants cover the preview Home's devices, a removed one among them", () => {
    const covering = mockConnectedAgents("covering").connections.filter(({ grant }) =>
      JSON.stringify(grant).match(/"device(?:-apps)?"|"guest-browser"/u),
    );
    expect(covering.map(({ accessMode }) => accessMode)).toEqual([
      "approval-required",
      "auto",
      "full-access",
    ]);
    for (const { grant } of covering) expect(AgentGrantSchema.safeParse(grant).success).toBe(true);
    expect(JSON.stringify(covering)).toContain(mockCoveringDevices.removed);
  });
});
