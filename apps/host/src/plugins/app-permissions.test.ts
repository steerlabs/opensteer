import { permissionIsOff, type MacPluginPermissions } from "@opensteer/core";
import { expect, it } from "vitest";
import { appPermissions } from "./app-permissions.js";

const at = (permissions: MacPluginPermissions | null, asks = ["calendars", "contacts"]) => ({
  asks,
  permissions,
});
const off = (...input: Parameters<typeof appPermissions>) =>
  appPermissions(...input).flatMap(({ permission, state }) =>
    permissionIsOff(state) ? [permission] : [],
  );

it.each<[string, MacPluginPermissions | null, string[]]>([
  ["never said anything", null, ["calendars", "contacts"]],
  ["was only just asked", {}, ["calendars", "contacts"]],
  ["said it of one", { calendars: "granted" }, ["contacts"]],
  ["was refused one", { calendars: "granted", contacts: "denied" }, ["contacts"]],
  ["has everything", { calendars: "granted", contacts: "granted" }, []],
])("says what is off in macOS of an app that %s", (_what, said, expected) => {
  expect(off(at(said), true)).toEqual(expected);
});

it("waits for a Mac that is away and never said, and keeps what one said before it left", () => {
  expect(appPermissions(at(null), false)).toEqual([
    { permission: "calendars", state: "unknown" },
    { permission: "contacts", state: "unknown" },
  ]);
  expect(off(at({ contacts: "denied" }), false)).toEqual(["contacts"]);
});

it("goes by what the version there asks for, whatever another version said or needs", () => {
  // The version before asked for more, and said so.
  expect(
    appPermissions(at({ calendars: "granted", contacts: "denied" }, ["calendars"]), true),
  ).toEqual([{ permission: "calendars", state: "granted" }]);
  expect(appPermissions(at(null, []), true)).toEqual([]);
});
