import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createProviderProtocolLogger,
  noopProtocolLogger,
  protocolLogDirectory,
  pruneProtocolLogs,
  type ProviderProtocolLogger,
} from "./protocol-logger.js";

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
    logger.logIncoming("tool", { output: "github_pat_11SECRET0123456789secretgithubtoken" });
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
    expect(allText).not.toContain("secretgithubtoken");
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
    vi.mocked(appendFile).mockClear();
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
    expect(appendFile).toHaveBeenCalledTimes(3);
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
    vi.mocked(appendFile).mockRejectedValueOnce(new Error("The disk is full"));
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

describe("pruneProtocolLogs", () => {
  const day = 24 * 60 * 60 * 1_000;
  const mebibyte = 1_024 * 1_024;
  async function kept() {
    const data = await mkdtemp(path.join(tmpdir(), "opensteer-protocol-log-"));
    tempDirs.push(data);
    const directory = protocolLogDirectory(data);
    await mkdir(directory);
    const now = Date.now();
    /** A file of this size, last written so long ago; it takes no room on the disk. */
    const file = async (name: string, ageMs: number, bytes = 10, into = directory) => {
      const target = path.join(into, name);
      await writeFile(target, "");
      await truncate(target, bytes);
      const writtenAt = new Date(now - ageMs);
      await utimes(target, writtenAt, writtenAt);
    };
    const prune = async () => {
      await pruneProtocolLogs(directory, now);
      return (await readdir(directory)).sort();
    };
    return { data, directory, file, prune };
  }

  it("removes a log with its archives once nobody wrote to it for 14 days", async () => {
    const { file, prune } = await kept();
    await file("events.claude.thr_old.log", 15 * day);
    await file("events.claude.thr_old.log.1", 16 * day);
    // Its archive is old, the log is not.
    await file("events.codex.thr_new.log", 13 * day);
    await file("events.codex.thr_new.log.2", 40 * day);
    expect(await prune()).toEqual(["events.codex.thr_new.log", "events.codex.thr_new.log.2"]);
  });

  it("keeps 512 MiB, the oldest going first, and never a log that is being written", async () => {
    const { file, prune } = await kept();
    await file("events.claude.thr_a.log", 3 * day, 200 * mebibyte);
    await file("events.claude.thr_b.log", 2 * day, 200 * mebibyte);
    await file("events.claude.thr_c.log", day, 200 * mebibyte);
    expect(await prune()).toEqual(["events.claude.thr_b.log", "events.claude.thr_c.log"]);
    await file("events.claude.thr_d.log", 1_000, 600 * mebibyte);
    expect(await prune()).toEqual(["events.claude.thr_d.log"]);
  });

  it("touches no other file and nothing in a folder", async () => {
    const { directory, file, prune } = await kept();
    const others = [
      "events.log",
      "events.claude.log",
      "events.claude.thr_a.log.bak",
      "events.claude.thr_a.log.1.gz",
      "my-events.claude.thr_a.log",
      "notes.txt",
    ];
    for (const name of others) await file(name, 90 * day);
    const folder = path.join(directory, "events.claude.folder.log");
    await mkdir(folder);
    await file("events.claude.inside.log", 90 * day, 10, folder);
    expect(await prune()).toEqual([...others, "events.claude.folder.log"].sort());
    expect(await readdir(folder)).toHaveLength(1);
    await pruneProtocolLogs(path.join(directory, "missing"));
  });

  // A link needs a right of its own on Windows.
  it.skipIf(process.platform === "win32")("follows no link", async () => {
    const { data, directory, file, prune } = await kept();
    const theirs = path.join(data, "theirs");
    await mkdir(theirs);
    await file("events.claude.thr_a.log", 90 * day, 10, theirs);
    await symlink(
      path.join(theirs, "events.claude.thr_a.log"),
      path.join(directory, "events.claude.link.log"),
    );
    expect(await prune()).toEqual(["events.claude.link.log"]);
    // Nor when the logs' own directory is one.
    const linked = path.join(data, "linked");
    await symlink(theirs, linked);
    await pruneProtocolLogs(linked);
    expect(await readdir(theirs)).toEqual(["events.claude.thr_a.log"]);
  });
});
