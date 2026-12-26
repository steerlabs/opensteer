import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createId } from "@opensteer/core";
import { createIntegrationId } from "@opensteer/integration-core";
import { computerUseOutOfTimeSentence } from "@opensteer/protocol";
import { createHostTransport } from "@opensteer/runner-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunFiles } from "../attachments/run-files.js";
import { LocalMcpServers, type LocalMcpFrame } from "./local-mcp-servers.js";
import { startFakePluginAppBridge } from "./plugin-app-bridge.test-support.js";
import { prepareIntegrationsModule } from "./prepare.js";

const sessionId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const bundleId = "com.opensteer.plugin.apple-messages";
const launch = {
  type: "mac-app" as const,
  bundleId,
  name: "Opensteer Messages",
  url: `https://catalog.opensteer.com/blobs/${"a".repeat(64)}.zip`,
  sha256: "a".repeat(64),
  size: 1_000,
  build: 1,
};
const run = { run: { bindingGeneration: 1, runId: createId("run") } };

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0).reverse()) await close();
});
async function temporary() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "mac-plugins-")));
  closers.push(() => rm(root, { force: true, recursive: true }));
  return root;
}

interface CallParams {
  readonly _meta?: Readonly<Record<string, unknown>>;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly name: string;
}

async function setup(
  options: {
    readonly files?: RunFiles;
    readonly home?: string;
    readonly remove?: () => Promise<void>;
  } = {},
) {
  const app = await startFakePluginAppBridge();
  closers.push(() => app.close());
  const sent: LocalMcpFrame[] = [];
  const removed: string[] = [];
  const servers = new LocalMcpServers({
    macApps: {
      bridge: app.bridge,
      homeDirectory: options.home,
      remove: async (id) => {
        await options.remove?.();
        removed.push(id);
      },
    },
  });
  servers.attach(
    async (frame) => {
      sent.push(frame);
    },
    undefined,
    options.files,
  );
  const send = (message: unknown) =>
    servers.message({ message, sessionId } as unknown as Parameters<LocalMcpServers["message"]>[0]);
  return {
    app,
    calls: () =>
      app.received
        .filter(({ method }) => method === "tools/call")
        .map(({ params }) => params as CallParams),
    open: (prepare?: true) =>
      servers.open({
        launch,
        ...(prepare ? { prepare } : {}),
        serverId: createIntegrationId("server"),
        sessionId,
      } as unknown as Parameters<LocalMcpServers["open"]>[0]),
    call: (
      id: number,
      name: string,
      args: object = {},
      meta: object = { "opensteer/timeout": 60_000 },
    ) =>
      send({
        id,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: args, name, _meta: meta },
      }),
    cancel: (requestId: number) =>
      send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } }),
    removed,
    reply: async (id: number) =>
      await vi.waitFor(() => {
        for (const frame of sent)
          if (
            frame.type === "runner.integrations.mcp.message" &&
            (frame.message as { id?: unknown }).id === id
          )
            return (frame.message as { result: Record<string, unknown> }).result;
        throw new Error(`No answer ${id}`);
      }),
    send,
    sent,
    servers,
  };
}

const value = (id: unknown, structuredContent: object) => ({
  id,
  jsonrpc: "2.0",
  result: { content: [], structuredContent },
});
const refusal = (id: unknown, code: string, message = code) => ({
  id,
  jsonrpc: "2.0",
  result: { content: [], isError: true, structuredContent: { error: { code, message } } },
});

describe("a plugin that is a Mac app", () => {
  it("opens over the desktop's bridge and carries every message as it is", async () => {
    const f = await setup();
    f.app.respond = ({ id }) => (id === undefined ? undefined : { id, jsonrpc: "2.0", result: {} });
    await f.open();
    expect(f.app.opened).toEqual([{ launch }]);
    expect(f.sent).toEqual([{ sessionId, type: "runner.integrations.mcp.opened" }]);
    const list = { id: 1, jsonrpc: "2.0", method: "tools/list" };
    const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
    f.send(initialized);
    f.send(list);
    expect(await f.reply(1)).toEqual({});
    expect(f.app.received).toEqual([initialized, list]);
    await f.servers.close({ sessionId });
    await vi.waitFor(() => expect(f.app.sessions).toBe(0));
  });

  it("has the desktop only prepare a version, and says it has it or why not", async () => {
    const f = await setup();
    await f.open(true);
    expect(f.app.opened).toEqual([{ launch, prepare: true }]);
    expect(f.sent).toEqual([{ sessionId, type: "runner.integrations.mcp.opened" }]);
    await f.servers.close({ sessionId });
    await vi.waitFor(() => expect(f.app.sessions).toBe(0));

    const refused = await setup();
    refused.app.refusal = "Opensteer Messages was not installed.";
    await refused.open(true);
    expect(refused.sent).toMatchObject([
      {
        confirmed: true,
        error: { message: "Opensteer Messages was not installed." },
        type: "runner.integrations.mcp.closed",
      },
    ]);
  });

  it("closes with the desktop's own words when the app cannot be opened", async () => {
    const f = await setup();
    f.app.refusal = "Opensteer Messages could not be downloaded.";
    await f.open();
    expect(f.sent).toEqual([
      {
        confirmed: true,
        error: { code: "failed", message: "Opensteer Messages could not be downloaded." },
        sessionId,
        type: "runner.integrations.mcp.closed",
      },
    ]);
  });

  it("turns the time the Host gives a call into a deadline on the Mac's clock", async () => {
    const f = await setup();
    f.app.respond = ({ id }) => value(id, {});
    await f.open();
    const before = Date.now();
    f.call(1, "query_messages", { sql: "SELECT 1" }, { "opensteer/timeout": 5_000, other: 1 });
    await f.reply(1);
    const [call] = f.calls();
    expect(call).toEqual({
      name: "query_messages",
      arguments: { sql: "SELECT 1" },
      _meta: { "opensteer/deadline": expect.any(Number), other: 1 },
    });
    const deadline = call!._meta!["opensteer/deadline"] as number;
    expect(deadline).toBeGreaterThanOrEqual(before + 5_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 5_000);
  });

  it("passes a cancellation to the app, whose answer says what became of the call", async () => {
    const f = await setup();
    f.app.respond = ({ method, params }) =>
      method === "notifications/cancelled"
        ? refusal((params as { requestId: number }).requestId, "outcome-unknown")
        : undefined;
    await f.open();
    f.call(1, "send_message");
    await vi.waitFor(() => expect(f.calls()).toHaveLength(1));
    f.cancel(1);
    expect(await f.reply(1)).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "outcome-unknown" } },
    });
  });

  it("reports the session lost, unconfirmed, when a call was on it", async () => {
    const f = await setup();
    await f.open();
    f.call(1, "send_message");
    await vi.waitFor(() => expect(f.calls()).toHaveLength(1));
    f.app.drop();
    await vi.waitFor(() =>
      expect(f.sent.at(-1)).toMatchObject({
        confirmed: false,
        error: { code: "failed", message: "The plugin's app stopped." },
        type: "runner.integrations.mcp.closed",
      }),
    );
  });

  it("confirms the end of a session that only a read was on, and says nothing of a write's", async () => {
    const read = { "opensteer/timeout": 60_000, "opensteer/read": true };
    for (const [name, meta, confirmed] of [
      ["query_messages", read, true],
      ["send_message", { "opensteer/timeout": 60_000 }, false],
    ] as const) {
      const f = await setup();
      await f.open();
      f.call(1, name, {}, meta);
      await vi.waitFor(() => expect(f.calls()).toHaveLength(1));
      f.app.drop();
      await vi.waitFor(() =>
        expect(f.sent.at(-1)).toMatchObject({
          confirmed,
          error: { code: "failed" },
          type: "runner.integrations.mcp.closed",
        }),
      );
      // Its end is known at once, so the next session opens at once too.
      if (confirmed) {
        await f.open();
        expect(f.app.opened).toHaveLength(2);
      }
    }
  });

  it("closes under a read without waiting for the app's answer", async () => {
    const f = await setup();
    await f.open();
    f.call(1, "query_messages", {}, { "opensteer/timeout": 60_000, "opensteer/read": true });
    await vi.waitFor(() => expect(f.calls()).toHaveLength(1));
    await f.servers.close({ sessionId });
    await vi.waitFor(() => expect(f.app.sessions).toBe(0));
  });

  it("does not call an app failed that left with nothing under way", async () => {
    const f = await setup();
    f.app.respond = ({ id }) => value(id, {});
    await f.open();
    f.call(1, "query_messages");
    await f.reply(1);
    // It was idle, or was started anew to be given a permission.
    f.app.drop();
    await vi.waitFor(() =>
      expect(f.sent.at(-1)).toEqual({
        confirmed: true,
        error: null,
        sessionId,
        type: "runner.integrations.mcp.closed",
      }),
    );
  });

  it.each([
    { code: "failed", confirmed: true },
    { code: "outcome-unknown", confirmed: false },
  ])("closing stops its calls, confirmed when the app says $code: $confirmed", async (each) => {
    const f = await setup();
    f.app.respond = ({ method, params }) =>
      method === "notifications/cancelled"
        ? refusal((params as { requestId: number }).requestId, each.code)
        : undefined;
    await f.open();
    f.call(1, "send_message");
    await vi.waitFor(() => expect(f.calls()).toHaveLength(1));
    const closing = f.servers.close({ sessionId });
    if (each.confirmed) await expect(closing).resolves.toBeUndefined();
    else await expect(closing).rejects.toThrow("did not confirm");
  });

  it("removes the app through the desktop once its sessions ended", async () => {
    const f = await setup();
    await f.open();
    await f.servers.removePluginData(bundleId);
    expect(f.removed).toEqual([bundleId]);
    expect(f.sent.at(-1)).toEqual({
      pluginId: bundleId,
      type: "runner.integrations.plugin-data.removed",
    });
    await vi.waitFor(() => expect(f.app.sessions).toBe(0));
  });

  it("opens a plugin that is back only once its removal is over", async () => {
    const removal = Promise.withResolvers<void>();
    const f = await setup({ remove: () => removal.promise });
    const removing = [f.servers.removePluginData(bundleId), f.servers.removePluginData(bundleId)];
    const opening = f.open();
    // Another plugin asked for later is open already, so this one is waiting and not just slow.
    await f.servers.open({
      sessionId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      launch: { ...launch, bundleId: "com.opensteer.plugin.apple-notes" },
    } as unknown as Parameters<LocalMcpServers["open"]>[0]);
    expect(f.app.sessions).toBe(1);
    removal.resolve();
    await Promise.all([...removing, opening]);
    expect(f.removed).toEqual([bundleId, bundleId]);
    expect(f.app.sessions).toBe(2);
  });

  it("confirms no removal that nothing here could make", async () => {
    const withoutApp = await prepareIntegrationsModule({
      dataDirectory: await temporary(),
      platform: "darwin",
    });
    closers.push(async () => await withoutApp?.close?.());
    const busy = new LocalMcpServers({
      macApps: {
        bridge: { token: "b".repeat(43), url: new URL("http://127.0.0.1:1") },
        remove: async () => {
          throw new Error("The plugin is finishing something.");
        },
      },
    });
    const sent: LocalMcpFrame[] = [];
    for (const servers of [withoutApp!.localMcp, busy])
      servers.attach(async (frame) => {
        sent.push(frame);
      });
    // Not an error, which would end every other plugin's session here with the stream.
    await expect(withoutApp!.localMcp.removePluginData(bundleId)).resolves.toBeUndefined();
    await expect(busy.removePluginData(bundleId)).rejects.toThrow("finishing something");
    expect(sent).toEqual([]);
  });

  it("is offered only by a Mac beside its Opensteer app", async () => {
    for (const each of [
      { bridge: true, macApps: true, platform: "darwin" },
      { bridge: false, macApps: false, platform: "darwin" },
      { bridge: true, macApps: false, platform: "win32" },
    ] as const) {
      const prepared = await prepareIntegrationsModule({
        ...(each.bridge
          ? { computerUseBridge: { token: "b".repeat(43), url: new URL("http://127.0.0.1:1") } }
          : {}),
        dataDirectory: await temporary(),
        platform: each.platform,
      });
      closers.push(async () => await prepared?.close?.());
      expect(prepared!.macApps === true, each.platform).toBe(each.macApps);
      const sent: LocalMcpFrame[] = [];
      prepared!.localMcp.attach(async (frame) => {
        sent.push(frame);
      });
      const open = (launched: object) =>
        prepared!.localMcp.open({ launch: launched, sessionId } as unknown as Parameters<
          LocalMcpServers["open"]
        >[0]);
      await open({ type: "builtin", pluginId: "apple-calendar" });
      expect(sent.at(-1)).toMatchObject({ error: { code: "unapproved" } });
      await open(launch);
      expect(sent.at(-1)).toMatchObject({
        error: { code: each.macApps ? "failed" : "unapproved" },
      });
    }
  });
});

/** The app reads and writes only in its own folder, which the Runner finds the way the app does. */
describe("files of a plugin that is a Mac app", () => {
  async function filing(staging: (signal: AbortSignal) => Promise<void> = async () => undefined) {
    const root = await temporary();
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await mkdir(workspace);
    await mkdir(home);
    await writeFile(path.join(workspace, "chart.png"), "png");
    const files = new RunFiles({
      dataDirectory: path.join(root, "private"),
      helperBinary: fileURLToPath(
        new URL("../../native-fs-helper/opensteer-native-fs", import.meta.url),
      ),
      hostTransport: createHostTransport({
        hostOrigin: new URL("http://localhost"),
        mode: "development",
      }),
      port: {
        withRunFiles: async (_execution, signal, work) => {
          await staging(signal);
          return await work({
            directory: path.join(root, "attachments"),
            roots: [workspace],
            signal,
          });
        },
      },
    });
    const f = await setup({ files, home });
    await f.open();
    const folder = path.join(
      home,
      "Library/Application Support/Opensteer/Plugins",
      bundleId,
      "Files",
    );
    return { ...f, folder };
  }
  const moving = (move: string, files: object = run) => ({
    "opensteer/files": { ...files, move },
    "opensteer/timeout": 60_000,
  });

  it("sends copies the app can open, and leaves none behind", async () => {
    const f = await filing();
    let given: string[] = [];
    f.app.respond = async ({ id, params }) => {
      given = (params as { arguments: { files: string[] } }).arguments.files;
      expect(await readFile(given[0]!, "utf8")).toBe("png");
      return value(id, { accepted: true });
    };
    f.call(1, "send_message", { files: ["chart.png"], text: "hi" }, moving("send"));
    expect(await f.reply(1)).toMatchObject({ structuredContent: { accepted: true } });
    expect(given[0]).toMatch(new RegExp(`^${f.folder}/[0-9a-f-]{36}/chart\\.png$`, "u"));
    // The app never learns whose files they are.
    expect(f.calls()[0]!._meta).toEqual({ "opensteer/deadline": expect.any(Number) });
    await vi.waitFor(async () => expect(await readdir(f.folder)).toEqual([]));
  });

  it("gives the task a file the app hands over", async () => {
    const f = await filing();
    f.app.respond = async ({ id }) => {
      const call = path.join(f.folder, "one");
      await mkdir(call, { recursive: true });
      await writeFile(path.join(call, "photo.jpg"), "photo");
      return value(id, {
        file: path.join(call, "photo.jpg"),
        mediaType: "image/jpeg",
        name: "photo.jpg",
        sizeBytes: 5,
      });
    };
    f.call(1, "export_attachment", { attachmentId: "a" }, moving("receive"));
    const { structuredContent } = (await f.reply(1)) as { structuredContent: { path: string } };
    expect(await readFile(structuredContent.path, "utf8")).toBe("photo");
    expect(structuredContent).not.toHaveProperty("file");
    expect(await readdir(f.folder)).toEqual([]);
  });

  it("passes on the app's own refusal, and says when a send may have happened", async () => {
    const f = await filing();
    f.app.respond = ({ id }) => refusal(id, "permission-required", "Needs Automation.");
    f.call(1, "send_message", { files: ["chart.png"] }, moving("send"));
    expect(await f.reply(1)).toEqual(refusal(1, "permission-required", "Needs Automation.").result);
    f.app.respond = ({ id }) => ({ id, jsonrpc: "2.0", result: {} });
    f.call(2, "send_message", { files: ["chart.png"] }, moving("send"));
    expect(await f.reply(2)).toEqual({});
  });

  it("stops a call whose files are still on their way without the app hearing of it", async () => {
    const f = await filing(
      async (signal) =>
        await new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason as Error)),
        ),
    );
    f.call(1, "send_message", { files: ["chart.png"] }, moving("send"));
    f.cancel(1);
    expect(await f.reply(1)).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "failed" } },
    });
    f.call(
      2,
      "send_message",
      { files: ["chart.png"] },
      {
        ...moving("send"),
        "opensteer/timeout": 20,
      },
    );
    expect(await f.reply(2)).toMatchObject({
      structuredContent: { error: { code: "failed", message: computerUseOutOfTimeSentence } },
    });
    expect(f.app.received).toEqual([]);
  });

  it("refuses a path nobody checked, for a tool the app listed as one that moves files", async () => {
    const f = await filing();
    const tools = [
      { inputSchema: {}, name: "send_message", _meta: { "opensteer/files": "send" } },
      { inputSchema: {}, name: "push_files", _meta: { other: 1 } },
    ];
    f.app.respond = ({ id, method }) =>
      method === "tools/list" ? { id, jsonrpc: "2.0", result: { tools } } : value(id, {});
    f.send({ id: 1, jsonrpc: "2.0", method: "tools/list" });
    await f.reply(1);
    f.call(2, "send_message", { files: ["/Users/someone/secret"], text: "hi" });
    expect(await f.reply(2)).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "invalid-arguments" } },
    });
    expect(f.calls()).toEqual([]);
    // Nothing to move, and a tool whose `files` are its own business.
    f.call(3, "send_message", { files: [], text: "hi" });
    f.call(4, "push_files", { files: ["a"] });
    await f.reply(3);
    await f.reply(4);
    expect(f.calls().map(({ name }) => name)).toEqual(["send_message", "push_files"]);
  });

  it("refuses files it cannot read, without asking the app", async () => {
    const f = await filing();
    f.call(1, "send_message", {}, { "opensteer/files": { run: "run", move: "send" } });
    expect(await f.reply(1)).toMatchObject({
      structuredContent: { error: { code: "invalid-arguments" } },
    });
    expect(f.app.received).toEqual([]);
  });
});

/** A program is served the same way, from folders of its own. */
it("moves files for a plugin that is a program", async () => {
  const root = await temporary();
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  await writeFile(path.join(workspace, "a.txt"), "text");
  const frames: LocalMcpFrame[] = [];
  const servers = new LocalMcpServers({ filesDirectory: path.join(root, "given") });
  servers.attach(
    async (frame) => {
      frames.push(frame);
    },
    undefined,
    new RunFiles({
      dataDirectory: path.join(root, "private"),
      helperBinary: fileURLToPath(
        new URL("../../native-fs-helper/opensteer-native-fs", import.meta.url),
      ),
      hostTransport: createHostTransport({
        hostOrigin: new URL("http://localhost"),
        mode: "development",
      }),
      port: {
        withRunFiles: async (_execution, signal, work) =>
          await work({ directory: path.join(root, "out"), roots: [workspace], signal }),
      },
    }),
  );
  const source = `
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, params } = JSON.parse(line);
      const text = require("node:fs").readFileSync(params.arguments.files[0], "utf8");
      const result = { content: [], structuredContent: { text, meta: Object.keys(params._meta) } };
      process.stdout.write(JSON.stringify({ id, jsonrpc: "2.0", result }) + "\\n");
    });`;
  await servers.open({
    launch: { type: "stdio", command: process.execPath, args: ["-e", source], cwd: root, env: {} },
    sessionId,
  } as unknown as Parameters<LocalMcpServers["open"]>[0]);
  closers.push(() => servers.close({ sessionId }));
  servers.message({
    sessionId,
    message: {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { files: ["a.txt"] },
        name: "read",
        _meta: { "opensteer/timeout": 60_000, "opensteer/files": { ...run, move: "send" } },
      },
    },
  } as unknown as Parameters<LocalMcpServers["message"]>[0]);
  await vi.waitFor(
    () =>
      expect(frames.at(-1)).toMatchObject({
        message: { result: { structuredContent: { text: "text", meta: ["opensteer/deadline"] } } },
      }),
    { timeout: 10_000 },
  );
});
