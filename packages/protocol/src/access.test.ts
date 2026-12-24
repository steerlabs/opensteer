import { deviceFeatures } from "@opensteer/core";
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

  it("names what a phone has of its own by the phone and the feature alone", () => {
    const key = (kind: string) =>
      accessTargetKey(AccessTargetSchema.parse({ kind, deviceId: deviceId }));
    expect(new Set(deviceFeatures.map(key)).size).toBe(deviceFeatures.length);
    // A feature comes with the phone; it is never a plugin, nor an app the person installed.
    expect(AccessTargetSchema.safeParse({ kind: "messages", deviceId }).success).toBe(false);
    expect(AccessTargetSchema.safeParse({ kind: "photos", deviceId, app: keynote }).success).toBe(
      false,
    );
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

  it("can change what agents do with a phone's calendar and leave its decision alone", () => {
    const change = { kind: "calendar", deviceId, tools: { kind: "readOnly" } };
    expect(set(change).data?.change).toEqual(change);
    expect(set({ kind: "photos", deviceId, rule: null }).success).toBe(true);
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

describe("what a client reads", () => {
  const rule = { decision: "allow", own: null, tools: { kind: "all" } } as const;
  const agents: never[] = [];
  it("puts a phone's features on the phone, each with what iOS allows beside it", () => {
    const iphone = {
      deviceId,
      name: "Tim's iPhone",
      platform: "ios",
      main: false,
      revision: "4",
      access: "allow",
      changed: 0,
      apps: null,
      files: null,
      features: [
        { ...rule, kind: "screen", decision: "ask", offers: [], system: null },
        { ...rule, kind: "photos", offers: [], system: "limited" },
        { ...rule, kind: "calendar", offers: [], system: "write-only" },
      ],
      agents,
    };
    expect(AccessViewSchema.parse({ devices: [iphone], plugins: [] }).devices).toEqual([iphone]);
  });

  it("gives a plugin one rule for each computer, and says when that computer refuses it", () => {
    const tools = [{ name: "list_events", title: "List events", readOnly: true }];
    const calendar = {
      pluginId: "app_1",
      name: "Calendar",
      iconRef: null,
      mark: "apple-calendar",
      revision: "2",
      limit: { kind: "all" },
      tools,
      sources: [
        {
          ...rule,
          source: { kind: "device", deviceId },
          name: "Studio Mac",
          offers: tools,
          device: "allow",
          agents,
        },
        {
          ...rule,
          decision: "refuse",
          source: { kind: "device", deviceId: "dev_22222222-2222-4222-8222-222222222222" },
          name: "MacBook",
          offers: null,
          device: "none",
          agents,
        },
      ],
    };
    expect(AccessViewSchema.parse({ devices: [], plugins: [calendar] }).plugins).toEqual([
      calendar,
    ]);
  });
});

it("reads a newer Home's extra facts as nothing, so an older app still opens the page", () => {
  expect(
    AccessViewSchema.parse({ devices: [], plugins: [], folders: [{ something: "new" }] }),
  ).toEqual({ devices: [], plugins: [] });
});
