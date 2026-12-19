import { DevicePermissionsMapSchema } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { devicePermissionsOf, pluginPermissions } from "./device-permissions.js";

type Desktop = NonNullable<NonNullable<MachineSummary["computerUse"]>["desktop"]>;

const desktop = (
  remedyCodes: Desktop["remedyCodes"],
): NonNullable<MachineSummary["computerUse"]> => ({
  appApproval: "ask",
  desktop: {
    act: "permission-required",
    remedyCodes,
    sharedDesktopInput: true,
    view: "permission-required",
  },
  detail: "This desktop needs something first.",
  displayStreamSupported: false,
  permissions: null,
  sessions: [],
  state: "permission-required",
});

it("says of a Mac exactly what the Mac last said", () => {
  const permissions = DevicePermissionsMapSchema.parse({
    accessibility: "denied",
    messages: "granted",
  });
  expect(devicePermissionsOf({ computerUse: null, facts: { permissions } })).toEqual(permissions);
  expect(devicePermissionsOf({ computerUse: null, facts: null })).toEqual({});
});

it("has something to turn on only where a Linux desktop asks what to share", () => {
  expect(devicePermissionsOf({ computerUse: desktop(["linux-portal-screencast"]) })).toEqual({
    "screen-recording": "requestable",
  });
  expect(devicePermissionsOf({ computerUse: desktop(["linux-portal-remote-desktop"]) })).toEqual(
    {},
  );
  expect(devicePermissionsOf({ computerUse: desktop(["windows-secure-desktop"]) })).toEqual({});
});

it("takes for a read-only plugin only what reading takes", () => {
  expect(pluginPermissions("apple-messages")).toEqual(["messages", "contacts", "automation"]);
  expect(pluginPermissions("apple-messages", true)).toEqual(["messages", "contacts"]);
  expect(pluginPermissions("apple-calendar", true)).toEqual(["calendars"]);
  expect(pluginPermissions("plg_gmail")).toEqual([]);
});
