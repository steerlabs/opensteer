import { DeviceIdSchema, type DeviceId } from "@opensteer/core";
import type { MachineSummary, PluginInstallationView, PluginServerView } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { HostClientRequestError, unwrapRpcResult } from "../host/index.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPlugins } from "../mock/mock-plugins.js";
import {
  pluginComputersLabel,
  pluginServerRefusalText,
  pluginServerView as view,
} from "./server.js";

const studioId = DeviceIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111");
const laptopId = DeviceIdSchema.parse("rnr_33333333-3333-4333-8333-333333333333");
const linuxId = DeviceIdSchema.parse("rnr_44444444-4444-4444-8444-444444444444");
const asleepId = DeviceIdSchema.parse("rnr_55555555-5555-4555-8555-555555555555");
const phoneId = DeviceIdSchema.parse("rnr_66666666-6666-4666-8666-666666666666");

const mac = { form: "laptop", platform: "macos" } as const;
const machines: Parameters<typeof view>[1] = [
  {
    id: linuxId,
    name: "Linux Box",
    kind: "computer",
    status: "online",
    device: { form: "server", platform: "linux" },
    allowedModules: ["shell"],
    access: null,
  },
  {
    id: laptopId,
    name: "MacBook Pro",
    kind: "computer",
    status: "online",
    device: mac,
    allowedModules: ["shell"],
    access: null,
  },
  {
    id: asleepId,
    name: "Asleep Mac",
    kind: "computer",
    status: "offline",
    device: mac,
    allowedModules: ["shell"],
    access: null,
  },
  {
    id: studioId,
    name: "Studio Mac",
    kind: "home",
    status: "online",
    device: mac,
    allowedModules: ["shell", "browser"],
    access: null,
  },
  {
    id: phoneId,
    name: "Alex's iPhone",
    kind: "phone",
    status: "online",
    device: { form: "phone", platform: "ios" },
    allowedModules: ["integrations"],
    access: null,
  },
];
const place = (
  deviceId: DeviceId,
  name: string,
  overrides: Partial<PluginInstallationView> = {},
): PluginInstallationView => ({
  deviceId,
  name,
  version: 1,
  state: "running",
  desiredState: "running",
  lastError: null,
  permissions: [],
  channel: null,
  refusal: null,
  ...overrides,
});
const server = (
  installations: PluginInstallationView[],
  overrides: Partial<PluginServerView> = {},
): PluginServerView => ({
  kind: "launch",
  app: null,
  platforms: null,
  multiple: true,
  secretCount: 2,
  installations,
  ...overrides,
});
const pluginServerView = (value: PluginServerView, hereId: string | null = null, chosen = 1) =>
  view(value, machines, hereId, { chosenVersion: chosen });

describe("pluginServerView", () => {
  it("shows each computer with its state, its own reason and its controls", () => {
    const screen = pluginServerView(
      server([
        place(studioId, "Studio Mac"),
        place(laptopId, "MacBook Pro", { state: "failed", lastError: "Missing API key" }),
      ]),
    );
    expect(screen.rows).toMatchObject([
      {
        deviceId: studioId,
        name: "Studio Mac",
        listed: true,
        status: { label: "Running", tone: "ok" },
        controls: { start: false, stop: true },
        canRemove: true,
      },
      {
        deviceId: laptopId,
        name: "MacBook Pro",
        status: { label: "Failed", tone: "bad" },
        lastError: "Missing API key",
        controls: { start: true, stop: true },
        canRemove: true,
      },
    ]);
    expect(screen.secrets).toBe(true);
    // Only a computer that is there now can start it, and never a phone.
    expect(screen.placement).toMatchObject({
      mode: "add",
      label: "Add to another computer",
      buttonLabel: "Add",
      targets: [{ deviceId: linuxId, name: "Linux Box" }],
    });
  });

  it("only stops and removes one the Home lets nothing of run", () => {
    const screen = view(
      server([
        place(studioId, "Studio Mac"),
        place(laptopId, "MacBook Pro", { state: "stopped", desiredState: "stopped" }),
      ]),
      machines,
      null,
      { chosenVersion: 1, refused: "Not allowed by Acme." },
    );
    expect(screen.rows.map(({ canRemove, controls }) => ({ canRemove, ...controls }))).toEqual([
      { canRemove: true, start: false, stop: true },
      { canRemove: true, start: false, stop: false },
    ]);
    expect(screen).toMatchObject({ placement: null, secrets: false });
  });

  it("puts a Mac app on any Mac, there or not, the one the person is at first", () => {
    const app = {
      kind: "app",
      app: { bundleId: "com.opensteer.plugin.apple-messages", name: "Opensteer Messages" },
      platforms: ["macos"],
      secretCount: 0,
    } satisfies Partial<PluginServerView>;
    const none = pluginServerView(server([], app), laptopId);
    expect(none.placement?.targets.map(({ name }) => name)).toEqual([
      "MacBook Pro",
      "Studio Mac",
      "Asleep Mac",
    ]);
    // The Mac opens it when it is used, so there is nothing for the person to run.
    const one = pluginServerView(server([place(studioId, "Studio Mac")], app));
    expect(one.rows[0]).toMatchObject({
      status: { label: "Ready", tone: "ok" },
      controls: { start: false, stop: false },
      canRemove: false,
    });
    expect(one.secrets).toBe(false);
  });

  it("says No access of a computer set to it, whatever the plugin is doing there", () => {
    const off = machines.map((machine) =>
      machine.id === studioId
        ? { ...machine, access: { policy: { use: false } } as MachineSummary["access"] }
        : machine,
    );
    const both = server([place(studioId, "Studio Mac"), place(laptopId, "MacBook Pro")], {
      kind: "app",
    });
    expect(view(both, off, null, { chosenVersion: 1 }).rows.map(({ status }) => status)).toEqual([
      { label: "No access", tone: "muted" },
      { label: "Ready", tone: "ok" },
    ]);
  });

  it("says which computer is still on another version than the chosen one, newer or older", () => {
    const both = server([
      place(studioId, "Studio Mac", { version: 3 }),
      place(laptopId, "MacBook Pro", { version: 2 }),
    ]);
    const behind = (chosen: number) =>
      pluginServerView(both, null, chosen).rows.map((row) => row.behind);
    expect(behind(3)).toEqual([null, "Still on version 2"]);
    expect(behind(2)).toEqual(["Still on version 3", null]);
    const refused = server([
      place(studioId, "Studio Mac", {
        version: 2,
        refusal: { version: 3, reason: "Messages did not open on this Mac." },
      }),
    ]);
    expect(pluginServerView(refused, null, 3).rows[0]?.behind).toBe(
      "Still on version 2: Messages did not open on this Mac.",
    );
  });

  it("moves a server that runs in one place, and starts it where there is none yet", () => {
    const one = pluginServerView(server([place(studioId, "Studio Mac")], { multiple: false }));
    expect(one.rows[0]?.canRemove).toBe(false);
    expect(one.placement).toMatchObject({
      mode: "move",
      label: "Run on another computer",
      buttonLabel: "Move",
      targets: [{ name: "Linux Box" }, { name: "MacBook Pro" }],
    });
    const none = pluginServerView(server([], { multiple: false }));
    expect(none).toMatchObject({
      rows: [],
      secrets: false,
      placement: { mode: "add", label: "Run on a computer", buttonLabel: "Add" },
    });
  });

  it("keeps a computer that was removed in the list, without a page to open", () => {
    const gone = DeviceIdSchema.parse("rnr_77777777-7777-4777-8777-777777777777");
    expect(pluginServerView(server([place(gone, "Old Mac")])).rows[0]).toMatchObject({
      name: "Old Mac",
      listed: false,
    });
  });
});

describe("pluginServerRefusalText and summary labels", () => {
  it("extracts Home refusal reasons and ignores raw or internal failures", () => {
    const platformRefusal = new HostClientRequestError({
      code: "conflict",
      message: "This plugin runs on macos. Choose a compatible computer.",
      provenance: "host",
      status: 409,
    });
    const offlineRefusal = new HostClientRequestError({
      code: "runner_offline",
      message: "That computer is offline. Retry when it is online. This start was not queued.",
      provenance: "host",
      status: 503,
    });
    const internalError = new HostClientRequestError({
      code: "internal",
      message: "SQL syntax error",
      provenance: "host",
      status: 500,
    });
    const invalidRequest = new HostClientRequestError({
      code: "bad_request",
      reason: "invalid-request",
      message: "ZodError: expected string",
      provenance: "host",
      status: 400,
    });
    expect(pluginServerRefusalText(platformRefusal)).toBe(
      "This plugin runs on macos. Choose a compatible computer.",
    );
    expect(pluginServerRefusalText(offlineRefusal)).toBe(
      "That computer is offline. Retry when it is online. This start was not queued.",
    );
    expect(pluginServerRefusalText(internalError)).toBeNull();
    expect(pluginServerRefusalText(invalidRequest)).toBeNull();
    expect(pluginServerRefusalText(new Error("boom"))).toBeNull();
  });

  it("says which computer a plugin is on, or how many", () => {
    const studio = place(studioId, "Studio Mac");
    expect(pluginComputersLabel(null)).toBeNull();
    expect(pluginComputersLabel(server([]))).toBeNull();
    expect(pluginComputersLabel(server([studio]))).toBe("Studio Mac");
    expect(pluginComputersLabel(server([studio, place(laptopId, "MacBook Pro")]))).toBe(
      "2 computers",
    );
  });
});

describe("MockHostClient multi-installation plugin commands", () => {
  it("installs, starts/stops per device, sets secrets per device, and uninstalls", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    try {
      await client.load();
      await client.dispatch({
        type: "plugins.server.install",
        pluginId: "plg_notes_search",
        deviceId: laptopId,
        idempotencyKey: "install-laptop",
      });
      const detail = unwrapRpcResult(
        await client.rpc["plugins.get"]({ pluginId: "plg_notes_search" }),
      );
      expect(detail.plugin.server?.multiple).toBe(true);
      expect(detail.plugin.server?.installations.map((row) => row.deviceId)).toEqual([
        studioId,
        laptopId,
      ]);

      await client.dispatch({
        type: "plugins.server.stop",
        pluginId: "plg_notes_search",
        deviceId: laptopId,
        idempotencyKey: "stop-laptop",
      });
      const afterStop = unwrapRpcResult(
        await client.rpc["plugins.get"]({ pluginId: "plg_notes_search" }),
      );
      expect(
        afterStop.plugin.server?.installations.map((row) => [row.deviceId, row.state]),
      ).toEqual([
        [studioId, "running"],
        [laptopId, "stopped"],
      ]);

      await client.dispatch({
        type: "plugins.server.secrets.set",
        pluginId: "plg_notes_search",
        deviceId: laptopId,
        secrets: { NOTES_TOKEN: "secret-laptop" },
        idempotencyKey: "secrets-laptop",
      });
      const laptopSecrets = unwrapRpcResult(
        await client.rpc["plugins.server.secrets.list"]({
          pluginId: "plg_notes_search",
          deviceId: laptopId,
        }),
      );
      const studioSecrets = unwrapRpcResult(
        await client.rpc["plugins.server.secrets.list"]({
          pluginId: "plg_notes_search",
          deviceId: studioId,
        }),
      );
      expect(laptopSecrets.secrets).toEqual([
        expect.objectContaining({ name: "NOTES_TOKEN", stored: true }),
      ]);
      expect(studioSecrets.secrets).toEqual([
        expect.objectContaining({ name: "NOTES_TOKEN", stored: false }),
      ]);
      await expect(
        client.rpc["plugins.server.secrets.list"]({ pluginId: "plg_notes_search" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "bad_request" },
      });

      await client.dispatch({
        type: "plugins.server.uninstall",
        pluginId: "plg_notes_search",
        deviceId: laptopId,
        idempotencyKey: "uninstall-laptop",
      });
      const afterUninstall = unwrapRpcResult(
        await client.rpc["plugins.get"]({ pluginId: "plg_notes_search" }),
      );
      expect(afterUninstall.plugin.server?.installations.map((row) => row.deviceId)).toEqual([
        studioId,
      ]);
      // Ferry tracker is a start server and therefore reports multiple: false.
      const startDetail = unwrapRpcResult(
        await client.rpc["plugins.get"]({
          pluginId: "app_10000000-0000-4000-8000-000000000002",
        }),
      );
      expect(startDetail.plugin.server?.multiple).toBe(false);
    } finally {
      client.dispose();
    }
  });

  it("moves a single-computer sandbox plugin on plugins.server.install and reports multiple: false", async () => {
    const mock = new MockPlugins({ changed: () => {}, accountLinked: () => {} });
    const base = mock.find("plg_notes_search")!;
    mock.plugins.push({
      ...base,
      id: "plg_sandbox_server",
      name: "Sandbox server",
      sandbox: true,
      server: { ...base.server! },
    });
    const detail = mock.detail(mock.find("plg_sandbox_server")!);
    expect(detail.plugin.server?.multiple).toBe(false);
    await mock.command({
      type: "plugins.server.install",
      pluginId: "plg_sandbox_server",
      deviceId: laptopId,
      idempotencyKey: "sandbox-move",
    });
    expect(
      mock
        .detail(mock.find("plg_sandbox_server")!)
        .plugin.server?.installations.map((r) => r.deviceId),
    ).toEqual([laptopId]);
  });
});
