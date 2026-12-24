import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const appendSpy = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    appendFile: (async (...args: Parameters<typeof actual.appendFile>) => {
      await appendSpy(...args);
      return actual.appendFile(...args);
    }) as typeof actual.appendFile,
  };
});

import {
  createProviderProtocolLogger,
  noopProtocolLogger,
  type ProviderProtocolLogger,
} from "./protocol-logger.js";

const tempDirs: string[] = [];

afterEach(async () => {
  appendSpy.mockClear();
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

  async function streamLogger(maxBytes?: number, maxBackups?: number) {
    const dir = await mkdtemp(path.join(tmpdir(), "opensteer-protocol-log-"));
    tempDirs.push(dir);
    const open = () =>
      createProviderProtocolLogger({
        directory: dir,
        driver: "claude",
        sessionKey: "thr",
        ...(maxBytes ? { maxBytes } : {}),
        ...(maxBackups ? { maxBackups } : {}),
      });
    const logger = open();
    const file = path.join(dir, "events.claude.thr.log");
    const events = async (name = file) =>
      (await readFile(name, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { event: string }).event);
    return { logger, open, file, events };
  }

  it("writes a stream's lines together once a second, in order, and leaves none behind on close", async () => {
    const { logger, file, events } = await streamLogger();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sent = Array.from({ length: 60 }, (_, index) => `frame-${index}`);
    try {
      for (const event of sent) {
        logger.logIncoming(event, { text: "words " });
        await vi.advanceTimersByTimeAsync(40);
      }
    } finally {
      vi.useRealTimers();
    }
    await logger.close();
    // 2.4 seconds of frames: two on the timer and the rest on close.
    expect(appendSpy).toHaveBeenCalledTimes(3);
    expect(await events()).toEqual(sent);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    logger.logIncoming("late");
    await logger.close();
    expect(await events()).toEqual(sent);
  });

  it("keeps the last frames of an engine that crashed, though nothing closes its log", async () => {
    const { logger, events } = await streamLogger();
    logger.logIncoming("last frame");
    await vi.waitFor(async () => expect(await events()).toEqual(["last frame"]), {
      timeout: 3_000,
    });
  });

  it.each([
    ["stderr", (log: ProviderProtocolLogger) => log.logStderr("panic")],
    ["process.exited", (log: ProviderProtocolLogger) => log.logMeta("process.exited", { code: 1 })],
    ["result/error", (log: ProviderProtocolLogger) => log.logIncoming("result/error")],
  ])("writes %s at once, after the frames before it", async (event, write) => {
    const { logger, events } = await streamLogger();
    logger.logIncoming("frame");
    write(logger);
    await vi.waitFor(async () => expect(await events()).toEqual(["frame", event]), {
      interval: 10,
      timeout: 700,
    });
  });

  it("keeps what explains a failure when the frames before it cannot be written", async () => {
    const { logger, events } = await streamLogger();
    appendSpy.mockRejectedValueOnce(new Error("The disk is full"));
    logger.logIncoming("frame-1");
    logger.logIncoming("frame-2");
    logger.logStderr("panic");
    logger.logMeta("process.exited", { code: 1 });
    logger.logIncoming("frame-3");
    await logger.close();
    expect(await events()).toEqual(["stderr", "process.exited", "frame-3"]);
  });

  it("writes a full buffer at once and keeps the bound on lines not yet written", async () => {
    const { logger, events } = await streamLogger();
    for (let index = 0; index < 600; index += 1) logger.logIncoming(`frame-${index}`);
    await vi.waitFor(async () => expect(await events()).toHaveLength(512), {
      interval: 10,
      timeout: 700,
    });
    logger.logIncoming("after");
    await logger.close();
    expect((await events()).at(-1)).toBe("after");
  });

  it("rotates inside a batch, so no file passes its limit", async () => {
    const { logger, file, events } = await streamLogger(4_096);
    const sent = Array.from({ length: 30 }, (_, index) => `frame-${index}`);
    for (const event of sent) logger.logIncoming(event, "x".repeat(200));
    await logger.close();
    const files = [`${file}.2`, `${file}.1`, file];
    for (const name of files) expect((await stat(name)).size).toBeLessThanOrEqual(4_096);
    const kept = (await Promise.all(files.map(events))).flat();
    expect(kept).toEqual(sent.slice(-kept.length));
  });

  // A task's next session can log while its last one is still closing.
  it("keeps the order of two loggers of one file, and the lines of the one still open", async () => {
    const { logger: last, open, events } = await streamLogger();
    const next = open();
    last.logIncoming("last-1");
    next.logIncoming("next-1");
    last.logMeta("last-2");
    next.logIncoming("next-2");
    await last.close();
    next.logIncoming("next-3");
    await next.close();
    expect(await events()).toEqual(["last-1", "next-1", "last-2", "next-2", "next-3"]);
  });

  it("rotates one file once for two loggers, so neither loses lines", async () => {
    const { logger: last, open, file, events } = await streamLogger(4_096, 20);
    const next = open();
    const sent = Array.from({ length: 160 }, (_, index) => `frame-${index}`);
    for (const [index, event] of sent.entries()) {
      (index % 2 ? next : last).logIncoming(event, "x".repeat(200));
      // Both write and rotate at once where they do not share a queue.
      if (index % 20 === 19) {
        last.logMeta("note");
        next.logMeta("note");
      }
    }
    await Promise.all([last.close(), next.close()]);
    const files = [...Array(20).keys()].map((index) => `${file}.${20 - index}`);
    const kept = (await Promise.all([...files, file].map((name) => events(name)))).flat();
    expect(kept.filter((event) => event !== "note")).toEqual(sent);
    for (const name of [...files, file])
      expect((await stat(name).catch(() => ({ size: 0 }))).size).toBeLessThanOrEqual(4_096);
  });
});
