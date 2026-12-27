import { describe, expect, it } from "vitest";
import { hostApi } from "./host-api.js";
import {
  InstalledPluginViewSchema,
  PluginCatalogEntryViewSchema,
  PluginsInstalledViewSchema,
  type PluginSummaryView,
} from "./plugins.js";

const studio = "dev_11111111-1111-4111-8111-111111111111";
const laptop = "dev_22222222-2222-4222-8222-222222222222";
const installation = {
  version: 1,
  state: "running",
  desiredState: "running",
  lastError: null,
  channel: null,
  refusal: null,
} as const;
const messages = {
  id: "app_messages",
  name: "Messages",
  slug: "messages",
  description: "Search and read the conversations on a Mac, and send messages and files as you.",
  iconRef: null,
  origin: { kind: "catalog", catalogId: "apple-messages" },
  author: "catalog",
  version: 1,
  chosenVersion: 1,
  decision: null,
  accounts: [],
  server: {
    kind: "app",
    app: { bundleId: "com.opensteer.plugin.apple-messages", name: "Opensteer Messages" },
    platforms: ["macos"],
    multiple: true,
    installations: [
      {
        ...installation,
        deviceId: studio,
        name: "Studio Mac",
        channel: "imessage",
        permissions: [
          { permission: "full-disk-access", state: "granted" },
          { permission: "contacts", state: "granted" },
        ],
      },
      {
        ...installation,
        deviceId: laptop,
        name: "MacBook",
        state: "offline",
        permissions: [{ permission: "full-disk-access", state: "denied" }],
      },
    ],
    secretCount: 0,
  },
  update: "current",
  hasPage: false,
  shared: false,
  company: { required: false },
  refused: "Not allowed by Acme.",
  taskId: null,
  updatedAt: "2026-12-22T10:00:00.000Z",
} satisfies Record<keyof PluginSummaryView, unknown>;

const accepts = (command: Record<string, unknown>) =>
  hostApi["commands.dispatch"].payload.safeParse({ idempotencyKey: "k", ...command }).success;

describe("publishing a plugin", () => {
  const publish = (server: Record<string, unknown>) =>
    accepts({
      type: "plugins.publish",
      name: "Calendar",
      parts: { server: { targetDeviceId: studio, ...server } },
    });

  it("refuses a signed Mac app, which only the catalog can install", () => {
    const app = {
      kind: "app",
      platforms: ["macos"],
      launch: {
        type: "mac-app",
        bundleId: "com.opensteer.plugin.calendar",
        name: "Opensteer Calendar",
        url: "https://catalog.opensteer.com/blobs/a.zip",
        sha256: "a".repeat(64),
        size: 1_000,
        build: 1,
      },
      tools: [],
    };
    expect(publish({ kind: "attach", url: "http://127.0.0.1:4000/mcp" })).toBe(true);
    expect(publish({ kind: "launch", launch: { command: "node" } })).toBe(true);
    expect(publish(app)).toBe(false);
    // Nor under a kind that may be published.
    expect(publish({ kind: "launch", launch: app.launch })).toBe(false);
  });
});

describe("a plugin as clients read it", () => {
  it("says on each Mac what macOS allows it and which chat runs through it", () => {
    const list = { engine: { status: "idle" }, plugins: [messages], cursor: null };
    expect(PluginsInstalledViewSchema.parse(list)).toEqual(list);
  });

  it("is a list the engine never holds up: plugins are always there to draw", () => {
    const starting = { engine: { status: "starting" }, plugins: null, cursor: null };
    expect(PluginsInstalledViewSchema.safeParse(starting).success).toBe(false);
  });

  it("carries its rules on its own page, so the page is one read", () => {
    expect(InstalledPluginViewSchema.shape.access.shape.sources).toBeDefined();
  });

  it("says in the catalog what it runs on, what macOS will ask, and what it is installed as", () => {
    const entry = {
      id: "apple-messages",
      name: "Messages",
      description: messages.description,
      iconRef: null,
      auth: [],
      runsOn: {
        platforms: ["macos"],
        minimumOS: "14.0",
        permissions: ["full-disk-access", "contacts", "automation"],
        downloadBytes: 4_000_000,
      },
      pluginId: "app_messages",
    };
    expect(PluginCatalogEntryViewSchema.parse(entry)).toEqual(entry);
    expect(PluginCatalogEntryViewSchema.safeParse({ ...entry, runsOn: undefined }).success).toBe(
      false,
    );
  });
});

describe("what a person does with a plugin", () => {
  it("installs a catalog plugin on a computer and takes an update it waited for", () => {
    const source = { kind: "catalog", catalogId: "apple-calendar" };
    expect(accepts({ type: "plugins.install", source })).toBe(true);
    expect(accepts({ type: "plugins.install", source, deviceId: studio })).toBe(true);
    expect(accepts({ type: "plugins.update", pluginId: "app_1" })).toBe(true);
  });

  it("has one way to say what agents may do with it", () => {
    expect(accepts({ type: "plugins.access.set", pluginId: "app_1", access: "off" })).toBe(false);
    const change = {
      kind: "plugin",
      pluginId: "app_1",
      source: { kind: "plugin" },
      rule: "refuse",
    };
    expect(accepts({ type: "access.set", change })).toBe(true);
  });
});
