import { appendFile, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderProtocolLogger, noopProtocolLogger } from "./protocol-logger.js";

vi.mock("node:fs/promises", async (original) => {
  const module = await original<typeof import("node:fs/promises")>();
  return { ...module, appendFile: vi.fn(module.appendFile) };
});

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

describe("ProviderProtocolLogger", () => {
  it("returns a noop logger when no directory is provided", async () => {
    const logger = createProviderProtocolLogger({ driver: "claude", sessionKey: "thr-1" });
    expect(logger).toBe(noopProtocolLogger);
    expect(logger.filePath).toBeNull();
    logger.logIncoming("init", { ok: true });
    await logger.close();
  });

  it("writes redacted NDJSON entries and rotates when maxBytes is exceeded", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opensteer-protocol-log-"));
    tempDirs.push(dir);
    const logger = createProviderProtocolLogger({
      directory: dir,
      driver: "codex",
      maxBackups: 2,
      maxBytes: 4_096,
      secrets: ["my-custom-secret-value"],
      sessionKey: "thread/123:abc",
    });
    expect(logger.filePath).toBe(path.join(dir, "events.codex.thread_123_abc.log"));

    // Push enough lines to trigger rotation, then write redacted & stderr entries.
    for (let i = 0; i < 30; i += 1) {
      logger.logIncoming("chunk", { index: i, payload: "x".repeat(200) });
    }
    logger.logOutgoing("turn/start", {
      apiKey: "should-be-hidden",
      authorization: "Bearer sk-ant-secret1234567890",
      prompt: "Using token my-custom-secret-value and sk-proj-abcdef1234567890",
    });
    logger.logIncoming("turn/delta", { text: "hello" });
    logger.logStderr("warning: slow mcp");
    await logger.close();

    const files = (await readdir(dir)).sort();
    expect(files).toContain("events.codex.thread_123_abc.log");
    expect(files).toContain("events.codex.thread_123_abc.log.1");
    expect(files.length).toBeLessThanOrEqual(3);

    const allText = (
      await Promise.all(files.map((file) => readFile(path.join(dir, file), "utf8")))
    ).join("\n");
    expect(allText).not.toContain("should-be-hidden");
    expect(allText).not.toContain("my-custom-secret-value");
    expect(allText).not.toContain("sk-proj-abcdef1234567890");
    expect(allText).not.toContain("sk-ant-secret1234567890");
    expect(allText).toContain("[redacted]");
    expect(allText).toContain("warning: slow mcp");
  });

  it("writes what came in during one write together in the next, in order, within a file's size", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opensteer-protocol-log-"));
    tempDirs.push(dir);
    vi.mocked(appendFile).mockClear();
    const logger = createProviderProtocolLogger({
      directory: dir,
      driver: "claude",
      maxBytes: 16_384,
      sessionKey: "thr-1",
    });
    for (let index = 0; index < 200; index += 1) logger.logIncoming("word", { index });
    await logger.close();

    const files = (await readdir(dir)).sort().reverse();
    expect(vi.mocked(appendFile).mock.calls.length).toBeLessThanOrEqual(files.length);
    for (const file of files)
      expect((await stat(path.join(dir, file))).size).toBeLessThanOrEqual(16_384);
    const lines = (await Promise.all(files.map((file) => readFile(path.join(dir, file), "utf8"))))
      .join("")
      .trim()
      .split("\n");
    expect(
      lines.map((line) => (JSON.parse(line) as { data: { index: number } }).data.index),
    ).toEqual(Array.from({ length: 200 }, (_, index) => index));
  });
});
