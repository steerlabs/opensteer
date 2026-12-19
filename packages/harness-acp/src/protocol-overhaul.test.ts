import { spawnSupervised } from "@opensteer/harness";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SetModelResponseSchema,
  acpReadTextFileHandler,
  createAcpProtocolClient,
  sniffImageMimeType,
} from "./protocol.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.allSettled(
    tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })),
  );
});

describe("ACP protocol single-connection negotiation & v2 raw interception", () => {
  it("downgrades v2->v1 in-place on a single connection when agent replies protocolVersion 1", async () => {
    const dir = await makeTempDir("acp-negotiate-inline-");
    const logFile = join(dir, "wire.jsonl");
    const script = join(dir, "agent.mjs");
    await writeFile(
      script,
      `
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pid: process.pid, method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
  }
  if (msg.method === "session/new") {
    return send({ id: msg.id, result: { sessionId: "s-1", configOptions: [] } });
  }
  if (msg.method === "session/set_model") {
    return send({ id: msg.id, result: null });
  }
  if (msg.method === "session/prompt") {
    return send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
  if (msg.method === "_custom/ping") {
    return send({ id: msg.id, result: { pong: true } });
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`,
    );

    const proc = spawnSupervised({
      args: [script],
      cwd: dir,
      environment: { PATH: process.env.PATH ?? "" },
      executable: process.execPath,
      output: "raw",
    });
    const client = createAcpProtocolClient({
      handlers: {
        elicitation: async () => ({ action: "decline" }),
        permission: async () => null,
        readTextFile: async () => "",
        update: () => undefined,
      },
      negotiate: true,
      process: proc,
      version: 2,
    });
    try {
      const info = await client.initialize({
        capabilities: { elicitation: true, fileSystem: "none", terminal: false },
        deadlineMs: 5_000,
        info: { name: "opensteer", version: "1.0.0" },
        signal: AbortSignal.timeout(5_000),
      });
      expect(info.protocolVersion).toBe(1);
      expect(client.version).toBe(1);

      const session = await client.newSession(
        { additionalDirectories: [], cwd: dir, mcpServers: [] },
        AbortSignal.timeout(5_000),
      );
      expect(session.sessionId).toBe("s-1");
      // SetModelResponseSchema tolerates result: null on v1 session/set_model.
      await expect(
        client.setModel("s-1", "gpt-test", undefined, AbortSignal.timeout(5_000)),
      ).resolves.toBeUndefined();
      await expect(
        client.requestExtension?.("_custom/ping", {}, AbortSignal.timeout(5_000)),
      ).resolves.toEqual({ pong: true });
      const promptResult = await client.prompt(
        "s-1",
        [{ text: "hello", type: "text" }],
        AbortSignal.timeout(5_000),
      );
      expect(promptResult.stopReason).toBe("end_turn");

      const entries = (await readFile(logFile, "utf8"))
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as { pid: number; method: string; params: Record<string, unknown> },
        );
      // Exactly one process and one initialize call (both v2 info/capabilities & v1 clientInfo/clientCapabilities).
      expect(new Set(entries.map((entry) => entry.pid)).size).toBe(1);
      const inits = entries.filter((entry) => entry.method === "initialize");
      expect(inits).toHaveLength(1);
      expect(inits[0]?.params).toMatchObject({
        clientCapabilities: expect.any(Object),
        clientInfo: { name: "opensteer" },
        capabilities: expect.any(Object),
        info: { name: "opensteer" },
        protocolVersion: 2,
      });
    } finally {
      client.close();
      await proc.terminate(200);
      await proc.exited;
    }
  });

  it("retries initialize with v1 on the same connection after -32602 without spawning a second process", async () => {
    const dir = await makeTempDir("acp-negotiate-fallback-");
    const logFile = join(dir, "inits.jsonl");
    const script = join(dir, "strict-v1.mjs");
    await writeFile(
      script,
      `
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pid: process.pid, version: msg.params.protocolVersion }) + "\\n");
    if (msg.params.protocolVersion !== 1) {
      return send({ id: msg.id, error: { code: -32602, message: "Only protocolVersion 1 supported" } });
    }
    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`,
    );

    const proc = spawnSupervised({
      args: [script],
      cwd: dir,
      environment: { PATH: process.env.PATH ?? "" },
      executable: process.execPath,
      output: "raw",
    });
    const client = createAcpProtocolClient({
      handlers: {
        elicitation: async () => ({ action: "decline" }),
        permission: async () => null,
        readTextFile: async () => "",
        update: () => undefined,
      },
      negotiate: true,
      process: proc,
      version: 2,
    });
    try {
      const info = await client.initialize({
        capabilities: { elicitation: false, fileSystem: "none", terminal: false },
        deadlineMs: 5_000,
        info: { name: "opensteer", version: "1.0.0" },
        signal: AbortSignal.timeout(5_000),
      });
      expect(info.protocolVersion).toBe(1);
      expect(client.version).toBe(1);

      const rows = (await readFile(logFile, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { pid: number; version: number });
      expect(rows).toHaveLength(2);
      expect(rows[0]?.pid).toBe(rows[1]?.pid);
      expect(rows.map((row) => row.version)).toEqual([2, 1]);
    } finally {
      client.close();
      await proc.terminate(200);
      await proc.exited;
    }
  });

  it("intercepts raw v2 session/update without Zod drops, resolves idle without running, preserves usage/error, and supports v2 requestExtension", async () => {
    const dir = await makeTempDir("acp-v2-raw-");
    const script = join(dir, "v2-agent.mjs");
    await writeFile(
      script,
      `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({
      id: msg.id,
      result: {
        protocolVersion: 2,
        info: { name: "v2-test", version: "2.0.0" },
        capabilities: { session: { mcp: { acp: {}, http: {} }, prompt: { image: {} } } },
        authMethods: [],
      },
    });
  }
  if (msg.method === "session/new") {
    return send({ id: msg.id, result: { sessionId: "v2-s1", configOptions: [] } });
  }
  if (msg.method === "_vendor/ext") {
    return send({ id: msg.id, result: { echoed: msg.params.value } });
  }
  if (msg.method === "session/prompt") {
    // 1. Unknown v2 update shape & malformed update shape — neither may crash or drop.
    send({ method: "session/update", params: { sessionId: "v2-s1", update: { sessionUpdate: "future_vendor_update", extra: 42 } } });
    send({ method: "session/update", params: { sessionId: "v2-s1", update: { unexpected: true } } });
    // 2. state: "idle" WITHOUT any prior state: "running", carrying usage and error.
    send({
      method: "session/update",
      params: {
        sessionId: "v2-s1",
        update: {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "error",
          usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 10, thoughtTokens: 5 },
          error: { code: "upstream_500", message: "Backend failed" },
        },
      },
    });
    return send({ id: msg.id, result: { messageId: "m-1" } });
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`,
    );

    const updates: unknown[] = [];
    const proc = spawnSupervised({
      args: [script],
      cwd: dir,
      environment: { PATH: process.env.PATH ?? "" },
      executable: process.execPath,
      output: "raw",
    });
    const client = createAcpProtocolClient({
      handlers: {
        elicitation: async () => ({ action: "decline" }),
        permission: async () => null,
        readTextFile: async () => "",
        update: (_sessionId, update) => updates.push(update),
      },
      negotiate: true,
      process: proc,
      version: 2,
    });
    try {
      const info = await client.initialize({
        capabilities: { elicitation: true, fileSystem: "none", terminal: false },
        deadlineMs: 5_000,
        info: { name: "opensteer", version: "1.0.0" },
        signal: AbortSignal.timeout(5_000),
      });
      expect(info.protocolVersion).toBe(2);
      expect(info.agentCapabilities.mcpCapabilities).toEqual({
        acp: true,
        http: true,
        stdio: false,
      });

      await expect(
        client.requestExtension?.("_vendor/ext", { value: "ok" }, AbortSignal.timeout(5_000)),
      ).resolves.toEqual({ echoed: "ok" });

      const result = await client.prompt(
        "v2-s1",
        [{ text: "hi", type: "text" }],
        AbortSignal.timeout(5_000),
      );
      expect(result).toEqual({
        error: { code: "upstream_500", message: "Backend failed" },
        stopReason: "error",
        usage: {
          cachedInputTokens: 10,
          inputTokens: 120,
          outputTokens: 30,
          reasoningTokens: 5,
        },
      });
      expect(updates).toContainEqual({ extra: 42, sessionUpdate: "future_vendor_update" });
      expect(updates).toContainEqual({ raw: { unexpected: true }, sessionUpdate: "_unknown" });
    } finally {
      client.close();
      await proc.terminate(200);
      await proc.exited;
    }
  });

  it("handles legacy session/elicitation and _session/elicitation requests cleanly", async () => {
    const dir = await makeTempDir("acp-legacy-elicit-");
    const script = join(dir, "legacy-elicit.mjs");
    await writeFile(
      script,
      `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let promptId;
const responses = {};
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    responses[msg.id] = msg.result;
    if (responses.e1 && responses.e2 && promptId !== undefined) {
      send({ id: promptId, result: { stopReason: JSON.stringify(responses) } });
      promptId = undefined;
    }
    return;
  }
  if (msg.method === "initialize") {
    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({ id: "e1", method: "session/elicitation", params: { sessionId: "s1", mode: "form", message: "Q1", requestedSchema: { type: "object", properties: { a: { type: "string" } } } } });
    send({ id: "e2", method: "_session/elicitation", params: { sessionId: "s1", message: "Q2", requestedSchema: { type: "object", properties: { b: { type: "string" } } } } });
    return;
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`,
    );

    const seenMessages: string[] = [];
    const proc = spawnSupervised({
      args: [script],
      cwd: dir,
      environment: { PATH: process.env.PATH ?? "" },
      executable: process.execPath,
      output: "raw",
    });
    const client = createAcpProtocolClient({
      handlers: {
        elicitation: async (req) => {
          seenMessages.push(`${req.mode}:${req.message}`);
          return { action: "accept", content: { answer: req.message } };
        },
        permission: async () => null,
        readTextFile: async () => "",
        update: () => undefined,
      },
      process: proc,
      version: 1,
    });
    try {
      await client.initialize({
        capabilities: { elicitation: true, fileSystem: "none", terminal: false },
        deadlineMs: 5_000,
        info: { name: "opensteer", version: "1.0.0" },
        signal: AbortSignal.timeout(5_000),
      });
      const result = await client.prompt(
        "s1",
        [{ text: "ask", type: "text" }],
        AbortSignal.timeout(5_000),
      );
      expect(seenMessages).toEqual(["form:Q1", "form:Q2"]);
      expect(JSON.parse(result.stopReason)).toEqual({
        e1: { action: { action: "accept", content: { answer: "Q1" } } },
        e2: { action: { action: "accept", content: { answer: "Q2" } } },
      });
    } finally {
      client.close();
      await proc.terminate(200);
      await proc.exited;
    }
  });

  it("enforces bounded RPC timeouts on authenticate, newSession, resumeSession, setModel, setMode, and setConfigOption", async () => {
    const dir = await makeTempDir("acp-rpc-timeout-");
    const script = join(dir, "hang.mjs");
    await writeFile(
      script,
      `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
  }
  // Intentionally never answer any other RPC.
});
`,
    );

    const proc = spawnSupervised({
      args: [script],
      cwd: dir,
      environment: { PATH: process.env.PATH ?? "" },
      executable: process.execPath,
      output: "raw",
    });
    const client = createAcpProtocolClient({
      configRpcTimeoutMs: 40,
      handlers: {
        elicitation: async () => ({ action: "decline" }),
        permission: async () => null,
        readTextFile: async () => "",
        update: () => undefined,
      },
      process: proc,
      rpcTimeoutMs: 40,
      sessionLoadTimeoutMs: 40,
      version: 1,
    });
    try {
      await client.initialize({
        capabilities: { elicitation: false, fileSystem: "none", terminal: false },
        deadlineMs: 5_000,
        info: { name: "opensteer", version: "1.0.0" },
        signal: AbortSignal.timeout(5_000),
      });
      const sig = AbortSignal.timeout(5_000);
      await expect(client.authenticate("m", sig)).rejects.toMatchObject({ code: "timeout" });
      await expect(
        client.newSession({ additionalDirectories: [], cwd: dir, mcpServers: [] }, sig),
      ).rejects.toMatchObject({ code: "timeout" });
      await expect(
        client.resumeSession(
          "s1",
          { additionalDirectories: [], cwd: dir, mcpServers: [] },
          { method: "load", suppressReplay: true },
          sig,
        ),
      ).rejects.toMatchObject({ code: "timeout" });
      await expect(client.setModel("s1", "m", undefined, sig)).rejects.toMatchObject({
        code: "timeout",
      });
      await expect(client.setMode("s1", "ask", sig)).rejects.toMatchObject({ code: "timeout" });
      await expect(
        client.setConfigOption("s1", { id: "effort", type: "select", value: "high" }, sig),
      ).rejects.toMatchObject({ code: "timeout" });
    } finally {
      client.close();
      await proc.terminate(200);
      await proc.exited;
    }
  });

  it("validates SetModelResponseSchema against null, undefined, and empty objects", () => {
    expect(SetModelResponseSchema.safeParse(null).success).toBe(true);
    expect(SetModelResponseSchema.safeParse(undefined).success).toBe(true);
    expect(SetModelResponseSchema.safeParse({}).success).toBe(true);
    expect(SetModelResponseSchema.safeParse({ modelId: "m1" }).success).toBe(true);
  });

  it("hardens acpReadTextFileHandler with relative path resolution, 8 MiB cap, and JSON-RPC -32002 on ENOENT", async () => {
    const dir = await makeTempDir("acp-read-file-");
    await mkdir(join(dir, "sub"), { recursive: true });
    await writeFile(join(dir, "sub", "hello.txt"), "line1\nline2\n");
    const bigFile = join(dir, "big.txt");
    await writeFile(bigFile, Buffer.alloc(8 * 1_024 * 1_024 + 16, 0x61));

    const read = acpReadTextFileHandler([dir], { cwd: dir });
    await expect(read("sub/hello.txt", 2, 1)).resolves.toBe("line2\n");
    await expect(read("sub/missing.txt")).rejects.toMatchObject({ code: -32002 });
    await expect(read(bigFile)).rejects.toMatchObject({
      code: "bad_request",
      message: expect.stringContaining("8 MiB"),
    });

    // Also verify -32002 propagates over JSON-RPC wire for fs/read_text_file.
    const script = join(dir, "fs-agent.mjs");
    await writeFile(
      script,
      `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let promptId;
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === undefined && msg.id === "fs-1") {
    return send({ id: promptId, result: { stopReason: String(msg.error?.code) } });
  }
  if (msg.method === "initialize") {
    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    return send({ id: "fs-1", method: "fs/read_text_file", params: { path: "does-not-exist.txt" } });
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`,
    );
    const proc = spawnSupervised({
      args: [script],
      cwd: dir,
      environment: { PATH: process.env.PATH ?? "" },
      executable: process.execPath,
      output: "raw",
    });
    const client = createAcpProtocolClient({
      handlers: {
        elicitation: async () => ({ action: "decline" }),
        permission: async () => null,
        readTextFile: read,
        update: () => undefined,
      },
      process: proc,
      version: 1,
    });
    try {
      await client.initialize({
        capabilities: { elicitation: false, fileSystem: "read-only", terminal: false },
        deadlineMs: 5_000,
        info: { name: "opensteer", version: "1.0.0" },
        signal: AbortSignal.timeout(5_000),
      });
      const result = await client.prompt(
        "s1",
        [{ text: "read", type: "text" }],
        AbortSignal.timeout(5_000),
      );
      expect(result.stopReason).toBe("-32002");
    } finally {
      client.close();
      await proc.terminate(200);
      await proc.exited;
    }
  });

  it("sniffs PNG, JPEG, WebP, GIF, and BMP image magic bytes", () => {
    expect(
      sniffImageMimeType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBe("image/png");
    expect(sniffImageMimeType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageMimeType(Buffer.from("RIFF\x24\x00\x00\x00WEBP", "latin1"))).toBe(
      "image/webp",
    );
    expect(sniffImageMimeType(Buffer.from("GIF89a", "ascii"))).toBe("image/gif");
    expect(sniffImageMimeType(Buffer.from("BM\x00\x00", "latin1"))).toBe("image/bmp");
    expect(sniffImageMimeType(Buffer.from("not an image", "utf8"))).toBeUndefined();
  });
});
