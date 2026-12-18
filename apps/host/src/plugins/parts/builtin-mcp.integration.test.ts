import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  createDatabase,
  IntegrationPlatformStore,
  requireSelfDeviceId,
  setAccessRule,
} from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import { RunnerAuxiliaryStreamIdSchema } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import { accessView } from "../../access/access-view.js";
import { ComputerAppHub } from "../../computer-apps/computer-app-hub.js";
import { DeviceService } from "../../devices/device-service.js";
import { BuiltinMcp } from "./builtin-mcp.js";

it("uses the device's tools across access edits, calls, reconnect and downgrade", async (test) => {
  const clone = await cloneTestDatabase("host");
  const db = createDatabase({ connectionString: clone.url });
  test.onTestFinished(async () => {
    await db.destroy();
    await clone.drop();
  });
  const { runnerId, userId } = await seedPersonalFixture(db, "/tmp/builtin-mcp");
  const deviceId = await requireSelfDeviceId(db, runnerId);
  await db.updateTable("devices").set({ platform: "macos" }).where("id", "=", deviceId).execute();
  const pluginId = "apple-calendar";
  const edit = async (rule: "allow" | "ask") => {
    const idempotencyKey = randomUUID();
    const change = {
      kind: "plugin" as const,
      pluginId,
      source: { kind: "device" as const, deviceId },
      rule,
    };
    await setAccessRule(
      db,
      { type: "access.set", idempotencyKey, change },
      {
        ownerUserId: userId,
        identity: {
          type: "access.set",
          idempotencyKey,
          requestedBy: userId,
          authoritySource: { kind: "person" },
          request: { change },
        },
      },
    );
  };
  await db
    .updateTable("runners")
    .set({
      capabilities: sql`'["builtin-plugins-v1"]'::jsonb`,
      moduleDescriptors: sql`'{"integrations":{"platform":"darwin","protocolVersion":2}}'::jsonb`,
    })
    .where("id", "=", runnerId)
    .execute();
  await edit("allow");
  const hub = new ComputerAppHub({
    knownDefinitionIds: () => new Set([pluginId]),
    onChanged: () => {},
  });
  const peer = {
    connection: RunnerAuxiliaryStreamIdSchema.parse("rax_" + randomUUID()),
    build: "1",
    capable: true,
  };
  vi.spyOn(hub, "builtinPeer").mockImplementation(() => peer);
  const sent: string[] = [];
  let code: string | undefined;
  const opens = vi.spyOn(hub, "openMcpSession").mockImplementation(async (input) => {
    expect(input.launch.type).toBe("builtin");
    expect(input.secrets).toEqual({});
    return {
      close: async () => {},
      send: async (payload) => {
        const message = JSONRPCMessageSchema.parse(payload);
        if (!("method" in message) || !("id" in message)) return;
        sent.push(message.method);
        const result =
          message.method === "initialize"
            ? {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: pluginId, version: peer.build },
              }
            : message.method === "tools/list"
              ? {
                  tools: [
                    {
                      name: "from_device_" + peer.build,
                      title: "From device",
                      description: "Read",
                      inputSchema: { type: "object" },
                      outputSchema: {
                        type: "object",
                        properties: { success: { type: "boolean" } },
                        required: ["success"],
                      },
                      annotations: { readOnlyHint: true },
                    },
                  ],
                }
              : {
                  content: [{ type: "text", text: "answer" }],
                  isError: !!code,
                  structuredContent: code
                    ? { error: { code, message: "Allow Calendar.", remedy: "calendars" } }
                    : { success: true },
                };
        input.onmessage({ id: message.id, jsonrpc: "2.0", result });
      },
    };
  });
  const store = new IntegrationPlatformStore(db);
  const builtins = new BuiltinMcp(db, hub);
  const service = new DeviceService({
    builtins,
    computerApps: hub,
    store,
    definitions: deviceDefinitions,
    servers: { endRun: () => {} },
    onConnectionsChanged: () => {},
    listConnections: async () => [],
    isRunnerConnected: () => true,
  });
  const list = store.listCallableTools.bind(store);
  vi.spyOn(store, "listCallableTools").mockImplementation(() =>
    list({ kind: "person", ownerUserId: userId }),
  );
  const calendar = async () =>
    (await list({ kind: "person", ownerUserId: userId })).filter(
      (t) => t.installation.name === pluginId,
    );
  expect(await calendar()).toEqual([]);
  const caller = { run: null, agentBindingId: "test", authorize: vi.fn(async () => {}) };
  await builtins.refresh(runnerId);
  expect((await calendar()).map((t) => t.tool.name)).toEqual(["from_device_1"]);
  const previous = (await calendar())[0]!;
  await edit("ask");
  expect(await calendar()).toEqual([]);
  expect(
    (await accessView(db, userId)).plugins.find((p) => p.pluginId === pluginId)?.tools,
  ).toEqual([{ name: "from_device_1", title: "From device", readOnly: true }]);
  await edit("allow");
  const tool = (await calendar())[0]!;
  expect(tool.grant.connectionId).toBe(previous.grant.connectionId);
  const count = opens.mock.calls.length;
  expect(await service.callTool(tool, {}, caller)).toMatchObject({
    structuredContent: { success: true },
  });
  code = "permission-required";
  expect(await service.callTool(tool, {}, caller)).toMatchObject({
    isError: true,
    content: [{ text: "Allow Calendar on Hosting computer." }],
  });
  code = "invalid-arguments";
  expect(await service.callTool(tool, {}, caller)).toMatchObject({
    isError: true,
    content: [{ text: "Allow Calendar." }],
  });
  expect(caller.authorize).toHaveBeenCalledTimes(3);
  await expect(
    service.callTool(
      tool,
      {},
      {
        ...caller,
        authorize: async () => {
          throw new Error("revoked");
        },
      },
    ),
  ).rejects.toThrow("revoked");
  expect(sent.filter((m) => m === "tools/call")).toHaveLength(3);
  expect(opens).toHaveBeenCalledTimes(count);
  // Turning a device's access off ends its sessions. Every call made once it is on again is
  // answered, the ones that arrive while the plugin's session is still opening too.
  code = undefined;
  for (const [{ launch, onclose }] of opens.mock.calls.slice())
    if (launch.type === "builtin" && launch.pluginId === pluginId) onclose(null);
  const together = await Promise.all([
    service.callTool(tool, {}, caller),
    service.callTool(tool, {}, caller),
  ]);
  expect(together).toMatchObject([
    { structuredContent: { success: true } },
    { structuredContent: { success: true } },
  ]);
  expect(opens).toHaveBeenCalledTimes(count + 1);
  peer.build = "2";
  peer.connection = RunnerAuxiliaryStreamIdSchema.parse("rax_" + randomUUID());
  await builtins.refresh(runnerId);
  expect((await calendar()).map((t) => t.tool.name)).toEqual(["from_device_2"]);
  expect(sent.filter((m) => m === "tools/list")).toHaveLength(count * 2 + 1);
  peer.capable = false;
  await db
    .updateTable("runners")
    .set({ capabilities: sql`'[]'::jsonb` })
    .where("id", "=", runnerId)
    .execute();
  await builtins.refresh(runnerId);
  expect(opens).toHaveBeenCalledTimes(count * 2 + 1);
  expect(await calendar()).toEqual([]);
  await expect(service.callTool(tool, {}, caller)).rejects.toThrow("Update Opensteer on this Mac");
  expect(
    await db
      .selectFrom("integrationTools")
      .select("id")
      .where("connectionId", "=", tool.grant.connectionId!)
      .execute(),
  ).toEqual([]);
  hub.close();
});
