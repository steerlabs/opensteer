import { createId, AppIdSchema, RunnerIdSchema, type AppId, type RunnerId } from "@opensteer/core";
import {
  AppRuntimeSpecSchema,
  HostAppRequestSchema,
  HostAppsSyncSchema,
  pluginServersPhoneReason,
  pluginServersUpdateReason,
  RunnerConnectionIdSchema,
  type AppRuntimeSpec,
} from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { PluginTunnel, type PluginRunnerConnection, type PluginRunners } from "./plugin-tunnel.js";

/**
 * Kept for 0.1.808. A 0.1.808 Runner's `AppRuntimeSpecSchema` and `HostAppRequestSchema` are this
 * tree's strict objects without the fields this tree added
 * (`git show desktop-v0.1.808:packages/protocol/src/apps.ts`), and a frame it cannot parse ends
 * its connection and the work on it. A Runner that does not advertise `plugin-servers-v1` is
 * therefore sent nothing it would refuse.
 */
const releasedSpec = AppRuntimeSpecSchema.omit({
  targetRunnerId: true,
  snapshotDigest: true,
  packageSource: true,
  prepare: true,
});
const releasedStop = HostAppRequestSchema.options[2].omit({
  removePrepared: true,
  removeData: true,
});
const releasedSync = HostAppsSyncSchema.extend({
  apps: HostAppsSyncSchema.shape.apps.element.extend({ spec: releasedSpec }).array().max(500),
});

const secondMac: RunnerId = RunnerIdSchema.parse("rnr_22222222-2222-4222-8222-222222222222");
const appId: AppId = AppIdSchema.parse("app_0b1c2d3e-4f50-4617-8899-aabbccddeeff");
const agentHome = {
  computerId: RunnerIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111"),
  path: "/Users/person/Opensteer",
};
const spec: AppRuntimeSpec = {
  appId,
  version: 1,
  generation: 1,
  port: 50_000,
  folder: { ...agentHome, path: "/Users/person/Opensteer/plugins/notes" },
  command: "node server.js",
  agentHome,
  targetRunnerId: secondMac,
  snapshotDigest: "a".repeat(64),
};

function tunnel(options: { readonly withoutPluginServers?: boolean; readonly phone?: true }) {
  const sent: { readonly type: string; readonly [key: string]: unknown }[] = [];
  const connection: PluginRunnerConnection = {
    connectionId: RunnerConnectionIdSchema.parse("rcn_99999999-9999-4999-8999-999999999999"),
    bootId: "rbt_22222222-2222-4222-8222-222222222222",
    signal: new AbortController().signal,
    ...(options.phone ? { phone: true as const } : {}),
    ...(options.withoutPluginServers ? { withoutPluginServers: pluginServersUpdateReason } : {}),
  };
  const runners: PluginRunners = {
    appConnection: () => connection,
    requestApp: async (_computerId, _connectionId, request) => {
      sent.push(request);
      return { ok: true, generation: 1, port: 50_000 } as never;
    },
    syncApps: async (_computerId, _connectionId, request) => {
      sent.push(request);
      return { ok: true, requestId: request.requestId } as never;
    },
  };
  return { connection, sent, tunnel: new PluginTunnel(runners, () => ({ token: "package" })) };
}

describe("a plugin server on a 0.1.808 Runner (kept for 0.1.808)", () => {
  it("sends it no start or connect, and says to update it", async () => {
    const { connection, sent, tunnel: plugins } = tunnel({ withoutPluginServers: true });
    await expect(
      plugins.start(connection, spec, new AbortController().signal),
    ).rejects.toMatchObject({ message: pluginServersUpdateReason });
    await expect(plugins.connect(spec, new AbortController().signal)).rejects.toMatchObject({
      message: pluginServersUpdateReason,
    });
    expect(sent).toEqual([]);
  });

  it("stops what it runs with an empty list, which it reads", async () => {
    const { connection, sent, tunnel: plugins } = tunnel({ withoutPluginServers: true });
    await plugins.sync(secondMac, connection, [{ spec, desiredState: "stopped" }]);
    expect(sent).toHaveLength(1);
    expect(releasedSync.omit({ fence: true }).safeParse(sent[0]).error?.issues ?? []).toEqual([]);
    expect(sent[0]).toMatchObject({ type: "host.apps.sync", apps: [] });
  });

  it("only stops it, and says its data stays until it updates", async () => {
    const { connection, sent, tunnel: plugins } = tunnel({ withoutPluginServers: true });
    await plugins.stop(secondMac, connection, appId, 1, { removePrepared: true });
    await expect(
      plugins.stop(secondMac, connection, appId, 1, { removeData: true }),
    ).rejects.toMatchObject({
      reason: "data_removal_failed",
      message: "Update this computer to remove this plugin's data.",
    });
    expect(sent).toHaveLength(2);
    for (const request of sent)
      expect(releasedStop.omit({ fence: true }).safeParse(request).error?.issues ?? []).toEqual([]);
  });

  it("sends a Runner of this tree the start, sync and cleanup as they are", async () => {
    const { connection, sent, tunnel: plugins } = tunnel({});
    await plugins.start(connection, spec, new AbortController().signal);
    await plugins.sync(secondMac, connection, [{ spec, desiredState: "running" }]);
    await plugins.stop(secondMac, connection, appId, 1, { removeData: true });
    expect(sent.map(({ type }) => type)).toEqual([
      "host.app.start",
      "host.apps.sync",
      "host.app.stop",
    ]);
    expect(sent[0]).toMatchObject({ spec: { targetRunnerId: secondMac, packageSource: {} } });
    expect(sent[2]).toMatchObject({ removeData: true });
  });
});

describe("a plugin server on a phone", () => {
  it("refuses start and connect with the permanent phone refusal and syncs an empty list", async () => {
    const { connection, sent, tunnel: plugins } = tunnel({ phone: true });
    await expect(
      plugins.start(connection, spec, new AbortController().signal),
    ).rejects.toMatchObject({ message: pluginServersPhoneReason });
    await expect(plugins.connect(spec, new AbortController().signal)).rejects.toMatchObject({
      message: pluginServersPhoneReason,
    });
    expect(sent).toEqual([]);
    await plugins.sync(secondMac, connection, [{ spec, desiredState: "running" }]);
    expect(sent).toEqual([expect.objectContaining({ type: "host.apps.sync", apps: [] })]);
  });
});

it("never sends a private preview to an older Runner or treats it as a plugin", async () => {
  const { tunnel: hub, sent } = tunnel({});
  await expect(
    hub.connect(
      { appId, preview: true, threadId: createId("thread"), targetRunnerId: secondMac, port: 5173 },
      AbortSignal.timeout(500),
    ),
  ).rejects.toThrow("Update");
  expect(sent).toEqual([]);
});
