import { DeviceIdSchema } from "@opensteer/core";
import type { PluginServerView } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { HostClientRequestError, unwrapRpcResult } from "../host/index.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPlugins } from "../mock/mock-plugins.js";
import {
  pluginServerComputersLabel,
  pluginServerCountLabel,
  pluginServerRefusalText,
  pluginServerView,
  type PluginServerMachine,
  type PluginServerViewInput,
} from "./server.js";

const studioId = DeviceIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111");
const laptopId = DeviceIdSchema.parse("rnr_33333333-3333-4333-8333-333333333333");
const linuxId = DeviceIdSchema.parse("rnr_44444444-4444-4444-8444-444444444444");
const offlineId = DeviceIdSchema.parse("rnr_55555555-5555-4555-8555-555555555555");
const phoneId = DeviceIdSchema.parse("rnr_66666666-6666-4666-8666-666666666666");

const machines: readonly PluginServerMachine[] = [
  { id: studioId, name: "Studio Mac", status: "online", allowedModules: ["shell", "browser"] },
  { id: laptopId, name: "MacBook Pro", status: "online", allowedModules: ["shell"] },
  { id: linuxId, name: "Linux Box", status: "online", allowedModules: ["shell"] },
  { id: offlineId, name: "Asleep Mac", status: "offline", allowedModules: ["shell"] },
  { id: phoneId, name: "Alex's iPhone", status: "online", allowedModules: ["integrations"] },
];

type ServerInput = PluginServerViewInput["server"];

function serverView(
  installations: NonNullable<PluginServerView["installations"]>,
  overrides: Partial<ServerInput> = {},
): ServerInput {
  return {
    multiple: true,
    secretCount: 2,
    installations,
    ...overrides,
  };
}

describe("pluginServerView", () => {
  it("models a single launch installation with add, remove, and one secrets row", () => {
    const view = pluginServerView({
      server: serverView([
        {
          deviceId: studioId,
          state: "running",
          desiredState: "running",
          lastError: null,
          version: 1,
        },
      ]),
      machines,
      version: 1,
    });
    expect(view.allowsMultiple).toBe(true);
    expect(view.rows).toHaveLength(1);
    expect(view.rows[0]).toMatchObject({
      deviceId: studioId,
      computer: { id: studioId, name: "Studio Mac" },
      status: { label: "Running", tone: "ok" },
      controls: { start: false, stop: true },
      canRemove: true,
    });
    expect(view.secretsMode).toBe("single");
    expect(view.singleSecretsDeviceId).toBe(studioId);
    expect(view.placement).toEqual({
      mode: "add",
      label: "Add to another computer",
      buttonLabel: "Add",
      targets: [
        { id: laptopId, name: "MacBook Pro" },
        { id: linuxId, name: "Linux Box" },
      ],
    });
  });

  it("models two launch installations with per-row state, errors, controls, and secrets", () => {
    const view = pluginServerView({
      server: serverView([
        {
          deviceId: studioId,
          state: "running",
          desiredState: "running",
          lastError: null,
          version: 2,
        },
        {
          deviceId: laptopId,
          state: "failed",
          desiredState: "running",
          lastError: "Missing API key",
          version: 2,
        },
      ]),
      machines,
      version: 2,
    });
    expect(view.rows).toHaveLength(2);
    expect(view.rows[0]).toMatchObject({
      deviceId: studioId,
      computerName: "Studio Mac",
      status: { label: "Running", tone: "ok" },
      controls: { start: false, stop: true },
      canRemove: true,
    });
    expect(view.rows[1]).toMatchObject({
      deviceId: laptopId,
      computerName: "MacBook Pro",
      status: { label: "Failed", tone: "bad" },
      lastError: "Missing API key",
      controls: { start: true, stop: true },
      canRemove: true,
    });
    expect(view.secretsMode).toBe("per-row");
    expect(view.singleSecretsDeviceId).toBeNull();
    expect(view.singleError).toBeNull();
    expect(view.hasFailure).toBe(true);
    expect(view.placement?.targets).toEqual([{ id: linuxId, name: "Linux Box" }]);
  });

  it("keeps Move without Remove when multiple is false", () => {
    const view = pluginServerView({
      server: serverView(
        [
          {
            deviceId: studioId,
            state: "running",
            desiredState: "running",
            lastError: null,
            version: 1,
          },
        ],
        { multiple: false, secretCount: 0 },
      ),
      machines,
      version: 1,
    });
    expect(view.allowsMultiple).toBe(false);
    expect(view.rows[0]?.canRemove).toBe(false);
    expect(view.placement).toEqual({
      mode: "move",
      label: "Run on another computer",
      buttonLabel: "Move",
      targets: [
        { id: laptopId, name: "MacBook Pro" },
        { id: linuxId, name: "Linux Box" },
      ],
    });

    const empty = pluginServerView({
      server: serverView([], { multiple: false }),
      machines,
      version: 1,
    });
    expect(empty.allowsMultiple).toBe(false);
    expect(empty.placement).toMatchObject({
      mode: "move",
      label: "Run on a computer",
      buttonLabel: "Add",
    });
  });

  it("handles zero installations cleanly", () => {
    const view = pluginServerView({
      server: serverView([]),
      machines,
      version: 1,
    });
    expect(view.rows).toEqual([]);
    expect(view.secretsMode).toBe("none");
    expect(view.placement).toMatchObject({
      mode: "add",
      label: "Run on a computer",
      buttonLabel: "Add",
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

  it("summarizes single vs multiple computers for plugin lists and tiles", () => {
    const one = serverView([
      {
        deviceId: studioId,
        state: "running",
        desiredState: "running",
        lastError: null,
        version: 1,
      },
    ]);
    const two = serverView([
      {
        deviceId: studioId,
        state: "running",
        desiredState: "running",
        lastError: null,
        version: 1,
      },
      {
        deviceId: laptopId,
        state: "stopped",
        desiredState: "stopped",
        lastError: null,
        version: 1,
      },
    ]);
    expect(pluginServerComputersLabel(one, [machines[0]!])).toBeNull();
    expect(pluginServerComputersLabel(one, machines)).toBe("Studio Mac");
    expect(pluginServerComputersLabel(two, machines)).toBe("2 computers");
    expect(pluginServerCountLabel(one)).toBeNull();
    expect(pluginServerCountLabel(two)).toBe("2 computers");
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
      expect(detail.server?.multiple).toBe(true);
      expect(detail.server?.installations?.map((row) => row.deviceId)).toEqual([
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
      expect(afterStop.server?.installations?.map((row) => [row.deviceId, row.state])).toEqual([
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
      expect(afterUninstall.server?.installations?.map((row) => row.deviceId)).toEqual([studioId]);
      // Ferry tracker is a start server and therefore reports multiple: false.
      const startDetail = unwrapRpcResult(
        await client.rpc["plugins.get"]({
          pluginId: "app_10000000-0000-4000-8000-000000000002",
        }),
      );
      expect(startDetail.server?.multiple).toBe(false);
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
    expect(detail.server?.multiple).toBe(false);
    await mock.command({
      type: "plugins.server.install",
      pluginId: "plg_sandbox_server",
      deviceId: laptopId,
      idempotencyKey: "sandbox-move",
    });
    expect(
      mock.detail(mock.find("plg_sandbox_server")!).server?.installations?.map((r) => r.deviceId),
    ).toEqual([laptopId]);
  });
});
