/**
 * The plugins that come with a device, across the two languages: what the production Swift
 * responder and the iPhone's sessions send, read by the MCP SDK and by the Home's own parsing.
 * The Mac's helper answers with the same responder.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  InitializeResultSchema,
  JSONRPCMessageSchema,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import {
  AppleDataPluginsMcpParamsSchema,
  HostIntegrationsMcpCloseSchema,
  HostIntegrationsMcpMessageSchema,
  HostIntegrationsMcpOpenSchema,
  RunnerIntegrationsMcpClosedSchema,
  RunnerIntegrationsMcpMessageSchema,
  RunnerIntegrationsMcpOpenedSchema,
} from "@opensteer/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import {
  macPluginTools,
  SwiftHelperError,
  swiftPluginResponse,
} from "../../runtime/swift-plugin-responder.test-support.js";
import { callDeviceTool, listDeviceTools } from "./builtin-mcp-wire.js";

// Built before this test, as in `tests/iphone-apps-wire.test.ts`.
const executable = fileURLToPath(
  new URL(
    "../../../../mobile/modules/iphone-apps/ios/.build/debug/IphoneAppsVectors",
    import.meta.url,
  ),
);
const fence = {
  auxiliaryStreamId: "rax_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  bootId: "rbt_33333333-3333-4333-8333-333333333333",
  connectionGeneration: 3,
  connectionId: "rcn_99999999-9999-4999-8999-999999999999",
  connectionLeaseId: "rls_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  module: "integrations" as const,
  runnerId: "rnr_44444444-4444-4444-8444-444444444444",
};
const frameSchema = z.discriminatedUnion("type", [
  RunnerIntegrationsMcpOpenedSchema,
  RunnerIntegrationsMcpMessageSchema,
  RunnerIntegrationsMcpClosedSchema,
]);
type Frame = z.infer<typeof frameSchema>;
const wireMessage = AppleDataPluginsMcpParamsSchema.shape.message;

/** The phone's end: frames the Home would write in, and the phone's own out. */
function phone() {
  if (!existsSync(executable))
    throw new Error(
      `IphoneAppsVectors binary not found at ${executable}. Build it first with: ` +
        "swift build --package-path apps/mobile/modules/iphone-apps/ios --product IphoneAppsVectors",
    );
  const child = spawn(executable, ["mcp"], { stdio: ["pipe", "pipe", "inherit"] });
  onTestFinished(() => void child.kill());
  const received: Frame[] = [];
  const waiting: ((frame: Frame) => void)[] = [];
  let onframe: ((frame: Frame) => void) | undefined;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const frame = frameSchema.parse(JSON.parse(line));
    expect(frame).toMatchObject(fence);
    if (onframe) onframe(frame);
    else if (waiting.length) waiting.shift()!(frame);
    else received.push(frame);
  });
  const write = (frame: unknown) => child.stdin.write(`${JSON.stringify(frame)}\n`);
  return {
    open: (pluginId: string, sessionId: string) =>
      write(
        HostIntegrationsMcpOpenSchema.parse({
          ...fence,
          type: "host.integrations.mcp.open",
          launch: { type: "builtin", pluginId },
          serverId: "app_11111111-1111-4111-8111-111111111111",
          sessionId,
        }),
      ),
    send: (sessionId: string, message: unknown) =>
      write(
        HostIntegrationsMcpMessageSchema.parse({
          ...fence,
          type: "host.integrations.mcp.message",
          message,
          sessionId,
        }),
      ),
    close: (sessionId: string) =>
      write(
        HostIntegrationsMcpCloseSchema.parse({
          ...fence,
          type: "host.integrations.mcp.close",
          sessionId,
        }),
      ),
    /** Its next frame, in the order it sent them. */
    next: () =>
      received.length
        ? Promise.resolve(received.shift()!)
        : new Promise<Frame>((resolve) => waiting.push(resolve)),
    listen: (listener: (frame: Frame) => void) => {
      onframe = listener;
    },
  };
}

/** An SDK client on one plugin's session, and every message that crossed it. */
async function connect(pluginId: string) {
  const device = phone();
  const sessionId = randomUUID();
  device.open(pluginId, sessionId);
  expect(await device.next()).toMatchObject({ type: "runner.integrations.mcp.opened", sessionId });
  const sent: JSONRPCMessage[] = [];
  const answered: JSONRPCMessage[] = [];
  const transport: Transport = {
    start: async () =>
      device.listen((frame) => {
        if (frame.type !== "runner.integrations.mcp.message")
          throw new Error(`The session ended: ${JSON.stringify(frame)}`);
        const message = JSONRPCMessageSchema.parse(frame.message);
        answered.push(message);
        transport.onmessage?.(message);
      }),
    send: async (message) => {
      sent.push(message);
      device.send(sessionId, message);
    },
    close: async () => void device.close(sessionId),
  };
  const client = new Client({ name: "opensteer-device", version: "1" });
  await client.connect(transport);
  return { answered, client, sent };
}

describe.runIf(process.env.OPENSTEER_IPHONE_APPS_NATIVE_TESTS === "1")(
  "the production Swift MCP responder against the Home",
  () => {
    const options = { timeout: 5_000 };
    const call = (client: Client, name: string, input: Record<string, unknown> = {}) =>
      callDeviceTool(client, { name, arguments: input }, options);

    it("agrees on a version, lists its tools and answers calls", async () => {
      const { answered, client, sent } = await connect("apple-calendar");
      expect(client.getServerVersion()).toEqual({ name: "apple-calendar", version: "0.1.999" });
      expect(client.getServerCapabilities()).toEqual({ tools: {} });
      // The client asks for the newest version it knows, which the device has to know too.
      const asked = z.object({ params: z.object({ protocolVersion: z.string() }) }).parse(sent[0]);
      expect(InitializeResultSchema.parse(resultOf(answered[0]!)).protocolVersion).toBe(
        asked.params.protocolVersion,
      );
      await client.ping(options);

      const operations = await listDeviceTools(client, options);
      expect(operations).toEqual(
        macPluginTools["apple-calendar"]!.map(({ readOnly, ...tool }) => ({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema ?? null,
          effect: readOnly ? "read" : "write",
        })),
      );

      const input = { title: "Café ✓ a/b", limit: 2, allDay: false };
      expect(await call(client, "create_event", input)).toEqual({
        kind: "ok",
        value: { operation: "create_event", arguments: input },
      });
      expect(await call(client, "list_calendars", { fail: "helper" })).toEqual({
        kind: "error",
        code: "failed",
        message: "This iPhone could not do that.",
      });
      // Nobody knows what an app did before it broke: only a read is known to have changed nothing.
      expect(await call(client, "list_calendars", { fail: "unexpected" })).toMatchObject({
        kind: "error",
        code: "failed",
      });
      expect(await call(client, "create_event", { fail: "unexpected" })).toMatchObject({
        kind: "error",
        code: "outcome-unknown",
      });
      expect(await call(client, "list_calendars", { fail: "arguments" })).toEqual({
        kind: "error",
        code: "invalid-arguments",
        message: "These arguments are wrong.",
      });
      await expect(call(client, "no_such_tool")).rejects.toMatchObject({ code: -32602 });
      await expect(
        client.request({ method: "resources/list" }, z.object({}), options),
      ).rejects.toMatchObject({ code: -32601 });

      // `notifications/initialized` had no answer, and each request exactly one.
      expect(sent.filter((message) => !("id" in message))).toEqual([
        { jsonrpc: "2.0", method: "notifications/initialized" },
      ]);
      const ids = (messages: readonly JSONRPCMessage[]) =>
        messages.flatMap((message) => ("id" in message ? [message.id] : []));
      expect(ids(answered)).toEqual(ids(sent));

      // The stand-in other Host tests use says all of this the same way.
      const stood = sent.map((message) =>
        swiftPluginResponse(
          { message: wireMessage.parse(message), pluginId: "apple-calendar" },
          macPluginTools,
          "0.1.999",
          ({ arguments: given, tool }) => {
            if (given.fail === "helper")
              throw new SwiftHelperError("failed", "This iPhone could not do that.");
            if (given.fail === "arguments")
              throw new SwiftHelperError("invalid-arguments", "These arguments are wrong.");
            if (given.fail === "unexpected")
              throw tool === "create_event"
                ? new SwiftHelperError(
                    "outcome-unknown",
                    "The request may already have taken effect.",
                  )
                : new SwiftHelperError("failed", "This iPhone could not complete that request.");
            return { operation: tool, arguments: given };
          },
        ),
      );
      expect(stood.filter((answer) => answer !== null)).toEqual(answered);
    });

    it("says what iOS has not allowed as the error the Home sets an app up from", async () => {
      const { answered, client } = await connect("apple-contacts");
      const [first] = await listDeviceTools(client, options);
      expect(await call(client, first!.name)).toEqual({
        kind: "error",
        code: "permission-required",
        message: "Contacts needs access for Opensteer in iPhone Settings.",
      });
      expect(resultOf(answered.at(-1)!)).toMatchObject({
        isError: true,
        structuredContent: { error: { remedy: "contacts" } },
      });
    });

    it("refuses a plugin it does not have, and confirms a close", async () => {
      const device = phone();
      const [unknown, calendar] = [randomUUID(), randomUUID()];
      device.open("apple-messages", unknown);
      expect(await device.next()).toEqual({
        ...fence,
        type: "runner.integrations.mcp.closed",
        sessionId: unknown,
        confirmed: true,
        error: { code: "unapproved", message: "This iPhone has no such plugin." },
      });
      device.open("apple-calendar", calendar);
      expect((await device.next()).type).toBe("runner.integrations.mcp.opened");
      device.close(calendar);
      expect(await device.next()).toEqual({
        ...fence,
        type: "runner.integrations.mcp.closed",
        sessionId: calendar,
        confirmed: true,
        error: null,
      });
    });

    it("falls back to its own version for a client newer than itself", async () => {
      const device = phone();
      const sessionId = randomUUID();
      device.open("iphone-location", sessionId);
      await device.next();
      const message = {
        jsonrpc: "2.0" as const,
        id: "first",
        method: "initialize",
        params: {
          protocolVersion: "2099-01-01",
          capabilities: {},
          clientInfo: { name: "later", version: "9" },
        },
      };
      device.send(sessionId, message);
      const answer = await device.next();
      expect(answer).toMatchObject({
        message: { id: "first", result: { protocolVersion: "2025-06-18" } },
      });
    });
  },
);

function resultOf(message: JSONRPCMessage): unknown {
  if (!("result" in message)) throw new Error(`Not a result: ${JSON.stringify(message)}`);
  return message.result;
}
