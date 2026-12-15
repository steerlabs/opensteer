import { integrationDefinitionDigest } from "@opensteer/integration-core/digest";
import { validateJsonSchema } from "@opensteer/shared/jsonSchemaValidation";
import {
  computerAppServedPlatforms,
  computerAppServesPlatform,
  parseComputerAppConfig,
} from "@opensteer/integration-core/computer-app";
import { describe, expect, it } from "vitest";
import { deviceDefinitions, getDeviceDefinition } from "./index.js";

describe("device catalog", () => {
  it("defines each device app once", () => {
    const ids = deviceDefinitions.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("keeps the Android display definition digest unchanged", () => {
    expect(integrationDefinitionDigest(getDeviceDefinition("android-phone"))).toBe(
      "rEYeiv1bBPbdl6H68nIese0meJZSBKz4jRxYB6qwnTI",
    );
  });
  it("keeps the macos-app definition digest of every existing Mac approval", () => {
    // `14064d1b82`'s digest: every Mac approval, grant, pending request and installation is
    // pinned to it, so Windows and Linux support must never change it.
    expect(integrationDefinitionDigest(getDeviceDefinition("macos-app"))).toBe(
      "lYyhiaAKQsTd4RSiWRaZbShXXmtyMae6Ld0c5dq5dH0",
    );
  });

  it("serves macos-app on Windows and Linux only through the digest-excluded platform table", () => {
    const definition = getDeviceDefinition("macos-app");
    if (!definition) throw new Error("The catalog must define macos-app");
    const config = parseComputerAppConfig(definition);
    // The Mac entry itself is exactly what a Mac owner approved.
    expect(config.platforms).toEqual(["darwin"]);
    expect(definition.authMethods[0]?.label).toBe("This Mac");
    const served = { id: definition.id, platforms: config.platforms };
    expect(computerAppServedPlatforms(served)).toEqual(["darwin", "win32", "linux"]);
    expect(computerAppServesPlatform(served, "win32")).toBe(true);
    expect(computerAppServesPlatform(served, "linux")).toBe(true);
    expect(computerAppServesPlatform(served, "android")).toBe(false);
    // No other definition gains a platform it does not list.
    for (const other of deviceDefinitions) {
      if (other.id === "macos-app" || other.adapter !== "computer") continue;
      const platforms = parseComputerAppConfig(other).platforms;
      expect(computerAppServedPlatforms({ id: other.id, platforms })).toEqual(platforms);
    }
  });

  it("publishes only observe and act for the GUI computer app", () => {
    const definition = getDeviceDefinition("macos-app");
    if (!definition) throw new Error("The catalog must define macos-app");
    const config = parseComputerAppConfig(definition);
    expect(config.kind).toBe("gui");
    expect(config.operations.map(({ effect, name }) => [name, effect])).toEqual([
      ["observe", "read"],
      ["act", "write"],
    ]);
    const act = config.operations.find(({ name }) => name === "act");
    expect(act?.inputSchema).toMatchObject({
      properties: { window: { type: "string" }, snapshot: { type: ["string", "null"] } },
      required: ["window", "snapshot", "actions"],
      additionalProperties: false,
    });
    const observe = config.operations.find(({ name }) => name === "observe");
    for (const operation of ["windows", "bind", "observe"])
      expect(validateJsonSchema(observe?.inputSchema, { operation })).toEqual([]);
    expect(validateJsonSchema(observe?.inputSchema, {})).not.toEqual([]);
    expect(
      validateJsonSchema(observe?.inputSchema, { operation: "observe", extra: true }),
    ).not.toEqual([]);
    for (const row of config.operations) expect(row.description).toContain("computer_use");
    // One stable id on every desktop: a Mac's approvals and grants are never re-keyed, and the
    // Mac entry is never widened (see the digest-excluded platform table).
    expect(config.platforms).toEqual(["darwin"]);
    expect(config.accessLabels).toEqual({ read: "Can see", readWrite: "Can see and control" });
    expect(
      validateJsonSchema(act?.inputSchema, {
        window: "window-1",
        snapshot: null,
        actions: [{ type: "key", keys: "cmd+s" }],
      }),
    ).toEqual([]);
    expect(
      validateJsonSchema(act?.inputSchema, {
        window: "window-1",
        snapshot: null,
        actions: [{ type: "wait", ms: 1 }],
      }),
    ).not.toEqual([]);
    expect(
      validateJsonSchema(act?.inputSchema, {
        observationId: "obs-1",
        actions: [{ type: "key", keys: "cmd+s" }],
      }),
    ).not.toEqual([]);
    const messages = getDeviceDefinition("apple-messages");
    if (!messages) throw new Error("The catalog must define apple-messages");
    expect(parseComputerAppConfig(messages).kind).toBeUndefined();
  });
});
