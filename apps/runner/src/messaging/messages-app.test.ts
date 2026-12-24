import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  startFakePluginAppBridge,
  type FakePluginAppBridge,
} from "../computer-apps/plugin-app-bridge.test-support.js";
import { MessagesApp } from "./messages-app.js";

const launch = {
  build: 1,
  bundleId: "com.opensteer.plugin.apple-messages",
  name: "Opensteer Messages",
  sha256: "a".repeat(64),
  size: 10,
  type: "mac-app",
  url: "https://catalog.opensteer.com/blobs/a.zip",
} as const;
const reply = { accountId: "account", key: "cdl_1", owner: "cha_1", text: "Hi", to: "+15550100" };
const receipt = { key: "cdl_1", sentAt: "2026-12-22T10:00:00Z" };

let desktop: FakePluginAppBridge;
beforeEach(async () => {
  desktop = await startFakePluginAppBridge();
});
afterEach(async () => desktop.close());

it("keeps one session for the channel, with the version its Mac has", async () => {
  const messages = new MessagesApp(desktop.bridge);
  messages.use(launch);
  desktop.respond = ({ id, method }) => ({
    id,
    jsonrpc: "2.0",
    result: method === "imessage/send" ? receipt : { account: null, end: null },
  });
  expect(await messages.account()).toEqual({ account: null, end: null });
  expect(await messages.send(reply)).toEqual(receipt);
  expect(desktop.opened).toEqual([{ channel: "imessage", launch }]);
  expect(desktop.received).toMatchObject([
    { method: "imessage/account" },
    { method: "imessage/send", params: { ...reply, _meta: {} } },
  ]);
  const { _meta: meta } = desktop.received[1]!.params as { _meta: Record<string, number> };
  expect(meta["opensteer/deadline"]).toBeGreaterThan(Date.now());
});

it("says a reply may have been sent whenever its answer is lost, and a read just failed", async () => {
  const messages = new MessagesApp(desktop.bridge);
  messages.use(launch);
  desktop.respond = () => {
    desktop.drop();
    return undefined;
  };
  await expect(messages.send(reply)).rejects.toMatchObject({ code: "outcome-unknown" });
  await expect(messages.account()).rejects.toMatchObject({ code: "failed" });
  // An answer that is not one says no more than none.
  desktop.respond = ({ id }) => ({ id, jsonrpc: "2.0", result: { sent: true } });
  await expect(messages.send(reply)).rejects.toMatchObject({ code: "outcome-unknown" });
  // Each opened a session of its own once the last was gone.
  expect(desktop.opened).toHaveLength(3);
});

it("sends nothing when the app cannot be opened, in the desktop's words", async () => {
  const messages = new MessagesApp(desktop.bridge);
  await expect(messages.send(reply)).rejects.toMatchObject({ code: "failed" });
  expect(desktop.opened).toEqual([]);
  messages.use(launch);
  desktop.refusal = "Opensteer Messages needs macOS 26.0 or later.";
  await expect(messages.send(reply)).rejects.toMatchObject({
    code: "failed",
    message: "Opensteer Messages needs macOS 26.0 or later.",
  });
  expect(desktop.received).toEqual([]);
});

it("passes on why the app refused, and takes a code it does not know as a failure", async () => {
  const messages = new MessagesApp(desktop.bridge);
  messages.use(launch);
  for (const [code, read] of [
    ["permission-required", "permission-required"],
    ["delivery-unconfirmed", "delivery-unconfirmed"],
    ["busy", "busy"],
    ["newer", "failed"],
  ] as const) {
    desktop.respond = ({ id }) => ({
      error: { code: -32_000, data: { code }, message: "Why." },
      id,
      jsonrpc: "2.0",
    });
    await expect(messages.send(reply)).rejects.toMatchObject({ code: read, message: "Why." });
  }
});

it("goes to another version of the app with a session of its own, once the last reply is answered", async () => {
  const messages = new MessagesApp(desktop.bridge);
  messages.use(launch);
  const asked = Promise.withResolvers<unknown>();
  const answer = Promise.withResolvers<void>();
  desktop.respond = async ({ id, method }) => {
    if (method !== "imessage/send")
      return { id, jsonrpc: "2.0", result: { account: null, end: null } };
    asked.resolve(id);
    await answer.promise;
    return { id, jsonrpc: "2.0", result: receipt };
  };
  const sending = messages.send(reply);
  await asked.promise;
  // The Mac took a new version over. Named again, it is the same one.
  const next = { ...launch, build: 2, sha256: "b".repeat(64) };
  messages.use(next);
  messages.use(next);
  expect(await messages.account()).toEqual({ account: null, end: null });
  expect(desktop.opened).toEqual([
    { channel: "imessage", launch },
    { channel: "imessage", launch: next },
  ]);
  // The reply that was on its way still hears what became of it, and only then its session ends.
  expect(desktop.sessions).toBe(2);
  answer.resolve();
  expect(await sending).toEqual(receipt);
  await vi.waitFor(() => expect(desktop.sessions).toBe(1));
  await messages.account();
  expect(desktop.opened).toHaveLength(2);

  // Going back is the same, with nothing under way.
  messages.use(launch);
  await vi.waitFor(() => expect(desktop.sessions).toBe(0));
  await messages.account();
  expect(desktop.opened.at(-1)).toEqual({ channel: "imessage", launch });
});
