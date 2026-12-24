import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PluginAppSessionOpenSchema,
  PluginAppSessionOpenedSchema,
  PluginToolRefusalSchema,
  imessageParams,
  imessageResults,
  pluginAppBridgeParams,
  type IMessageMethod,
} from "./plugin-apps.js";

/** Written by the Messages app's own Swift types (`MessagesWireTests`). */
const wire = JSON.parse(
  readFileSync(
    new URL("../../../plugins/apple-messages/Tests/Fixtures/messages-wire.json", import.meta.url),
    "utf8",
  ),
) as {
  readonly requests: Readonly<Record<string, unknown>>;
  readonly results: Readonly<Record<string, unknown>>;
};
const launch = {
  build: 3,
  bundleId: "com.opensteer.plugin.apple-messages",
  name: "Opensteer Messages",
  sha256: "a".repeat(64),
  size: 1_000,
  type: "mac-app",
  url: `https://catalog.opensteer.com/blobs/${"a".repeat(64)}.zip`,
};

describe("the wire to a plugin's Mac app", () => {
  it("reads what the Messages app says to the chat channel, and is read by it", () => {
    const methods = Object.keys(imessageParams) as IMessageMethod[];
    expect(Object.keys(wire.requests).sort()).toEqual(methods.toSorted());
    expect(Object.keys(wire.results).sort()).toEqual(methods.toSorted());
    for (const method of methods) {
      expect(imessageParams[method].parse(wire.requests[method])).toEqual(wire.requests[method]);
      expect(imessageResults[method].parse(wire.results[method])).toEqual(wire.results[method]);
    }
  });

  it("opens a session for one app of Opensteer's, or for the channel, and for nothing else", () => {
    for (const open of [{ launch }, { launch, prepare: true }, { channel: "imessage", launch }])
      expect(PluginAppSessionOpenSchema.parse(open)).toEqual(open);
    for (const open of [
      {},
      { launch, method: "opensteer/quit" },
      { channel: "slack", launch },
      // The channel says which version it goes to, as every session does.
      { channel: "imessage" },
      { launch: { ...launch, bundleId: "com.apple.Notes" } },
      { launch: { ...launch, bundleId: "com.opensteer.plugin.../../x" } },
      { launch: { ...launch, name: "../Notes" } },
      { launch: { ...launch, sha256: "A".repeat(64) } },
    ])
      expect(PluginAppSessionOpenSchema.safeParse(open).success, JSON.stringify(open)).toBe(false);
    expect(PluginAppSessionOpenedSchema.safeParse({ opened: false }).success).toBe(false);
    expect(
      pluginAppBridgeParams["plugin-apps.remove"].safeParse({ bundleId: "com.apple.Notes" })
        .success,
    ).toBe(false);
  });

  it("reads a refusal and the permission it names, and lets a newer one through", () => {
    const refusal = (error: object) => ({
      content: [],
      isError: true,
      structuredContent: { error },
    });
    expect(
      PluginToolRefusalSchema.parse(
        refusal({ code: "permission-required", permission: "contacts" }),
      ).structuredContent.error.permission,
    ).toBe("contacts");
    expect(
      PluginToolRefusalSchema.parse(refusal({ code: "newer", permission: "newer" }))
        .structuredContent.error,
    ).toEqual({ code: "newer", permission: undefined });
    expect(
      PluginToolRefusalSchema.safeParse({ ...refusal({ code: "x" }), isError: false }).success,
    ).toBe(false);
  });
});
