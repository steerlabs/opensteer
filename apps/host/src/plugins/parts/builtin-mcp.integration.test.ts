import { randomUUID } from "node:crypto";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { deviceThingId } from "@opensteer/core";
import { createDatabase, requireSelfDeviceId } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import { RunnerAuxiliaryStreamIdSchema } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import { OperationOutcomeUnknown } from "../../agent-work/agent-work-service.js";
import { ComputerAppHub } from "../../computer-apps/computer-app-hub.js";
import { DeviceService } from "../../devices/device-service.js";
import { chooseAccess } from "../../mcp/device-things.test-support.js";
import { iphoneFeatureTools } from "../../runtime/swift-plugin-responder.test-support.js";
import { BuiltinMcp } from "./builtin-mcp.js";

const pluginId = "calendar";
const dentist = { title: "Dentist", start: "2026-10-01T09:00", end: "2026-10-01T10:00" };

it("calls an iPhone's own feature over one session, opened by its first call", async (test) => {
  const clone = await cloneTestDatabase("host");
  const db = createDatabase({ connectionString: clone.url });
  test.onTestFinished(async () => {
    await db.destroy();
    await clone.drop();
  });
  const { runnerId, userId } = await seedPersonalFixture(db, "/tmp/builtin-mcp");
  const deviceId = await requireSelfDeviceId(db, runnerId);
  await db
    .updateTable("devices")
    .set({ platform: "ios", name: "Test iPhone" })
    .where("id", "=", deviceId)
    .execute();
  const choose = (rule: "allow" | "refuse") =>
    chooseAccess(db, userId, { kind: "calendar", deviceId, rule });
  await choose("allow");
  const hub = new ComputerAppHub({
    knownDefinitionIds: () => new Set([pluginId]),
    onChanged: () => {},
  });
  test.onTestFinished(() => hub.close());
  const stream = (capable = true) => ({
    connection: RunnerAuxiliaryStreamIdSchema.parse("rax_" + randomUUID()),
    build: "1",
    capable,
  });
  let peer: ReturnType<typeof stream> | undefined = stream();
  vi.spyOn(hub, "builtinPeer").mockImplementation(() => peer);
  const sent: string[] = [];
  const phone: { refusal?: string; quits?: true; tools: (typeof iphoneFeatureTools)[string] } = {
    tools: iphoneFeatureTools[pluginId]!,
  };
  const opens = vi.spyOn(hub, "openMcpSession").mockImplementation(async (input) => {
    expect(input.launch).toEqual({ type: "builtin", pluginId });
    expect(input.secrets).toEqual({});
    return {
      close: async () => {},
      send: async (payload) => {
        const message = JSONRPCMessageSchema.parse(payload);
        if (!("method" in message) || !("id" in message)) return;
        sent.push(message.method);
        if (message.method === "tools/call" && phone.quits) return input.onclose(null);
        const result =
          message.method === "initialize"
            ? {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: pluginId, version: "1" },
              }
            : message.method === "tools/list"
              ? {
                  tools: phone.tools.map(({ readOnly, ...tool }) => ({
                    ...tool,
                    annotations: { readOnlyHint: readOnly },
                  })),
                }
              : {
                  content: [{ type: "text", text: "answer" }],
                  isError: !!phone.refusal,
                  structuredContent: phone.refusal
                    ? { error: { code: phone.refusal, message: "Allow Calendar." } }
                    : { calendars: [] },
                };
        input.onmessage({ id: message.id, jsonrpc: "2.0", result });
      },
    };
  });
  const service = new DeviceService({
    database: db,
    builtins: new BuiltinMcp(hub),
    computerApps: hub,
    definitions: deviceDefinitions,
    servers: { endRun: () => {} },
    onConnectionsChanged: () => {},
    isRunnerConnected: () => true,
  });
  test.onTestFinished(() => service.close());
  // Whose call it is, and what its grant lends, is iphone-apps.integration.test.ts.
  vi.spyOn(service, "requesterGrant").mockResolvedValue(null);
  const caller = { run: null, agentBindingId: "test", authorize: vi.fn(async () => {}) };
  const call = (name = "list_calendars", args = {}, as = caller) =>
    service.callFeature(userId, deviceThingId(deviceId, "calendar"), name, args, as);
  const calls = () => sent.filter((method) => method === "tools/call").length;

  // Listing it opens nothing; the calls that arrive together share the one session they open.
  expect(await service.features(userId, null, false)).toHaveLength(5);
  expect(opens).not.toHaveBeenCalled();
  expect(await Promise.all([call(), call()])).toMatchObject([
    { structuredContent: { calendars: [] } },
    { structuredContent: { calendars: [] } },
  ]);
  expect(opens).toHaveBeenCalledTimes(1);

  phone.refusal = "permission-required";
  expect(await call()).toMatchObject({
    isError: true,
    content: [{ text: "Allow Calendar on Test iPhone." }],
  });
  phone.refusal = "invalid-arguments";
  expect(await call()).toMatchObject({
    isError: true,
    content: [{ text: "Allow Calendar." }],
    structuredContent: { error: { code: "invalid-arguments" } },
  });
  delete phone.refusal;
  expect(caller.authorize).toHaveBeenCalledTimes(4);

  // Nothing is sent for a caller whose authority ended, or once the person refuses the feature.
  const before = calls();
  const ended = {
    ...caller,
    authorize: vi.fn(async () => {
      throw new Error("revoked");
    }),
  };
  await expect(call("list_calendars", {}, ended)).rejects.toThrow("revoked");
  await choose("refuse");
  await expect(call()).rejects.toMatchObject({ code: "forbidden" });
  await choose("allow");
  expect(calls()).toBe(before);

  // The phone's app closes with a write under way: unknown, and never sent again. A read is safe
  // to repeat, and says so.
  phone.quits = true;
  await expect(call("create_event", dentist)).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  expect(calls()).toBe(before + 1);
  expect(await call()).toMatchObject({
    isError: true,
    content: [{ text: "Test iPhone did not answer. Try again." }],
  });
  delete phone.quits;
  const opened = opens.mock.calls.length;
  expect(await call()).toMatchObject({ structuredContent: { calendars: [] } });
  expect(opens).toHaveBeenCalledTimes(opened + 1);

  // A build without a tool, or with none of this at all, needs an update; a closed app, opening.
  phone.tools = [];
  peer = stream();
  const update = [{ text: expect.stringContaining("Update Opensteer on Test iPhone") }];
  expect(await call()).toMatchObject({ isError: true, content: update });
  peer = stream(false);
  expect(await call()).toMatchObject({ isError: true, content: update });
  peer = undefined;
  await expect(call()).rejects.toMatchObject({
    blocked: {
      message: "Test iPhone is not reachable. It works while Opensteer is open on it.",
    },
  });
});
