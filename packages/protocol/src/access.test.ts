import { describe, expect, it } from "vitest";
import {
  accessChangeTarget,
  AccessSetCommandSchema,
  accessTargetKey,
  AccessTargetSchema,
  AccessViewSchema,
} from "./access.js";

const deviceId = "dev_11111111-1111-4111-8111-111111111111";
const keynote = { bundleId: "com.apple.Keynote", displayName: "Keynote", teamId: "ABCDE12345" };
const set = (change: unknown) =>
  AccessSetCommandSchema.safeParse({ type: "access.set", idempotencyKey: "key", change });

describe("what a rule is about", () => {
  it("names one app the same however its bundle ID or name is spelled", () => {
    const key = (app: unknown) =>
      accessTargetKey(AccessTargetSchema.parse({ kind: "app", deviceId, app }));
    expect(key(keynote)).toBe(
      key({ ...keynote, bundleId: "com.apple.keynote", displayName: "Keynote 15" }),
    );
    expect(key(keynote)).toBe(key({ ...keynote, platform: "macos" }));
    expect(key(keynote)).not.toBe(key({ ...keynote, bundleId: "com.apple.Pages" }));
  });

  it("keeps a plugin's device, its account and the plugin itself apart", () => {
    const keys = [
      { kind: "device", deviceId },
      { kind: "account", accountId: "acc_work" },
      { kind: "plugin" },
    ].map((source) =>
      accessTargetKey(AccessTargetSchema.parse({ kind: "plugin", pluginId: "gmail", source })),
    );
    expect(new Set(keys).size).toBe(3);
  });

  it("gives a change the same key as the thing it changes", () => {
    const parsed = AccessSetCommandSchema.parse({
      type: "access.set",
      idempotencyKey: "key",
      change: { kind: "app", deviceId, app: keynote, rule: "allow" },
    });
    expect(accessTargetKey(accessChangeTarget(parsed.change))).toBe(
      accessTargetKey(AccessTargetSchema.parse({ kind: "app", deviceId, app: keynote })),
    );
  });
});

describe("a change", () => {
  it("follows what is above with null, and never takes an unknown field or level", () => {
    expect(set({ kind: "apps", deviceId, rule: null }).success).toBe(true);
    expect(set({ kind: "apps", deviceId, rule: "sometimes" }).success).toBe(false);
    expect(set({ kind: "apps", deviceId, rule: "ask", browser: true }).success).toBe(false);
    expect(set({ kind: "device", deviceId, access: "selected" }).success).toBe(false);
  });

  it("can change a plugin's tools and leave its decision alone", () => {
    const change = {
      kind: "plugin",
      pluginId: "gmail",
      source: { kind: "account", accountId: "acc_work" },
      tools: { kind: "readOnly" },
    };
    expect(set(change).data?.change).toEqual(change);
  });
});

it("reads a newer Home's extra facts as nothing, so an older app still opens the page", () => {
  expect(
    AccessViewSchema.parse({ devices: [], plugins: [], folders: [{ something: "new" }] }),
  ).toEqual({ devices: [], plugins: [] });
});
