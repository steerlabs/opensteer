import { Deferred } from "@opensteer/harness";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpencodeEventFollower } from "./event-follower.js";
import { OpencodeServerExitedError } from "./failures.js";
import type { OpencodeEvent } from "./protocol.js";
import type { RunningOpencodeServer } from "./server.js";
import {
  OpencodeServerLedger,
  parseDarwinPsOutput,
  runsServeCommand,
  type ObservedProcess,
  type ProcessInspector,
} from "./server-ledger.js";
import { OpencodeServerOwner } from "./server-owner.js";
import { opencodeServerCapabilities } from "./version.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeInspector(options: {
  ownerPid?: number;
  processes: Map<number, ObservedProcess>;
  aliveGroups?: Set<number>;
  killAfterSigtermPolls?: number;
}) {
  const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
  const aliveGroups = options.aliveGroups ?? new Set<number>();
  let pollsRemaining = options.killAfterSigtermPolls ?? 0;

  const inspector: ProcessInspector = {
    platform: "darwin",
    ownerPid: options.ownerPid ?? 1000,
    async observe(pid) {
      return options.processes.get(pid);
    },
    async observeGroup(pgid) {
      return [...options.processes.values()].filter((p) => p.pgid === pgid);
    },
    signalGroup(pgid, signal) {
      signals.push({ pgid, signal });
      if (signal === "SIGTERM" && pollsRemaining === 0) {
        aliveGroups.delete(pgid);
      }
      if (signal === "SIGKILL") {
        aliveGroups.delete(pgid);
      }
    },
    groupExists(pgid) {
      if (!aliveGroups.has(pgid)) return false;
      if (pollsRemaining > 0) {
        pollsRemaining -= 1;
        if (pollsRemaining === 0) aliveGroups.delete(pgid);
      }
      return aliveGroups.has(pgid);
    },
    async sleep() {},
  };

  return { inspector, signals, aliveGroups };
}

function makeFakeRunningServer(options: {
  baseUrl?: URL;
  password?: string;
  version?: string;
  transport?: RunningOpencodeServer["transport"];
  onStop?: () => void;
}) {
  const lifetime = new AbortController();
  const exitedDeferred = new Deferred<OpencodeServerExitedError>();
  let stopped = false;

  const crash = (code = 23, stderr = "boom") => {
    if (lifetime.signal.aborted) return;
    const error = new OpencodeServerExitedError(code, null, stderr);
    lifetime.abort(error);
    exitedDeferred.resolve(error);
  };

  const server = {
    baseUrl: options.baseUrl ?? new URL("http://127.0.0.1:1"),
    password: options.password ?? "pw",
    version: options.version ?? "2.5.1",
    capabilities: opencodeServerCapabilities(options.version ?? "2.5.1"),
    pid: 12345,
    secrets: ["pw"],
    transport: options.transport ?? {},
    exitSignal: lifetime.signal,
    exited: exitedDeferred.promise,
    get isRunning() {
      return !lifetime.signal.aborted;
    },
    attachProtocolLogger() {
      return () => undefined;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      options.onStop?.();
      crash(0, "");
    },
  } as unknown as RunningOpencodeServer;

  return { server, crash, isStopped: () => stopped };
}

describe("OpencodeServerLedger", () => {
  it("parses macOS ps output accurately", () => {
    const parsed = parseDarwinPsOutput(
      [
        "  4210   4210 S    Thu Dec 19 10:15:30 2026 /usr/local/bin/opencode serve --hostname 127.0.0.1 --port 0",
        "  4211   4210 Z    Thu Dec 19 10:15:31 2026 (opencode)",
      ].join("\n"),
    );
    expect(parsed).toEqual([
      {
        pid: 4210,
        pgid: 4210,
        zombie: false,
        startTime: "Thu Dec 19 10:15:30 2026",
        command: "/usr/local/bin/opencode serve --hostname 127.0.0.1 --port 0",
      },
      {
        pid: 4211,
        pgid: 4210,
        zombie: true,
        startTime: "Thu Dec 19 10:15:31 2026",
        command: "(opencode)",
      },
    ]);
    expect(
      runsServeCommand("/usr/local/bin/opencode serve --hostname 127.0.0.1 --port 0", [
        "serve",
        "--hostname",
        "127.0.0.1",
        "--port",
        "0",
      ]),
    ).toBe(true);
  });

  it("tracks a live server atomically and forgets it cleanly on stop", async () => {
    const stateDir = await makeTempDir("opensteer-ledger-track-");
    const processes = new Map<number, ObservedProcess>([
      [
        1000,
        {
          pid: 1000,
          pgid: 1000,
          zombie: false,
          startTime: "Thu Dec 19 10:00:00 2026",
          command: "node runner",
        },
      ],
      [
        5000,
        {
          pid: 5000,
          pgid: 5000,
          zombie: false,
          startTime: "Thu Dec 19 10:01:00 2026",
          command: "supervisor -- opencode serve --hostname 127.0.0.1 --port 0",
        },
      ],
    ]);
    const { inspector } = makeFakeInspector({ processes, aliveGroups: new Set([5000]) });
    const ledger = new OpencodeServerLedger({ stateDir, inspector });

    const forget = await ledger.track({
      pgid: 5000,
      port: 43210,
      args: ["serve", "--hostname", "127.0.0.1", "--port", "0"],
    });
    const files = await readdir(ledger.ledgerDir);
    expect(files).toEqual(["5000.json"]);
    const saved = JSON.parse(await readFile(join(ledger.ledgerDir, "5000.json"), "utf8"));
    expect(saved).toMatchObject({
      version: 1,
      pgid: 5000,
      pid: 5000,
      port: 43210,
      stateDir,
      owner: { pid: 1000, startTime: "Thu Dec 19 10:00:00 2026" },
    });

    await forget();
    expect(await readdir(ledger.ledgerDir)).toEqual([]);
  });

  it("reaps dead-owner orphans with SIGTERM -> SIGKILL, leaves live owners and reused PIDs alone", async () => {
    const stateDir = await makeTempDir("opensteer-ledger-reap-");
    const ledgerDir = join(stateDir, "opencode-servers");
    await mkdir(ledgerDir, { recursive: true });

    const args = ["serve", "--hostname", "127.0.0.1", "--port", "0"];
    // 1. Live owner (pid 1000 still matches startTime) -> must NOT reap or delete file.
    await writeFile(
      join(ledgerDir, "2001.json"),
      JSON.stringify({
        version: 1,
        pgid: 2001,
        pid: 2001,
        startTime: "Thu Dec 19 10:01:00 2026",
        command: "opencode serve --hostname 127.0.0.1 --port 0",
        args,
        port: 1001,
        stateDir,
        owner: { pid: 1000, startTime: "Thu Dec 19 10:00:00 2026" },
      }),
    );
    // 2. Dead owner + verified stubborn orphan -> SIGTERM then SIGKILL, remove file.
    await writeFile(
      join(ledgerDir, "2002.json"),
      JSON.stringify({
        version: 1,
        pgid: 2002,
        pid: 2002,
        startTime: "Thu Dec 19 09:00:00 2026",
        command: "opencode serve --hostname 127.0.0.1 --port 0",
        args,
        port: 1002,
        stateDir,
        owner: { pid: 999, startTime: "Thu Dec 19 08:59:00 2026" },
      }),
    );
    // 3. Dead owner + reused PID (different startTime & command) -> must NOT signal, remove stale file.
    await writeFile(
      join(ledgerDir, "2003.json"),
      JSON.stringify({
        version: 1,
        pgid: 2003,
        pid: 2003,
        startTime: "Thu Dec 19 09:00:00 2026",
        command: "opencode serve --hostname 127.0.0.1 --port 0",
        args,
        port: 1003,
        stateDir,
        owner: { pid: 998, startTime: "Thu Dec 19 08:59:00 2026" },
      }),
    );
    // 4. Corrupt JSON file -> cleaned up cleanly.
    await writeFile(join(ledgerDir, "2004.json"), "{not-json");

    const processes = new Map<number, ObservedProcess>([
      [
        1000,
        {
          pid: 1000,
          pgid: 1000,
          zombie: false,
          startTime: "Thu Dec 19 10:00:00 2026",
          command: "node runner",
        },
      ],
      [
        2001,
        {
          pid: 2001,
          pgid: 2001,
          zombie: false,
          startTime: "Thu Dec 19 10:01:00 2026",
          command: "opencode serve --hostname 127.0.0.1 --port 0",
        },
      ],
      [
        2002,
        {
          pid: 2002,
          pgid: 2002,
          zombie: false,
          startTime: "Thu Dec 19 09:00:00 2026",
          command: "opencode serve --hostname 127.0.0.1 --port 0",
        },
      ],
      [
        2003,
        {
          pid: 2003,
          pgid: 2003,
          zombie: false,
          startTime: "Thu Dec 19 10:05:00 2026",
          command: "/usr/bin/unrelated-app",
        },
      ],
    ]);

    const { inspector, signals } = makeFakeInspector({
      processes,
      aliveGroups: new Set([2001, 2002, 2003]),
      killAfterSigtermPolls: 99,
    });
    const ledger = new OpencodeServerLedger({
      stateDir,
      inspector,
      sigtermPollAttempts: 3,
      sigtermPollMs: 1,
    });

    const reaped = await ledger.reapOrphans();
    expect(reaped).toBe(1);
    expect(signals).toEqual([
      { pgid: 2002, signal: "SIGTERM" },
      { pgid: 2002, signal: "SIGKILL" },
    ]);
    // Only the live-owner entry remains.
    expect(await readdir(ledgerDir)).toEqual(["2001.json"]);
  });
});

describe("OpencodeServerOwner", () => {
  it("ref-counts concurrent borrowers on one process, shuts down after idle grace, and supports immediate close", async () => {
    const root = await makeTempDir("opensteer-owner-");
    let starts = 0;
    const handles: Array<ReturnType<typeof makeFakeRunningServer>> = [];
    const owner = new OpencodeServerOwner({
      dataHome: join(root, "data"),
      stateHome: join(root, "state"),
      idleShutdownMs: 60,
      startServer: async () => {
        starts += 1;
        const handle = makeFakeRunningServer({});
        handles.push(handle);
        return handle.server;
      },
    });

    const request = {
      mode: "run" as const,
      shared: true,
      buildOptions: () =>
        ({
          cacheHome: join(root, "cache"),
          configHome: join(root, "config"),
          dataHome: join(root, "data"),
          environment: {},
          executable: process.execPath,
          stateHome: join(root, "state"),
          workingDirectory: root,
        }) as const,
    };

    const lease1 = await owner.acquire(request);
    const lease2 = await owner.acquire(request);
    // An inspection borrows the SAME running "run" server without starting a second one.
    const inspectLease = await owner.acquire({ ...request, mode: "inspect" });
    expect(starts).toBe(1);
    expect(lease1.server).toBe(lease2.server);
    expect(inspectLease.server).toBe(lease1.server);
    expect(owner.borrowers).toBe(3);

    // Double-release is idempotent and cannot underflow refcount.
    await lease1.release();
    await lease1.release();
    expect(owner.borrowers).toBe(2);
    await inspectLease.release();
    expect(owner.borrowers).toBe(1);
    expect(handles[0]!.isStopped()).toBe(false);

    // Final release keeps server warm until idleShutdownMs elapses.
    await lease2.release();
    expect(owner.borrowers).toBe(0);
    expect(handles[0]!.isStopped()).toBe(false);

    // Acquiring before idle timeout cancels idle shutdown and reuses the warm server.
    const lease3 = await owner.acquire(request);
    expect(starts).toBe(1);
    expect(lease3.server).toBe(handles[0]!.server);
    await lease3.release();

    // Waiting past idleShutdownMs shuts down the idle server automatically.
    await vi.waitFor(() => expect(handles[0]!.isStopped()).toBe(true), {
      timeout: 1_000,
      interval: 10,
    });

    // Next acquire starts a fresh server; close() stops it immediately.
    const lease4 = await owner.acquire(request);
    expect(starts).toBe(2);
    await lease4.release();
    expect(handles[1]!.isStopped()).toBe(false);
    await owner.close();
    expect(handles[1]!.isStopped()).toBe(true);
  });

  it("serializes run acquire behind an active inspect server so two processes never touch SQLite concurrently", async () => {
    const root = await makeTempDir("opensteer-owner-mode-");
    let concurrentLive = 0;
    let maxConcurrentLive = 0;
    const modes: string[] = [];

    const owner = new OpencodeServerOwner({
      dataHome: join(root, "data"),
      stateHome: join(root, "state"),
      idleShutdownMs: 5_000,
      startServer: async (opts) => {
        modes.push(opts.mode ?? "unknown");
        concurrentLive += 1;
        maxConcurrentLive = Math.max(maxConcurrentLive, concurrentLive);
        return makeFakeRunningServer({
          onStop: () => {
            concurrentLive -= 1;
          },
        }).server;
      },
    });

    const baseOpts = () => ({
      cacheHome: join(root, "cache"),
      configHome: join(root, "config"),
      dataHome: join(root, "data"),
      environment: {},
      executable: process.execPath,
      stateHome: join(root, "state"),
      workingDirectory: root,
    });

    const inspectLease = await owner.acquire({
      mode: "inspect",
      shared: true,
      buildOptions: baseOpts,
    });
    const runPromise = owner.acquire({
      mode: "run",
      shared: true,
      buildOptions: baseOpts,
    });

    // Releasing inspect lets the owner stop inspect cleanly and then start run.
    await inspectLease.release();
    const runLease = await runPromise;
    expect(modes).toEqual(["inspect", "run"]);
    expect(maxConcurrentLive).toBe(1);

    await runLease.release();
    await owner.close();
  });
});

describe("OpencodeEventFollower correctness", () => {
  async function startSseFixture(onStream: (res: ServerResponse, attempt: number) => void) {
    let attempts = 0;
    const sockets = new Set<ServerResponse>();
    const server = createServer((req, res) => {
      if (req.url?.startsWith("/api/event")) {
        attempts += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        sockets.add(res);
        res.on("close", () => sockets.delete(res));
        onStream(res, attempts);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No address");
    return {
      url: new URL(`http://127.0.0.1:${address.port}`),
      close: () =>
        new Promise<void>((resolve) => {
          for (const res of sockets) res.destroy();
          server.close(() => resolve());
        }),
    };
  }

  it("tolerates frames arriving before server.connected without failing", async () => {
    const sse = await startSseFixture((res) => {
      res.write(
        `data: ${JSON.stringify({ id: "evt_pre", type: "session.created", data: { sessionID: "ses_1" } })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ type: "server.connected", data: { stream: "s1" } })}\n\n`,
      );
    });
    const controller = new AbortController();
    const received: OpencodeEvent[] = [];
    const preConnected: string[] = [];
    const fatals: unknown[] = [];
    const handle = makeFakeRunningServer({ baseUrl: sse.url });
    try {
      const follower = new OpencodeEventFollower({
        server: handle.server,
        signal: controller.signal,
        handle: (event) => received.push(event),
        reconcile: async () => undefined,
        afterFlush: () => undefined,
        isRelevant: () => true,
        onPreConnected: (type) => preConnected.push(type),
        onFatal: (error) => fatals.push(error),
      });
      await follower.ready();
      expect(preConnected).toEqual(["session.created"]);
      expect(received).toContainEqual(
        expect.objectContaining({ type: "session.created", data: { sessionID: "ses_1" } }),
      );
      expect(fatals).toEqual([]);
      controller.abort();
      await follower.done;
    } finally {
      await sse.close();
    }
  });

  it("does not drop a reconcile() queued during afterFlush()", async () => {
    const sse = await startSseFixture((res) => {
      res.write(
        `data: ${JSON.stringify({ type: "server.connected", data: { stream: "s1" } })}\n\n`,
      );
    });
    const controller = new AbortController();
    const handle = makeFakeRunningServer({ baseUrl: sse.url });
    let reconcileCount = 0;
    let afterFlushCount = 0;
    let follower!: OpencodeEventFollower;
    try {
      follower = new OpencodeEventFollower({
        server: handle.server,
        signal: controller.signal,
        handle: () => undefined,
        reconcile: async () => {
          reconcileCount += 1;
        },
        afterFlush: () => {
          afterFlushCount += 1;
          // Queue another reconcile synchronously inside afterFlush() on the first pass.
          if (afterFlushCount === 1) follower.reconcile();
        },
        isRelevant: () => true,
        onFatal: () => undefined,
      });
      await follower.ready();
      await vi.waitFor(() => expect(reconcileCount).toBe(2), { timeout: 2_000, interval: 10 });
      expect(afterFlushCount).toBe(2);
      controller.abort();
      await follower.done;
    } finally {
      await sse.close();
    }
  });

  it("keeps ready() timeout >= 20s and longer than reconcile() even when headerTimeoutMs is small", async () => {
    const sse = await startSseFixture((res) => {
      res.write(
        `data: ${JSON.stringify({ type: "server.connected", data: { stream: "s1" } })}\n\n`,
      );
    });
    const controller = new AbortController();
    const releaseReconcile = new Deferred<void>();
    const reconcileStarted = new Deferred<void>();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    // headerTimeoutMs is 50ms, reconcileTimeoutMs is 15_000ms:
    // previously ready() timed out at headerTimeoutMs (50ms) before reconcile finished!
    const handle = makeFakeRunningServer({
      baseUrl: sse.url,
      transport: { headerTimeoutMs: 50, reconcileTimeoutMs: 15_000 },
    });
    try {
      const follower = new OpencodeEventFollower({
        server: handle.server,
        signal: controller.signal,
        handle: () => undefined,
        reconcile: async () => {
          reconcileStarted.resolve();
          await releaseReconcile.promise;
        },
        afterFlush: () => undefined,
        isRelevant: () => true,
        onFatal: () => undefined,
      });
      const readyPromise = follower.ready();
      await reconcileStarted.promise;
      // First timeout call is from ready(): must be >= 20_000ms and > reconcileTimeoutMs.
      expect(timeoutSpy.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(20_000);
      releaseReconcile.resolve();
      await expect(readyPromise).resolves.toBeUndefined();
      controller.abort();
      await follower.done;
    } finally {
      timeoutSpy.mockRestore();
      await sse.close();
    }
  });

  it("restarts the server on mid-stream crash, re-subscribes SSE, and passes serverRestarted to reconcile", async () => {
    const sse1 = await startSseFixture((res) => {
      res.write(
        `data: ${JSON.stringify({ type: "server.connected", data: { stream: "s1" } })}\n\n`,
      );
    });
    const sse2 = await startSseFixture((res) => {
      res.write(
        `data: ${JSON.stringify({ type: "server.connected", data: { stream: "s2" } })}\n\n`,
      );
      setTimeout(() => {
        res.write(
          `data: ${JSON.stringify({ id: "evt_after", type: "session.execution.succeeded", data: { sessionID: "ses_1" } })}\n\n`,
        );
      }, 20);
    });
    const controller = new AbortController();
    const first = makeFakeRunningServer({
      baseUrl: sse1.url,
      transport: { reconnectBaseDelayMs: 10 },
    });
    const second = makeFakeRunningServer({
      baseUrl: sse2.url,
      transport: { reconnectBaseDelayMs: 10 },
    });
    const reconcileFlags: boolean[] = [];
    const received: OpencodeEvent[] = [];
    const fatals: unknown[] = [];
    let recoverCalls = 0;

    try {
      const follower = new OpencodeEventFollower({
        server: first.server,
        recoverServer: async () => {
          recoverCalls += 1;
          return second.server;
        },
        signal: controller.signal,
        handle: (event) => received.push(event),
        reconcile: async (_signal, ctx) => {
          reconcileFlags.push(ctx.serverRestarted);
        },
        afterFlush: () => undefined,
        isRelevant: () => true,
        onFatal: (error) => fatals.push(error),
      });
      await follower.ready();
      expect(reconcileFlags).toEqual([false]);

      // Crash the first server unexpectedly.
      first.crash(23, "OOM killed");

      await vi.waitFor(
        () =>
          expect(received).toContainEqual(
            expect.objectContaining({ type: "session.execution.succeeded" }),
          ),
        { timeout: 3_000, interval: 10 },
      );
      expect(recoverCalls).toBe(1);
      expect(reconcileFlags).toEqual([false, true]);
      expect(fatals).toEqual([]);
      controller.abort();
      await follower.done;
    } finally {
      await sse1.close();
      await sse2.close();
    }
  });

  it("caps server crash recovery at 4 retries before invoking onFatal", async () => {
    const sse = await startSseFixture((res) => {
      res.write(
        `data: ${JSON.stringify({ type: "server.connected", data: { stream: "s1" } })}\n\n`,
      );
    });
    const controller = new AbortController();
    const initial = makeFakeRunningServer({
      baseUrl: sse.url,
      transport: { reconnectBaseDelayMs: 5 },
    });
    let recoverCalls = 0;
    const fatals: unknown[] = [];

    try {
      const follower = new OpencodeEventFollower({
        server: initial.server,
        recoverServer: async () => {
          recoverCalls += 1;
          throw new Error(`restart failed #${recoverCalls}`);
        },
        signal: controller.signal,
        handle: () => undefined,
        reconcile: async () => undefined,
        afterFlush: () => undefined,
        isRelevant: () => true,
        onFatal: (error) => fatals.push(error),
      });
      await follower.ready();
      initial.crash(137, "SIGKILL");
      await follower.done;
      expect(recoverCalls).toBe(4);
      expect(fatals).toHaveLength(1);
      expect(String(fatals[0])).toContain("restart failed #4");
    } finally {
      await sse.close();
    }
  });
});
