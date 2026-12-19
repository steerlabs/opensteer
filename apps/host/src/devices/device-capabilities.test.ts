import { describe, expect, it } from "vitest";
import { machineAccessPolicyDefault, type MachineAccessPolicy } from "@opensteer/protocol";
import { deviceCapabilities, type DeviceCapabilitiesInput } from "./device-capabilities.js";

const ready = { ready: true } as const;
const op = (state: "ready" | "permission-required", access?: "limited" | "write-only") => ({
  operation: "read",
  state,
  detail: null,
  remedy: null,
  ...(access ? { access } : {}),
});
const policy = (fields: Partial<MachineAccessPolicy>): MachineAccessPolicy => ({
  ...machineAccessPolicyDefault,
  ...fields,
});
const input = (fields: Partial<DeviceCapabilitiesInput>): DeviceCapabilitiesInput => ({
  main: false,
  phoneDisplay: null,
  policy: policy({ use: true }),
  modules: {},
  unavailable: null,
  apps: [],
  approvals: [],
  ...fields,
});

describe("deviceCapabilities", () => {
  it("lists what a Mac reports, Files and Run commands as two entries", () => {
    const list = deviceCapabilities(
      input({
        policy: policy({ use: true, browser: true, apps: false, reach: "owner", commands: false }),
        modules: { browser: ready, integrations: ready, shell: ready, agents: ready },
        apps: [{ definitionId: "apple-calendar", operations: [op("ready")] }],
        approvals: [
          {
            approvalId: "icn_calendar",
            definitionId: "apple-calendar",
            displayName: "Calendar",
            access: "read",
          },
        ],
      }),
    );
    expect(list.map(({ id, name, allowed }) => [id, name, allowed])).toEqual([
      ["browser", "Browser", true],
      ["apps", "Screen & apps", false],
      ["files", "Files", true],
      ["commands", "Run commands", false],
      ["agents", "Run tasks", true],
      ["apple-calendar", "Calendar", true],
    ]);
    expect(list.at(-1)).toMatchObject({ level: "read", approvalId: "icn_calendar" });
    expect(list[1]).toMatchObject({ state: "disabled", reason: { kind: "access-off" } });
    expect(list.at(-1)).toMatchObject({ state: "ready", reason: null });
  });

  it("gives a Cloud Computer no Screen & apps and an iPhone no Files", () => {
    const cloud = deviceCapabilities(
      input({ main: true, modules: { browser: ready, shell: ready, agents: ready } }),
    );
    expect(cloud.map(({ id }) => id)).toEqual(["browser", "files", "commands", "agents"]);
    const iphone = deviceCapabilities(
      input({
        modules: { integrations: ready },
        apps: [
          { definitionId: "iphone-photos", operations: [op("ready", "limited")] },
          { definitionId: "apple-calendar", operations: [op("permission-required", "write-only")] },
          { definitionId: "acme-sensor", operations: [op("ready")] },
        ],
      }),
    );
    expect(iphone.map(({ id, name }) => [id, name])).toEqual([
      ["apps", "Apps"],
      ["iphone-photos", "Photos"],
      ["apple-calendar", "Calendar"],
      ["acme-sensor", "acme-sensor"],
    ]);
    expect(iphone[1]?.detail).toBe("Limited: only selected photos");
    expect(iphone[2]?.detail).toBe("Write-only");
  });

  it("makes every entry unusable while the master switch is off, keeping what was allowed", () => {
    const list = deviceCapabilities(
      input({
        policy: policy({ use: false, browser: true, reach: "owner", commands: true }),
        modules: { browser: ready, shell: ready },
        apps: [{ definitionId: "apple-calendar", operations: [op("ready")] }],
        approvals: [
          {
            approvalId: "icn_calendar",
            definitionId: "apple-calendar",
            displayName: "Calendar",
            access: "read",
          },
        ],
      }),
    );
    expect(list.every(({ allowed }) => allowed)).toBe(true);
    expect(
      list.every(({ state, reason }) => state === "disabled" && reason?.kind === "access-off"),
    ).toBe(true);
  });

  it("fixes the main computer's entries and protects its Files and Run commands", () => {
    const list = deviceCapabilities(
      input({
        main: true,
        policy: policy({ use: true }),
        modules: { browser: ready, integrations: ready, shell: ready, agents: ready },
      }),
    );
    expect(list.find(({ id }) => id === "files")).toMatchObject({
      allowed: true,
      revocable: false,
      protected: true,
      state: "ready",
    });
    expect(list.find(({ id }) => id === "commands")?.protected).toBe(true);
    expect(list.find(({ id }) => id === "browser")?.protected).toBeUndefined();
  });

  it("shows a phone's screen control from its display, at its approval's level", () => {
    const [screen] = deviceCapabilities(
      input({
        phoneDisplay: { control: { state: "ready", reason: null }, access: "read" },
        policy: policy({ use: true, apps: true }),
      }),
    );
    expect(screen).toMatchObject({ id: "apps", name: "Screen", allowed: true, level: "read" });
  });

  it("lists an iPhone's apps and its Screen in one list, with the Mac it goes through", () => {
    const photos = { definitionId: "iphone-photos", operations: [op("ready", "limited")] };
    const apps = [
      { definitionId: "apple-calendar", operations: [op("ready", "write-only")] },
      photos,
    ];
    const notYet = deviceCapabilities(
      input({
        policy: policy({ use: true, apps: true }),
        modules: { browser: ready, integrations: ready },
        apps,
        iphoneScreen: { into: "Studio Mac" },
      }),
    );
    expect(notYet.map(({ id, name, detail }) => [id, name, detail])).toEqual([
      ["browser", "Browser", undefined],
      ["apps", "Apps", undefined],
      ["iphone-screen", "Screen", "Not yet: plug this iPhone into Studio Mac"],
      ["apple-calendar", "Calendar", "Write-only"],
      ["iphone-photos", "Photos", "Limited: only selected photos"],
    ]);
    expect(notYet.find(({ id }) => id === "iphone-screen")).toMatchObject({
      allowed: false,
      revocable: false,
      state: "unavailable",
      reason: { kind: "setup-required" },
    });
    const attached = deviceCapabilities(
      input({
        phoneDisplay: { control: { state: "ready", reason: null }, access: "read-write" },
        policy: policy({ use: true, apps: true }),
        modules: { browser: ready, integrations: ready },
        apps,
        iphoneScreen: { through: "Studio Mac", transport: "usb" },
      }),
    );
    expect(attached.map(({ id, name, detail }) => [id, name, detail])).toEqual([
      ["browser", "Browser", undefined],
      ["apps", "Screen", "Through Studio Mac, with a cable"],
      ["apple-calendar", "Calendar", "Write-only"],
      ["iphone-photos", "Photos", "Limited: only selected photos"],
    ]);
    expect(deviceCapabilities(input({ iphoneScreen: { into: null } }))[0]?.detail).toBe(
      "Not yet: plug this iPhone into a Mac with Opensteer",
    );
  });
});
