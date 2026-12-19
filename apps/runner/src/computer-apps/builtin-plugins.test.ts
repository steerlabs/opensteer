import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createId } from "@opensteer/core";
import { createIntegrationId } from "@opensteer/integration-core";
import { computerAppMaxTimeoutMs, computerUseOutOfTimeSentence } from "@opensteer/protocol";
import { createHostTransport } from "@opensteer/runner-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunFiles } from "../attachments/run-files.js";
import type { BuiltinPlugins } from "./builtin-plugins.js";
import { ComputerUseBridgeError, computerUseRunnerGraceMs } from "./computer-use-bridge-client.js";
import { LocalMcpServers, type LocalMcpFrame } from "./local-mcp-servers.js";
import { prepareIntegrationsModule } from "./prepare.js";

const sessionId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const run = { run: { bindingGeneration: 1, runId: createId("run") } };

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});
async function temporary() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "builtin-plugins-")));
  roots.push(root);
  return root;
}

type Request = BuiltinPlugins["request"];

/** One Mac's built-in plugins, answered by `request`, and the frames its sessions sent back. */
function setup(
  request: Request,
  options: { readonly files?: RunFiles; readonly stateDirectory?: string } = {},
) {
  const sent: LocalMcpFrame[] = [];
  const permissionRequired = vi.fn();
  const asked = vi.fn(request);
  const servers = new LocalMcpServers({
    builtin: { has: (pluginId) => pluginId.startsWith("apple-"), request: asked },
    ...(options.stateDirectory ? { stateDirectory: options.stateDirectory } : {}),
  });
  servers.attach(
    async (frame) => {
      sent.push(frame);
    },
    undefined,
    { files: options.files, permissionRequired },
  );
  return {
    asked,
    open: (pluginId = "apple-calendar", id = sessionId) => servers.open(openFrame(pluginId, id)),
    permissionRequired,
    send: (message: unknown) =>
      servers.message({ message, sessionId } as unknown as Parameters<
        LocalMcpServers["message"]
      >[0]),
    sent,
    servers,
    reply: async (id: number) =>
      await vi.waitFor(() => {
        const frame = sent.find(
          (frame) =>
            frame.type === "runner.integrations.mcp.message" &&
            (frame.message as { id?: unknown }).id === id,
        );
        if (frame?.type !== "runner.integrations.mcp.message") throw new Error(`No answer ${id}`);
        return frame.message as Record<string, unknown>;
      }),
  };
}

function openFrame(pluginId: string, id = sessionId): Parameters<LocalMcpServers["open"]>[0] {
  return {
    launch: { pluginId, type: "builtin" },
    serverId: createIntegrationId("server"),
    sessionId: id,
  } as unknown as Parameters<LocalMcpServers["open"]>[0];
}

/** `files` sit where the Home puts them. */
const call = (id: number, name: string, args: object = {}, files?: object) => ({
  id,
  jsonrpc: "2.0",
  method: "tools/call",
  params: { arguments: args, name, ...(files ? { _meta: { "opensteer/files": files } } : {}) },
});
const result = (
  id: unknown,
  structuredContent: Record<string, string | number | boolean | string[]>,
) => ({
  id: id as number,
  jsonrpc: "2.0",
  result: { content: [], structuredContent },
});

describe("a plugin that comes with the Mac", () => {
  it("opens, carries each message to the Mac and its answer back, and closes", async () => {
    const f = setup(async ({ message }) =>
      message.id === undefined ? null : { id: message.id, jsonrpc: "2.0", result: { tools: [] } },
    );
    await f.open();
    expect(f.sent).toEqual([{ sessionId, type: "runner.integrations.mcp.opened" }]);

    f.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    f.send({ id: 1, jsonrpc: "2.0", method: "tools/list" });
    expect(await f.reply(1)).toEqual({ id: 1, jsonrpc: "2.0", result: { tools: [] } });
    expect(f.asked.mock.calls.map(([params]) => params)).toEqual([
      {
        message: { jsonrpc: "2.0", method: "notifications/initialized" },
        pluginId: "apple-calendar",
      },
      { message: { id: 1, jsonrpc: "2.0", method: "tools/list" }, pluginId: "apple-calendar" },
    ]);
    // A notification has no answer, so only the request was answered.
    expect(f.sent).toHaveLength(2);

    await f.servers.close({ sessionId });
    f.send({ id: 2, jsonrpc: "2.0", method: "ping" });
    expect(f.asked).toHaveBeenCalledTimes(2);
    // The Host may open the same session again once it is closed.
    await f.open();
    expect(f.sent.at(-1)).toEqual({ sessionId, type: "runner.integrations.mcp.opened" });
  });

  it("closes a key it does not know as unapproved", async () => {
    const f = setup(async () => null);
    await f.open("windows-mail");
    expect(f.sent).toMatchObject([
      { error: { code: "unapproved" }, sessionId, type: "runner.integrations.mcp.closed" },
    ]);
    expect(f.asked).not.toHaveBeenCalled();
  });

  it("answers requests side by side, and stops one its caller withdrew", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let withdrawn: AbortSignal | undefined;
    const f = setup(async ({ message }, { signal }) => {
      if (message.id === 1) {
        withdrawn = signal;
        await held;
      }
      return result(message.id, {});
    });
    await f.open();
    f.send(call(1, "list_events"));
    f.send(call(2, "list_calendars"));
    await f.reply(2);
    f.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    expect(withdrawn?.aborted).toBe(true);
    release();
    f.send(call(3, "list_calendars"));
    await f.reply(3);
    expect(f.sent).toHaveLength(3);
  });

  it("stops what is under way when the session ends", async () => {
    let signal: AbortSignal | undefined;
    const f = setup(async (_params, options) => {
      ({ signal } = options);
      return await stoppable(options.signal, "stopped");
    });
    await f.open();
    f.send(call(1, "list_events"));
    await vi.waitFor(() => expect(signal).toBeDefined());
    await f.servers.close({ sessionId });
    expect(signal?.aborted).toBe(true);
  });

  it("says why the Mac could not answer, and the session goes on", async () => {
    let failing = true;
    const f = setup(async ({ message }) => {
      if (failing) throw new ComputerUseBridgeError("failed", "Opensteer Apple Data stopped.");
      return result(message.id, { events: [] });
    });
    await f.open();
    f.send(call(1, "list_events"));
    expect(await f.reply(1)).toEqual({
      id: 1,
      jsonrpc: "2.0",
      result: {
        content: [{ text: "Opensteer Apple Data stopped.", type: "text" }],
        isError: true,
        structuredContent: { error: { code: "failed", message: "Opensteer Apple Data stopped." } },
      },
    });
    f.send({ id: 2, jsonrpc: "2.0", method: "tools/list" });
    expect(await f.reply(2)).toEqual({
      error: { code: -32_603, message: "Opensteer Apple Data stopped." },
      id: 2,
      jsonrpc: "2.0",
    });
    failing = false;
    f.send(call(3, "list_events"));
    expect(await f.reply(3)).toEqual(result(3, { events: [] }));
  });

  it("keeps every refusal in the codes the Host reads", async () => {
    const f = setup(async ({ message }) => {
      if (message.id === 1)
        throw new ComputerUseBridgeError("incompatible-version", "Update Opensteer.");
      return {
        id: message.id!,
        jsonrpc: "2.0",
        result: {
          content: [],
          isError: true,
          structuredContent: { error: { code: "app-not-found", message: "No Calendar." } },
        },
      };
    });
    await f.open();
    f.send(call(1, "list_events"));
    f.send(call(2, "list_events"));
    expect(await f.reply(1)).toMatchObject({
      result: { structuredContent: { error: { code: "failed", message: "Update Opensteer." } } },
    });
    expect(await f.reply(2)).toMatchObject({
      result: { structuredContent: { error: { code: "failed", message: "No Calendar." } } },
    });
  });

  it("answers for a result too large to carry", async () => {
    const f = setup(async ({ message }) =>
      result(message.id, { text: "x".repeat(9 * 1_024 * 1_024) }),
    );
    await f.open();
    f.send(call(1, "list_events"));
    expect(await f.reply(1)).toMatchObject({
      result: { isError: true, structuredContent: { error: { code: "failed" } } },
    });
  });

  it("forwards a full page of a result once, inside what one answer may carry", async () => {
    // What `Paging.byteBudget` (512 KiB) lets a page hold, in text JSON writes with escapes.
    const text = '"\n'.repeat(131_000);
    const page = {
      id: 1,
      jsonrpc: "2.0",
      result: {
        content: [{ text: "The result is in structuredContent.", type: "text" }],
        structuredContent: { text },
      },
    };
    const f = setup(async () => page);
    await f.open();
    f.send(call(1, "list_events"));
    expect(await f.reply(1)).toEqual(page);
  });

  it.each([
    { _meta: run, name: 7 },
    { _meta: run, arguments: [], name: "list_events" },
    { _meta: "opensteer", name: "list_events" },
    { _meta: run },
    [run],
    undefined,
  ])("answers a tool call it cannot read itself: %j", async (params) => {
    const f = setup(async ({ message }) => result(message.id, {}));
    await f.open();
    f.send({ id: 1, jsonrpc: "2.0", method: "tools/call", ...(params ? { params } : {}) });
    expect(await f.reply(1)).toEqual({
      error: { code: -32_602, message: "The parameters are not valid." },
      id: 1,
      jsonrpc: "2.0",
    });
    // With nobody to answer, it is not carried either.
    f.send({ jsonrpc: "2.0", method: "tools/call", params: { _meta: run, name: "list_events" } });
    f.send({ id: 2, jsonrpc: "2.0", method: "ping" });
    await f.reply(2);
    expect(f.asked.mock.calls.map(([{ message }]) => message.method)).toEqual(["ping"]);
  });

  it("sends a call on as it read it, without what the Host wrote beside it", async () => {
    const f = setup(async ({ message }) => result(message.id, {}));
    await f.open();
    f.send({ ...call(1, "list_events", { limit: 5 }, run), _meta: run });
    await f.reply(1);
    expect(f.asked.mock.calls[0]![0].message).toEqual(call(1, "list_events", { limit: 5 }));
  });

  it("reads the app's readiness again after a refusal for a macOS grant", async () => {
    const refused = {
      id: 1,
      jsonrpc: "2.0",
      result: {
        content: [],
        isError: true,
        structuredContent: {
          error: { code: "permission-required", message: "Needs Calendars.", remedy: "calendars" },
        },
      },
    };
    const f = setup(async () => refused);
    await f.open();
    f.send(call(1, "list_events"));
    expect(await f.reply(1)).toEqual(refused);
    expect(f.permissionRequired).toHaveBeenCalledOnce();
  });

  it("keeps its session, and makes no data folder, when a plugin's data is removed", async () => {
    const stateDirectory = await temporary();
    const f = setup(async ({ message }) => result(message.id, {}), { stateDirectory });
    await f.open();
    await f.servers.removePluginData("apple-calendar");
    f.send(call(1, "list_events"));
    expect(await f.reply(1)).toEqual(result(1, {}));
  });
});

/**
 * A call the Mac holds until it is stopped, answering a stop as the bridge does: `stopped` when
 * nothing of it can change anything any more, `under way` when a change had started.
 */
async function stoppable(signal: AbortSignal, onStop: "stopped" | "under way"): Promise<never> {
  return await new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () =>
        reject(
          onStop === "stopped"
            ? new ComputerUseBridgeError("failed", "The request was cancelled.")
            : new ComputerUseBridgeError("outcome-unknown", "The change may already be made."),
        ),
      { once: true },
    );
  });
}

/**
 * Closing a session confirms nothing of it is still running: after a confirmed close, nothing
 * from that session starts a change on the Mac. The Mac's own fence is the helper's; here, what
 * the Runner concludes from what each call's stop answered.
 */
describe("closing a built-in plugin's session", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A Mac whose calls are each held until stopped, as `behaviour` says for that call's name. */
  function heldMac(behaviour: Readonly<Record<string, "stopped" | "under way" | "lost">>) {
    const reached = new Set<number>();
    const f = setup(async ({ message }, { signal }) => {
      reached.add(message.id as number);
      const name = (message.params as { name: string }).name;
      const how = behaviour[name]!;
      if (how === "lost")
        throw new ComputerUseBridgeError("outcome-unknown", "The Mac stopped answering.");
      return await stoppable(signal, how);
    });
    return { ...f, reached: async (id: number) => await vi.waitFor(() => reached.has(id)) };
  }

  it("is confirmed with no call outstanding", async () => {
    const f = setup(async ({ message }) => result(message.id, {}));
    await f.open();
    f.send(call(1, "list_events"));
    await f.reply(1);
    await expect(f.servers.close({ sessionId })).resolves.toBeUndefined();
  });

  it("is confirmed while a read is outstanding: the Mac stops it", async () => {
    const f = heldMac({ list_events: "stopped" });
    await f.open();
    f.send(call(1, "list_events"));
    await f.reached(1);
    await expect(f.servers.close({ sessionId })).resolves.toBeUndefined();
    // A withdrawn call is not answered.
    expect(f.sent).toEqual([{ sessionId, type: "runner.integrations.mcp.opened" }]);
  });

  it("is confirmed while a write waits its turn: the Mac stops it before it starts", async () => {
    const f = heldMac({ send_message: "stopped" });
    await f.open("apple-messages");
    f.send(call(1, "send_message", { text: "hi" }));
    await f.reached(1);
    await expect(f.servers.close({ sessionId })).resolves.toBeUndefined();
  });

  it("is not confirmed while a write is under way", async () => {
    const f = heldMac({ list_events: "stopped", send_message: "under way" });
    await f.open("apple-messages");
    f.send(call(1, "list_events"));
    f.send(call(2, "send_message", { text: "hi" }));
    await f.reached(1);
    await f.reached(2);
    await expect(f.servers.close({ sessionId })).rejects.toThrow(
      "The MCP session did not confirm it closed.",
    );
  });

  it("is not confirmed after the bridge lost a call, until that call's deadline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = heldMac({ send_message: "lost" });
    await f.open("apple-messages");
    f.send(call(1, "send_message", { text: "hi" }));
    await f.reply(1);
    await expect(f.servers.close({ sessionId })).rejects.toThrow();
    // Past the deadline every hop holds the call to, and their grace, the Mac starts nothing.
    const g = heldMac({ send_message: "lost" });
    await g.open("apple-messages");
    g.send(call(1, "send_message", { text: "hi" }));
    await g.reply(1);
    vi.setSystemTime(Date.now() + computerAppMaxTimeoutMs + computerUseRunnerGraceMs);
    await expect(g.servers.close({ sessionId })).resolves.toBeUndefined();
  });

  it("says the same when the stream to the Home drops instead", async () => {
    const confirmed = heldMac({ send_message: "stopped" });
    await confirmed.open("apple-messages");
    confirmed.send(call(1, "send_message", { text: "hi" }));
    await confirmed.reached(1);
    confirmed.servers.detach();
    // The next stream asks after the session the dropped one held.
    await expect(confirmed.servers.close({ sessionId })).resolves.toBeUndefined();

    const unconfirmed = heldMac({ send_message: "under way" });
    await unconfirmed.open("apple-messages");
    unconfirmed.send(call(1, "send_message", { text: "hi" }));
    await unconfirmed.reached(1);
    unconfirmed.servers.detach();
    await expect(unconfirmed.servers.close({ sessionId })).rejects.toThrow();
  });
});

describe("a built-in tool that moves files", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function files(staging: (signal: AbortSignal) => Promise<void> = async () => undefined) {
    const root = await temporary();
    const workspace = path.join(root, "workspace");
    const attachments = path.join(root, "attachments");
    await mkdir(workspace);
    return {
      attachments,
      files: new RunFiles({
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
            return await work({ directory: attachments, roots: [workspace], signal });
          },
        },
      }),
      workspace,
    };
  }

  it("gives an exported attachment to the task that asked for it", async () => {
    const { attachments, files: runFiles } = await files();
    const f = setup(
      async ({ message, scratchDirectory }) => {
        await writeFile(path.join(scratchDirectory!, "export"), "photo");
        return result(message.id, {
          file: "export",
          mediaType: "image/jpeg",
          name: "photo.jpg",
          sizeBytes: 5,
        });
      },
      { files: runFiles },
    );
    await f.open("apple-messages");
    f.send(call(1, "export_attachment", { attachmentId: "a" }, run));
    const { structuredContent } = (await f.reply(1)).result as {
      structuredContent: { path: string };
    };
    expect(structuredContent.path).toContain(path.join(attachments, "exports"));
    expect(await readFile(structuredContent.path, "utf8")).toBe("photo");
    // The Mac is told where to put the file, never whose task it is for.
    const [asked] = f.asked.mock.calls[0]!;
    expect(asked.scratchDirectory).toBeDefined();
    expect(asked.message.params).toEqual({
      arguments: { attachmentId: "a" },
      name: "export_attachment",
    });

    // Without a task there is nowhere to put the file, and the Mac is not asked.
    f.send(call(2, "export_attachment", { attachmentId: "a" }));
    expect(await f.reply(2)).toMatchObject({ result: { isError: true } });
    expect(f.asked).toHaveBeenCalledOnce();
  });

  it("stages a message's files, and says when a send may have happened", async () => {
    const { files: runFiles, workspace } = await files();
    await writeFile(path.join(workspace, "chart.png"), "png");
    let lost = false;
    const f = setup(
      async ({ message, scratchDirectory }) => {
        const { arguments: args } = message.params as { arguments: { files: string[] } };
        expect(args.files).toEqual(["chart.png"]);
        expect(await readFile(path.join(scratchDirectory!, "chart.png"), "utf8")).toBe("png");
        if (lost)
          throw new ComputerUseBridgeError("outcome-unknown", "The send may have happened.");
        return result(message.id, { accepted: true });
      },
      { files: runFiles },
    );
    await f.open("apple-messages");
    f.send(call(1, "send_message", { files: ["chart.png"] }, run));
    expect(await f.reply(1)).toMatchObject({ result: { structuredContent: { accepted: true } } });
    lost = true;
    f.send(call(2, "send_message", { files: ["chart.png"] }, run));
    expect(await f.reply(2)).toMatchObject({
      result: { isError: true, structuredContent: { error: { code: "outcome-unknown" } } },
    });
  });

  it("gives the Mac what staging left of the time the Host waits", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { files: runFiles, workspace } = await files(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    await writeFile(path.join(workspace, "chart.png"), "png");
    const arrived = Date.now();
    const f = setup(async ({ message }) => result(message.id, { accepted: true }), {
      files: runFiles,
    });
    await f.open("apple-messages");
    f.send(call(1, "send_message", { files: ["chart.png"] }, run));
    expect(await f.reply(1)).toMatchObject({ result: { structuredContent: { accepted: true } } });
    expect(Date.now() - arrived).toBeGreaterThanOrEqual(45_000);
    const { deadline } = f.asked.mock.calls[0]![1];
    expect(deadline - arrived).toBeLessThanOrEqual(computerAppMaxTimeoutMs + 1_000);
  });

  it("asks nothing of the Mac once staging has used all of it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { files: runFiles } = await files(async (signal) => {
      const stopped = new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(signal.reason as Error);
        });
      });
      void vi.advanceTimersByTimeAsync(computerAppMaxTimeoutMs);
      await stopped;
    });
    const f = setup(async ({ message }) => result(message.id, {}), { files: runFiles });
    await f.open("apple-messages");
    f.send(call(1, "send_message", { files: ["chart.png"] }, run));
    expect(await f.reply(1)).toMatchObject({
      result: {
        isError: true,
        structuredContent: {
          error: { code: "failed", message: computerUseOutOfTimeSentence },
        },
      },
    });
    expect(f.asked).not.toHaveBeenCalled();
  });

  it("refuses files it cannot read, without asking the Mac", async () => {
    const { files: runFiles } = await files();
    const f = setup(async ({ message }) => result(message.id, {}), { files: runFiles });
    await f.open("apple-messages");
    f.send(call(1, "export_attachment", { attachmentId: "a" }, { run: "run" }));
    expect(await f.reply(1)).toMatchObject({
      result: { isError: true, structuredContent: { error: { code: "invalid-arguments" } } },
    });
    expect(f.asked).not.toHaveBeenCalled();
  });

  it("passes on the tool's own refusal", async () => {
    const { files: runFiles } = await files();
    const refused = {
      id: 1,
      jsonrpc: "2.0",
      result: {
        content: [],
        isError: true,
        structuredContent: { error: { code: "failed", message: "No such attachment." } },
      },
    };
    const f = setup(async () => refused, { files: runFiles });
    await f.open("apple-messages");
    f.send(call(1, "export_attachment", { attachmentId: "a" }, run));
    expect(await f.reply(1)).toEqual(refused);
  });
});

describe("which computers have built-in plugins", () => {
  it.each([
    { bridge: true, has: true, platform: "darwin" },
    { bridge: false, has: false, platform: "darwin" },
    { bridge: true, has: false, platform: "win32" },
    { bridge: true, has: false, platform: "linux" },
  ] as const)("$platform with a desktop bridge $bridge: $has", async (device) => {
    const prepared = await prepareIntegrationsModule({
      ...(device.bridge
        ? { computerUseBridge: { token: "b".repeat(43), url: new URL("http://127.0.0.1:1") } }
        : {}),
      dataDirectory: await temporary(),
      platform: device.platform,
    });
    try {
      expect(prepared!.builtinPlugins !== undefined).toBe(device.has);
      const sent: LocalMcpFrame[] = [];
      prepared!.localMcp.attach(async (frame) => {
        sent.push(frame);
      });
      await prepared!.localMcp.open(openFrame("apple-contacts"));
      await prepared!.localMcp.open(
        openFrame("not-a-plugin", "eeeeeeee-eeee-4eee-8eee-000000000002"),
      );
      expect(sent.map((frame) => ("error" in frame ? frame.error?.code : "opened"))).toEqual([
        device.has ? "opened" : "unapproved",
        "unapproved",
      ]);
    } finally {
      prepared!.localMcp.detach();
      await prepared!.close?.();
    }
  });
});
