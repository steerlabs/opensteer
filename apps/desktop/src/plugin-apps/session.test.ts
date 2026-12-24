import { once } from "node:events";
import { createServer, connect, type AddressInfo, type Socket } from "node:net";
import {
  LengthPrefixedJsonReader,
  encodeLengthPrefixedJson,
} from "@opensteer/shared/lengthPrefixedJson";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { PluginAppError } from "./plugin-apps.js";
import { servePluginAppSession, type PluginAppsPort } from "./session.js";

const calendar = "com.opensteer.plugin.apple-calendar";
const launch = {
  build: 1,
  bundleId: calendar,
  name: "Opensteer Calendar",
  sha256: "a".repeat(64),
  size: 10,
  type: "mac-app",
  url: "https://catalog.opensteer.com/blobs/a.zip",
} as const;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function harness() {
  // The app's end of its socket.
  const received: unknown[] = [];
  let app: Socket | undefined;
  const server = createServer((socket) => {
    app = socket;
    const reader = new LengthPrefixedJsonReader(1_000_000);
    socket.on("data", (chunk: Buffer) => received.push(...reader.push(chunk)));
    socket.on("error", () => undefined);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const apps = {
    open: vi.fn<PluginAppsPort["open"]>(async () => {
      const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
      await once(socket, "connect");
      return socket;
    }),
    prepare: vi.fn<PluginAppsPort["prepare"]>(async () => undefined),
    refused: vi.fn<PluginAppsPort["refused"]>(async () => undefined),
    remove: vi.fn<PluginAppsPort["remove"]>(async () => undefined),
    state: vi.fn<PluginAppsPort["state"]>(async () => ({})),
  };
  const bridge = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  bridge.on("connection", (socket) => servePluginAppSession(socket, apps));
  await once(bridge, "listening");
  const runner = new WebSocket(`ws://127.0.0.1:${(bridge.address() as AddressInfo).port}`);
  const messages: unknown[] = [];
  runner.on("message", (raw: Buffer) => messages.push(JSON.parse(raw.toString("utf8"))));
  await once(runner, "open");
  cleanups.push(() => {
    runner.terminate();
    bridge.close();
    app?.destroy();
    server.close();
  });
  return {
    app: () => app!,
    apps,
    closed: once(runner, "close"),
    messages,
    received,
    say: (message: unknown) => app!.write(encodeLengthPrefixedJson(message, 1_000_000)),
    send: (message: unknown) => runner.send(JSON.stringify(message)),
    until: async (count: number) =>
      await vi.waitFor(() => expect(messages.length).toBeGreaterThanOrEqual(count)),
    runner,
  };
}

it("carries each message as it is, and nothing of the desktop's or the channel's", async () => {
  const h = await harness();
  h.send({ launch });
  await h.until(1);
  expect(h.messages).toEqual([{ opened: true }]);
  expect(h.apps.open).toHaveBeenCalledExactlyOnceWith({ launch });
  const call = {
    id: 2,
    jsonrpc: "2.0",
    method: "tools/call",
    params: { _meta: { "opensteer/deadline": 5 }, arguments: { title: "é" }, name: "create_event" },
  };
  const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } };
  h.send(call);
  for (const [id, method] of [
    "opensteer/quit",
    "opensteer/permissions/request",
    "imessage/send",
    "logging/setLevel",
  ].entries())
    h.send({ id: 10 + id, jsonrpc: "2.0", method });
  h.send({ jsonrpc: "2.0", method: "opensteer/quit" });
  h.send(cancel);
  await h.until(5);
  await vi.waitFor(() => expect(h.received).toHaveLength(2));
  expect(h.received).toEqual([call, cancel]);
  expect(h.messages.slice(1)).toEqual(
    [10, 11, 12, 13].map((id) => ({
      error: { code: -32_601, message: expect.any(String) },
      id,
      jsonrpc: "2.0",
    })),
  );
  const answer = { id: 2, jsonrpc: "2.0", result: { content: [], isError: false } };
  h.say(answer);
  await h.until(6);
  expect(h.messages[5]).toEqual(answer);
  expect(h.apps.refused).not.toHaveBeenCalled();
});

it("prepares a version without opening it, and carries nothing for that", async () => {
  const h = await harness();
  h.send({ launch, prepare: true });
  await h.until(1);
  expect(h.messages).toEqual([{ opened: true }]);
  expect(h.apps.prepare).toHaveBeenCalledExactlyOnceWith(launch);
  expect(h.apps.open).not.toHaveBeenCalled();
  h.send({ id: 1, jsonrpc: "2.0", method: "tools/list" });
  await h.closed;
  expect(h.messages).toHaveLength(1);

  const refused = await harness();
  refused.apps.prepare.mockRejectedValueOnce(new PluginAppError("It is not Opensteer’s."));
  refused.send({ launch, prepare: true });
  await refused.closed;
  expect(refused.messages).toEqual([{ error: { message: "It is not Opensteer’s." } }]);
});

it("gives the chat channel its own methods and no tool", async () => {
  const h = await harness();
  h.send({ channel: "imessage", launch });
  await h.until(1);
  h.send({ id: 1, jsonrpc: "2.0", method: "tools/call" });
  h.send({ id: 2, jsonrpc: "2.0", method: "imessage/account", params: {} });
  await h.until(2);
  await vi.waitFor(() => expect(h.received).toHaveLength(1));
  expect(h.received).toMatchObject([{ id: 2, method: "imessage/account" }]);
  expect(h.messages[1]).toMatchObject({ error: { code: -32_601 }, id: 1 });
});

it("has the app's permissions read again when it refuses for want of one", async () => {
  const h = await harness();
  h.send({ launch });
  await h.until(1);
  const refusal = {
    content: [],
    isError: true,
    structuredContent: {
      error: { code: "permission-required", message: "Off.", permission: "calendars" },
    },
  };
  h.say({ id: 1, jsonrpc: "2.0", result: refusal });
  h.say({ id: 2, jsonrpc: "2.0", result: refusal });
  await h.until(3);
  expect(h.apps.refused).toHaveBeenCalledExactlyOnceWith(calendar);
  // The channel's calls are refused as errors.
  h.say({
    id: 3,
    jsonrpc: "2.0",
    error: {
      code: -32_000,
      data: { code: "permission-required", permission: "contacts" },
      message: "Off.",
    },
  });
  await h.until(4);
  expect(h.apps.refused).toHaveBeenCalledTimes(2);
});

it("says in the desktop's words why the app is not there, and nothing of its own failures", async () => {
  for (const [error, message] of [
    [
      new PluginAppError("Opensteer Calendar needs macOS 26.0 or later."),
      "Opensteer Calendar needs macOS 26.0 or later.",
    ],
    [new Error("ENOENT /Users/me"), "The plugin's app did not start."],
  ] as const) {
    const h = await harness();
    h.apps.open.mockRejectedValueOnce(error);
    h.send({ launch });
    await h.closed;
    expect(h.messages).toEqual([{ error: { message } }]);
  }
});

it("ends with either side, and before it began when nothing sensible opened it", async () => {
  const left = await harness();
  left.send({ launch });
  await left.until(1);
  left.app().destroy();
  await left.closed;

  const gone = await harness();
  gone.send({ launch });
  await gone.until(1);
  const appClosed = once(gone.app(), "close");
  gone.runner.close();
  await appClosed;

  for (const first of [{ launch: { ...launch, bundleId: "com.apple.Notes" } }, [], "hello"]) {
    const h = await harness();
    h.send(first);
    await h.closed;
    expect(h.apps.open).not.toHaveBeenCalled();
  }

  const early = await harness();
  early.apps.open.mockReturnValueOnce(new Promise(() => undefined));
  early.send({ launch });
  early.send({ id: 1, jsonrpc: "2.0", method: "tools/list" });
  await early.closed;
});
