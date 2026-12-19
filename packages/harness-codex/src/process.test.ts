import { collectStreamText, spawnSupervised } from "@opensteer/harness";
import { delay } from "@opensteer/shared/delay";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { OpensteerError } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { initializeCodexClient } from "./app-server.js";
import { CodexStdioClient, codexTransportDefaults } from "./process.js";

const fakeServer = fileURLToPath(
  new URL("./test-fixtures/fake-codex-app-server.mjs", import.meta.url),
);
const lifecycleServer = fileURLToPath(
  new URL("./test-fixtures/process-lifecycle.mjs", import.meta.url),
);

describe("Codex stdio process", () => {
  it("keeps the recovery engine alive when its killed parent closes stdout during a write", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-codex-survival-"));
    const capture = join(directory, "capture.jsonl");
    const child = spawn(
      process.execPath,
      [fakeServer, "--survive-parent", `--capture=${capture}`],
      {
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    let enginePid: number | undefined;
    try {
      child.stdout.destroy();
      child.stdin.end(JSON.stringify({ id: 1, method: "initialize", params: {} }) + "\n");
      await vi.waitFor(
        async () => {
          expect(
            await readFile(capture, "utf8"),
            "engine never acknowledged the broken pipe",
          ).toContain('"recoveryBrokenPipe":true');
          const records = (await readFile(capture, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          enginePid = records.find((record) => record.fakeCodexProcess)?.fakeCodexProcess.pid;
          expect(enginePid).toBeTypeOf("number");
          expect(() => process.kill(enginePid!, 0)).not.toThrow();
          expect(child.exitCode).toBeNull();
          expect(() => process.kill(child.pid!, 0)).not.toThrow();
        },
        { timeout: 2000 },
      );
    } finally {
      child.kill("SIGTERM");
      if (enginePid !== undefined) killFixture(enginePid);
      await withTimeout(exited, 2000, {
        timeoutError: () => new Error("Recovery fixture did not exit during cleanup"),
      });
      await rm(directory, { recursive: true, force: true });
    }
  });

  async function runKilledRunnerSupervisorRecoveryCheck(expectReaped: boolean): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-codex-orphan-"));
    const capture = join(directory, "capture.jsonl");
    const engine = spawnSupervised({
      executable: process.execPath,
      args: [
        fakeServer,
        "--scenario=recovery-held",
        "--survive-parent",
        "--recovery-tool",
        `--capture=${capture}`,
      ],
      cwd: directory,
      environment: {},
      output: "raw",
    });
    const output = collectStreamText(engine.stdout);
    const errors = collectStreamText(engine.stderr);
    let pids: number[] = [];
    try {
      for (const message of [
        { id: 1, method: "initialize", params: {} },
        { id: 2, method: "thread/start", params: {} },
        { id: 3, method: "turn/start", params: { threadId: "codex-thread-1", input: [] } },
      ])
        engine.child.stdin.write(JSON.stringify(message) + "\n");
      await vi.waitFor(
        async () => {
          const records = (await readFile(capture, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          pids = records.flatMap((record) =>
            record.recoveryTurn
              ? [record.recoveryTurn.pid]
              : record.recoveryChild
                ? [record.recoveryChild.pid]
                : [],
          );
          expect(pids).toHaveLength(2);
        },
        { timeout: 2000 },
      );
      // EOF on this pipe is what SIGKILL of the owning Runner leaves behind.
      const control = engine.child.stdio[3];
      if (!control || typeof control === "number" || !("destroy" in control))
        throw new Error("No supervisor control pipe");
      control.destroy();
      await withTimeout(engine.exited, 2000, {
        timeoutError: () => new Error("Supervisor did not finish its parent-death cleanup"),
      });
      if (expectReaped) {
        // On Linux, opensteer-process-supervisor enables PR_SET_CHILD_SUBREAPER
        // and reaps detached descendants on parent-death cleanup before exiting.
        for (const pid of pids)
          expect(
            () => process.kill(pid, 0),
            `Linux subreaper must reap detached recovery PID ${pid} before supervisor exit`,
          ).toThrow();
      } else {
        for (const pid of pids)
          expect(
            () => process.kill(pid, 0),
            `Recovery PID ${pid} must survive supervisor cleanup on macOS`,
          ).not.toThrow();
      }
    } finally {
      for (const pid of pids) killFixture(pid);
      await engine.terminate(0);
      await withTimeout(Promise.all([output, errors]), 2000, {
        timeoutError: () => new Error("Recovery fixture pipes did not close"),
      });
      await rm(directory, { recursive: true, force: true });
    }
  }

  it.runIf(process.platform === "linux")(
    "reaps detached recovery processes when the killed Runner's supervisor finishes on Linux",
    async () => {
      await runKilledRunnerSupervisorRecoveryCheck(true);
    },
  );

  it.runIf(process.platform === "darwin")(
    "leaves detached recovery processes alive after the killed Runner's supervisor finishes on macOS",
    async () => {
      await runKilledRunnerSupervisorRecoveryCheck(false);
    },
  );

  it("initializes explicitly configured Codex storage roots before starting app-server", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-codex-process-test-"));
    const providerHome = join(directory, "private", "harness-state", "codex");
    const sqliteHome = join(directory, "cache", "codex-sqlite");
    const lifetime = new AbortController();
    let client: CodexStdioClient | undefined;
    try {
      client = await CodexStdioClient.start({
        cwd: directory,
        environment: stringEnvironment({
          ...process.env,
          CODEX_HOME: providerHome,
          CODEX_SQLITE_HOME: sqliteHome,
          FAKE_CODEX_SCENARIO: "normal",
        }),
        launch: { arguments: [fakeServer], executable: process.execPath },
        onFailure: () => undefined,
        onMethodMessage: () => undefined,
        signal: lifetime.signal,
      });

      expect((await stat(providerHome)).isDirectory()).toBe(true);
      expect((await stat(sqliteHome)).isDirectory()).toBe(true);
    } finally {
      lifetime.abort();
      await client?.close(0);
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("bounds retained stderr without exposing it in the public failure message", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-codex-process-test-"));
    const failure = deferred<OpensteerError>();
    const lifetime = new AbortController();
    const client = await CodexStdioClient.start({
      transport: {
        maxStderrBytes: 1_024,
      },
      cwd: directory,
      environment: stringEnvironment({ ...process.env, FAKE_CODEX_SCENARIO: "stderr-tail" }),
      launch: { arguments: [fakeServer], executable: process.execPath },
      onFailure: failure.resolve,
      onMethodMessage: () => undefined,
      signal: lifetime.signal,
    });
    try {
      await client.request("initialize", {
        capabilities: { experimentalApi: true, requestAttestation: false },
        clientInfo: { name: "opensteer_test", title: "Opensteer Test", version: "0.0.0" },
      });
      await client.notify("initialized", {});
      await client.request("thread/start", { cwd: directory });
      await client.request("turn/start", {
        input: [{ text: "Crash", text_elements: [], type: "text" }],
        threadId: "codex-thread-1",
      });
      const error = await withTimeout(failure.promise, 2_000, {
        timeoutError: () => new Error("Timed out waiting for process failure"),
      });
      const stderr = error.details?.stderr;
      expect(error.message).not.toContain("HEAD-");
      expect(error.message).not.toContain("-TAIL");
      expect(typeof stderr).toBe("string");
      expect(Buffer.byteLength(String(stderr), "utf8")).toBeLessThanOrEqual(1_024);
      expect(stderr).not.toContain("HEAD-");
      expect(stderr).toContain("-TAIL");
    } finally {
      lifetime.abort();
      await client.close(0);
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("fails only a timed-out request, with a bounded redacted stderr diagnostic", async ({
    signal,
  }) => {
    const longSecret = "z".repeat(1_200);
    const fixture = await startLifecycleClient("timeout", longSecret);
    try {
      // First observe the diagnostic at the parent. Spawning the child does
      // not prove it ran, and stdout/stderr travel over independent pipes.
      await fixture.client.notify("test/diagnostic", {});
      while (!fixture.client.stderrText().endsWith("api key deployment-secret")) {
        await delay(0, signal);
      }
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const request = fixture.client.request("initialize", {}, 100);
      const rejected = request.then(
        () => {
          throw new Error("A request Codex never answered resolved");
        },
        (error: unknown) => error as OpensteerError,
      );
      await vi.advanceTimersByTimeAsync(100);
      const error = await rejected;
      expect(error).toMatchObject({
        code: "timeout",
        details: { method: "initialize", timeoutMs: 100 },
      });
      // Other conversations on the process go on; the owner hears of it.
      expect(fixture.client.failed).toBe(false);
      expect(fixture.timedOut).toEqual(["initialize"]);
      const stderr = String(error.details?.stderr);
      expect(stderr).toContain("Codex provider startup blocked");
      expect(stderr).toContain("Bearer [REDACTED]");
      expect(stderr).toContain("[OPAQUE_CREDENTIAL]");
      expect(stderr).not.toContain("deployment-secret");
      // A proxy address the engine prints can carry a password.
      expect(stderr).not.toContain("fake-proxy-password");
      expect(stderr).toContain("http://[REDACTED]@proxy.example.test:8080");
      expect(stderr).not.toContain("bearer-secret");
      expect(stderr).not.toContain("os_secret_session");
      expect(stderr).not.toContain("z".repeat(20));
      expect(stderr).not.toContain("HEAD-");
      expect(Buffer.byteLength(stderr, "utf8")).toBeLessThanOrEqual(1_024);
    } finally {
      vi.useRealTimers();
      await fixture.close();
    }
  });

  it("fails a process that stops reading its input within a request's deadline", async () => {
    const fixture = await startLifecycleClient("no-read");
    try {
      // Larger than a pipe holds, so the write itself cannot finish.
      const request = fixture.client.request(
        "test/large",
        { payload: "x".repeat(1024 * 1024) },
        100,
      );
      await expect(request).rejects.toMatchObject({ code: "timeout" });
      expect(fixture.client.failed).toBe(true);
      await expect(fixture.failure.promise).resolves.toMatchObject({ code: "timeout" });
    } finally {
      await fixture.close();
    }
  });

  it("rejects a request without its own deadline when the process lifetime is aborted", async () => {
    const fixture = await startLifecycleClient("timeout");
    try {
      const request = fixture.client.request("initialize", {}, null);
      fixture.lifetime.abort(new Error("test cancellation"));
      await expect(request).rejects.toMatchObject({
        code: "harness_error",
        message: "Codex app-server connection closed",
      });
      expect(fixture.client.failed).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  it("rejects a request without its own deadline when the app-server exits", async () => {
    const fixture = await startLifecycleClient("exit");
    try {
      await expect(fixture.client.request("initialize", {}, null)).rejects.toMatchObject({
        code: "harness_error",
        details: { code: 23 },
        message: expect.stringContaining("code 23"),
      });
      expect(fixture.client.failed).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it("scrubs a configured proxy password printed separately by the Codex app-server", async () => {
    const proxy = "http://alice:p@ss-word@proxy.invalid:8080";
    const fixture = await startLifecycleClient("exit", "agent-tools-secret", proxy);
    try {
      await expect(fixture.client.request("initialize", {}, null)).rejects.toMatchObject({
        details: {
          stderr: expect.stringContaining(
            "proxy http://[REDACTED]@proxy.invalid:8080; password [REDACTED]",
          ),
        },
      });
    } finally {
      await fixture.close();
    }
  });

  it("uses T3-parity RPC and initialize timeout defaults", () => {
    expect(codexTransportDefaults.requestTimeoutMs).toBe(120_000);
    expect(codexTransportDefaults.initializeTimeoutMs).toBe(30_000);
  });

  it("logs and ignores stray non-JSON stdout and unknown response IDs without killing the client", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-codex-stray-"));
    const failure = deferred<OpensteerError>();
    const lifetime = new AbortController();
    const warnings: string[] = [];
    const client = await CodexStdioClient.start({
      cwd: directory,
      environment: stringEnvironment({
        ...process.env,
        FAKE_CODEX_SCENARIO: "stray-stdout-and-unknown-id",
      }),
      launch: { arguments: [fakeServer], executable: process.execPath },
      log: (_level, event) => {
        warnings.push(event);
      },
      onFailure: failure.resolve,
      onMethodMessage: () => undefined,
      signal: lifetime.signal,
    });
    try {
      await initializeCodexClient(client, {
        capabilities: { experimentalApi: true, requestAttestation: false },
        clientInfo: { name: "opensteer_test", title: "Opensteer Test", version: "0.0.0" },
      });
      await client.request("thread/start", { cwd: directory });
      await client.request("turn/start", {
        input: [{ text: "Trigger stray frames", text_elements: [], type: "text" }],
        threadId: "codex-thread-1",
      });
      // Subsequent RPC still succeeds on the same live client.
      await expect(client.request("config/read", { cwd: directory })).resolves.toBeDefined();
      expect(client.failed).toBe(false);
      expect(warnings).toContain("codex.process.stray-stdout");
      expect(warnings).toContain("codex.process.unknown-response-id");
    } finally {
      lifetime.abort();
      await client.close(0);
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("bounds initialize RPC with initializeTimeoutMs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-codex-init-timeout-"));
    const failure = deferred<OpensteerError>();
    const lifetime = new AbortController();
    const client = await CodexStdioClient.start({
      cwd: directory,
      environment: stringEnvironment({
        ...process.env,
        FAKE_CODEX_SCENARIO: "handshake-timeout",
      }),
      launch: { arguments: [fakeServer], executable: process.execPath },
      onFailure: failure.resolve,
      onMethodMessage: () => undefined,
      signal: lifetime.signal,
      transport: { initializeTimeoutMs: 100 },
    });
    try {
      await expect(
        initializeCodexClient(client, {
          capabilities: { experimentalApi: true, requestAttestation: false },
          clientInfo: { name: "opensteer_test", title: "Opensteer Test", version: "0.0.0" },
        }),
      ).rejects.toMatchObject({
        code: "timeout",
        details: { method: "initialize", timeoutMs: 100 },
      });
    } finally {
      lifetime.abort();
      await client.close(0);
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("tolerates -32600 Already initialized in initializeCodexClient", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-codex-already-init-"));
    const failure = deferred<OpensteerError>();
    const lifetime = new AbortController();
    const logs: string[] = [];
    const client = await CodexStdioClient.start({
      cwd: directory,
      environment: stringEnvironment({
        ...process.env,
        FAKE_CODEX_SCENARIO: "already-initialized",
      }),
      launch: { arguments: [fakeServer], executable: process.execPath },
      onFailure: failure.resolve,
      onMethodMessage: () => undefined,
      signal: lifetime.signal,
    });
    try {
      const version = await initializeCodexClient(
        client,
        {
          capabilities: { experimentalApi: true, requestAttestation: false },
          clientInfo: { name: "opensteer_test", title: "Opensteer Test", version: "0.0.0" },
        },
        {
          log: (_level, event) => {
            logs.push(event);
          },
        },
      );
      expect(version).toBeUndefined();
      expect(logs).toContain("codex.app-server.already-initialized");
      // Server remains completely usable after tolerating Already initialized.
      await expect(client.request("config/read", { cwd: directory })).resolves.toBeDefined();
      expect(client.failed).toBe(false);
    } finally {
      lifetime.abort();
      await client.close(0);
      await rm(directory, { force: true, recursive: true });
    }
  });
});

async function startLifecycleClient(
  scenario: "exit" | "no-read" | "timeout",
  agentToolsToken = "agent-tools-secret",
  proxy?: string,
): Promise<{
  readonly client: CodexStdioClient;
  readonly close: () => Promise<void>;
  readonly failure: ReturnType<typeof deferred<OpensteerError>>;
  readonly lifetime: AbortController;
  readonly timedOut: string[];
}> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-codex-process-test-"));
  const failure = deferred<OpensteerError>();
  const lifetime = new AbortController();
  const timedOut: string[] = [];
  const client = await CodexStdioClient.start({
    transport: {
      maxStderrBytes: 1_024,
    },
    cwd: directory,
    environment: stringEnvironment({
      ...process.env,
      FAKE_CODEX_PROCESS_SCENARIO: scenario,
      OPENSTEER_AGENT_TOOLS_TOKEN: agentToolsToken,
      OPENSTEER_TEST_API_KEY: "deployment-secret",
      ...(proxy ? { HTTPS_PROXY: proxy, FAKE_CODEX_PROXY_DIAGNOSTIC: "1" } : {}),
    }),
    launch: { arguments: [lifecycleServer], executable: process.execPath },
    onFailure: failure.resolve,
    onMethodMessage: () => undefined,
    onRequestTimeout: (method) => {
      timedOut.push(method);
    },
    signal: lifetime.signal,
  });
  return {
    client,
    failure,
    lifetime,
    timedOut,
    close: async () => {
      lifetime.abort();
      await client.close(0);
      await rm(directory, { force: true, recursive: true });
    },
  };
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  if (!resolvePromise) throw new Error("Deferred failed to initialize");
  return { promise, resolve: resolvePromise };
}

function stringEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

function killFixture(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}
