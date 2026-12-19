import { readOnlyTools, type DevicePermissionsMap, type ToolScope } from "@opensteer/core";
import type { AccessDeviceView, AccessView } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { MockAccess } from "../mock/mock-access.js";
import {
  deviceAccessView,
  devicePluginsView,
  pluginAccessView,
  previewAccessChange,
} from "./index.js";

const mock = new MockAccess();
const view = mock.read(mock.connections(new Date()));
const studio = view.devices[0]!;
const air = view.devices[1]!;
const fromAir = "Turn it on from MacBook Air.";

const everything = {
  accessibility: "granted",
  "screen-recording": "granted",
  "full-disk-access": "granted",
  messages: "granted",
  automation: "granted",
  calendars: "granted",
  contacts: "granted",
  reminders: "granted",
} as const satisfies DevicePermissionsMap;

/** A device's page, or its plugins', as someone at it or elsewhere sees it, one row by its title. */
function rowsOf(
  permissions: DevicePermissionsMap | null,
  options: Parameters<typeof deviceAccessView>[2] & {
    readonly device?: AccessDeviceView;
    readonly view?: AccessView;
  } = {},
) {
  const { device = air, view: current = view, ...rest } = options;
  const { rows } = deviceAccessView(current, device, { permissions, ...rest });
  const plugins = devicePluginsView(current, device, "", { permissions, here: rest.here });
  return (title: string) => {
    const row = [...rows, ...plugins.groups.flatMap((group) => group.rows)].find(
      (item) => item.title === title,
    )!;
    return { detail: row.detail, summary: row.summary, turnOn: row.turnOn };
  };
}

const withTools = (pluginId: string, tools: ToolScope): AccessView => ({
  ...view,
  plugins: view.plugins.map((plugin) =>
    plugin.pluginId === pluginId
      ? { ...plugin, sources: plugin.sources.map((source) => ({ ...source, tools })) }
      : plugin,
  ),
});

describe("a Mac's page", () => {
  it("has nothing to turn on with every permission on, or before the Mac has said", () => {
    const quiet = deviceAccessView(view, air).rows;
    expect(quiet.every((row) => row.turnOn === null)).toBe(true);
    for (const permissions of [everything, {}, null, { automation: "unknown" } as const]) {
      expect(deviceAccessView(view, air, { permissions }).rows).toEqual(quiet);
      expect(deviceAccessView(view, air, { permissions, here: air.deviceId }).rows).toEqual(quiet);
    }
  });

  it("offers Turn on for what is off at that Mac, and elsewhere says where to go", () => {
    const permissions = { ...everything, accessibility: "denied", calendars: "denied" } as const;
    const here = rowsOf(permissions, { here: air.deviceId });
    expect(here("Computer Use")).toMatchObject({ summary: "All apps", turnOn: ["accessibility"] });
    expect(here("Calendar")).toEqual({
      detail: "Off in macOS",
      summary: "Allow",
      turnOn: ["calendars"],
    });
    expect(here("Contacts").turnOn).toBeNull();

    const elsewhere = rowsOf(permissions, { here: studio.deviceId });
    expect(elsewhere("Computer Use")).toEqual({ detail: fromAir, summary: "Off", turnOn: null });
    // Its choice stands where a summary would, so its line says it is off.
    expect(elsewhere("Calendar")).toEqual({
      detail: `Off in macOS. ${fromAir}`,
      summary: "Allow",
      turnOn: null,
    });
    // The device's page says how many, and leaves turning them on to their own rows.
    for (const row of [here, elsewhere])
      expect(row("Plugins")).toEqual({
        detail: "1 off in macOS",
        summary: "All 4 allowed",
        turnOn: null,
      });
    expect(elsewhere("Contacts").summary).toBe("Allow");
  });

  it("says what macOS blocks for files and commands, which still work", () => {
    const permissions = { ...everything, "full-disk-access": "denied" } as const;
    expect(rowsOf(permissions, { here: air.deviceId })("Files and commands")).toEqual({
      detail: "macOS blocks some folders",
      summary: "All files",
      turnOn: ["full-disk-access"],
    });
    expect(rowsOf(permissions)("Files and commands")).toEqual({
      detail: "macOS blocks some folders. Allow them from MacBook Air.",
      summary: "All files",
      turnOn: null,
    });
    // The switch that reads Messages is its own.
    expect(rowsOf(permissions)("Messages").summary).toBe("Allow");
    expect(rowsOf({ ...everything, messages: "denied" })("Files and commands").summary).toBe(
      "All files",
    );
  });

  it("never calls Messages off while agents can still read it", () => {
    const permissions = { ...everything, automation: "denied" } as const;
    expect(rowsOf(permissions)("Messages")).toEqual({
      detail: `Sending messages is off. ${fromAir}`,
      summary: "Allow",
      turnOn: null,
    });
    expect(rowsOf(permissions, { here: air.deviceId })("Messages")).toEqual({
      detail: "Sending messages is off",
      summary: "Allow",
      turnOn: ["automation"],
    });
    expect(
      rowsOf(permissions, { view: withTools("apple-messages", readOnlyTools) })("Messages"),
    ).toEqual({ detail: "Read-only tools", summary: "Allow", turnOn: null });
    expect(rowsOf(permissions)("Plugins").detail).toBe("Use apps and accounts");
    const unread = rowsOf({ ...permissions, messages: "denied" });
    expect(unread("Messages").detail).toBe(`Off in macOS. ${fromAir}`);
    expect(unread("Plugins").detail).toBe("1 off in macOS");
  });

  it("asks nothing of a person for what they don't allow, or while setting the Mac up", () => {
    const nothing = Object.fromEntries(
      Object.keys(everything).map((key) => [key, "denied"]),
    ) as DevicePermissionsMap;
    const refused = previewAccessChange(view, {
      kind: "apps",
      deviceId: air.deviceId,
      rule: "refuse",
    });
    expect(
      rowsOf(nothing, { view: refused, device: refused.devices[1]!, here: air.deviceId })(
        "Computer Use",
      ),
    ).toMatchObject({ summary: "Don’t allow", turnOn: null });
    const off = previewAccessChange(view, {
      kind: "device",
      deviceId: air.deviceId,
      access: "none",
    });
    for (const { rows } of [
      deviceAccessView(off, off.devices[1]!, { permissions: nothing }),
      deviceAccessView(view, air, { permissions: nothing, setup: true }),
    ])
      expect(
        rows.every(
          (row) =>
            row.turnOn === null && row.summary !== "Off" && !row.detail?.includes("off in macOS"),
        ),
      ).toBe(true);
  });

  it("says why, with no Turn on, where Computer Use can't be turned on at that Mac", () => {
    const why = "Apps are off in a trial of Opensteer.";
    const permissions = { ...everything, accessibility: "denied" } as const;
    expect(
      rowsOf(permissions, { computerUseOff: why, here: air.deviceId })("Computer Use"),
    ).toEqual({ detail: why, summary: "Off", turnOn: null });
    // Even if macOS permissions were already granted earlier, the trial/build block still wins.
    expect(rowsOf(everything, { computerUseOff: why, here: air.deviceId })("Computer Use")).toEqual(
      { detail: why, summary: "Off", turnOn: null },
    );
    // The reason is this app's own, so it says nothing of another Mac.
    expect(
      rowsOf(permissions, { computerUseOff: why, here: studio.deviceId })("Computer Use").detail,
    ).toBe(fromAir);
  });
});

it("lets a Linux desktop's own question be asked from its Computer Use row", () => {
  const linux = { ...air, platform: "linux" as const, apps: { ...air.apps!, canAllowAll: false } };
  const asks = { "screen-recording": "requestable" } as const;
  expect(rowsOf(asks, { device: linux, here: air.deviceId })("Computer Use")).toMatchObject({
    summary: "Ask first",
    turnOn: ["screen-recording"],
  });
  expect(rowsOf(asks, { device: linux })("Computer Use")).toMatchObject({
    detail: fromAir,
    summary: "Off",
  });
});

it("says on a plugin's own page where it is off, and offers Turn on at that Mac", () => {
  const calendar = view.plugins.find((plugin) => plugin.name === "Calendar")!;
  const onAir = (here: string | null, permissions: DevicePermissionsMap) => {
    const { detail, summary, turnOn } = pluginAccessView(view, calendar, {
      here,
      permissionsOf: (deviceId) => (deviceId === air.deviceId ? permissions : null),
    }).sources.find((source) => source.title === air.name)!;
    return { detail, summary, turnOn };
  };
  const denied = { ...everything, calendars: "denied" } as const;
  expect(onAir(null, denied)).toEqual({ detail: fromAir, summary: "Off", turnOn: null });
  expect(onAir(air.deviceId, denied)).toEqual({
    detail: "All tools",
    summary: "Allow",
    turnOn: ["calendars"],
  });
  expect(onAir(null, {})).toEqual({ detail: "All tools", summary: "Allow", turnOn: null });
});

it("says where an iPhone's plugin is off in the iPhone's own words", () => {
  const phone = view.devices[2]!;
  const row = rowsOf({ calendars: "denied" }, { device: phone });
  expect(row("Calendar").detail).toBe(`Off in iPhone Settings. Turn it on from ${phone.name}.`);
  expect(row("Plugins").detail).toBe("1 off in iPhone Settings");
});
