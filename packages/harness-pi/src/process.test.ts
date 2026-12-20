import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderProtocolLogger, SupervisedProcess } from "@opensteer/harness";
import { PiRpcClient, runPiCommand } from "./process.js";

const fixture = vi.hoisted(() => ({
  errorCode: undefined as string | undefined,
  received: "",
  stderr: "auth diagnostic",
  terminated: 0,
  stillRunning: false,
  rpcMode: false,
  rpcChild: undefined as
    | (EventEmitter & { stdin: PassThrough; stdout: PassThrough; exitCode: number | null })
    | undefined,
  rpcStderr: undefined as PassThrough | undefined,
  rpcResolveExit: undefined as
    ((value: { code: number | null; signal: NodeJS.Signals | null }) => void) | undefined,
}));

vi.mock("@opensteer/harness", async (importOriginal) => {
  const original = await importOriginal<typeof import("@opensteer/harness")>();
  return {
    ...original,
    spawnSupervised: (): SupervisedProcess => {
      if (fixture.rpcMode) {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const child = Object.assign(new EventEmitter(), {
          exitCode: null as number | null,
          stdin,
          stdout,
        });
        fixture.rpcChild = child;
        fixture.rpcStderr = stderr;
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) => {
            fixture.rpcResolveExit = resolve;
          },
        );
        return {
          child: child as unknown as SupervisedProcess["child"],
          exited,
          stderr,
          stdout,
          terminate: async () => {
            fixture.terminated += 1;
            child.exitCode ??= 0;
            stdout.end();
            stderr.end();
            fixture.rpcResolveExit?.({ code: child.exitCode, signal: null });
          },
        };
      }
      const stdin = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          fixture.received += chunk.toString();
          callback();
        },
        final(callback) {
          process.nextTick(() =>
            callback(
              fixture.errorCode
                ? Object.assign(new Error("stdin closed"), { code: fixture.errorCode })
                : undefined,
            ),
          );
        },
      });
      return {
        child: { stdin } as unknown as SupervisedProcess["child"],
        stdout: (async function* () {
          yield Buffer.from('{"status":"ready"}');
        })(),
        stderr: (async function* () {
          yield Buffer.from(fixture.stderr);
        })(),
        exited: fixture.stillRunning
          ? new Promise(() => undefined)
          : Promise.resolve({ code: 7, signal: null }),
        terminate: async () => {
          fixture.terminated += 1;
        },
      };
    },
  };
});

beforeEach(() => {
  fixture.errorCode = undefined;
  fixture.received = "";
  fixture.stderr = "auth diagnostic";
  fixture.terminated = 0;
  fixture.stillRunning = false;
  fixture.rpcMode = false;
  fixture.rpcChild = undefined;
  fixture.rpcStderr = undefined;
  fixture.rpcResolveExit = undefined;
});

const options = {
  args: ["auth", "check"],
  cwd: process.cwd(),
  environment: {},
  launch: { executable: "pi.js", nodeExecutable: process.execPath },
  signal: new AbortController().signal,
  timeoutMs: 1_000,
};

describe("one-shot Pi stdin completion", () => {
  it("scrubs configured proxy credentials from Pi stderr", async () => {
    const proxy = "http://alice:p@ss-word@proxy.invalid:8080";
    fixture.stderr = `Connection failed via ${proxy}; password p@ss-word`;
    await expect(
      runPiCommand({ ...options, environment: { HTTPS_PROXY: proxy } }),
    ).resolves.toMatchObject({
      stderr: "Connection failed via http://[REDACTED]@proxy.invalid:8080; password [REDACTED]",
    });
  });

  it("retains auth output and exit status when an empty stdin closes after early child exit", async () => {
    fixture.errorCode = "EPIPE";
    await expect(runPiCommand(options)).resolves.toEqual({
      code: 7,
      stderr: "auth diagnostic",
      stdout: '{"status":"ready"}',
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fixture.terminated).toBe(1);
  });

  it("reports a broken pipe when command input was required", async () => {
    fixture.errorCode = "EPIPE";
    await expect(runPiCommand({ ...options, stdin: "command\n" })).rejects.toMatchObject({
      code: "harness_error",
      cause: expect.objectContaining({ code: "EPIPE" }),
    });
    expect(fixture.terminated).toBe(1);
  });

  it("reports unexpected stdin errors even without input", async () => {
    fixture.errorCode = "EIO";
    await expect(runPiCommand(options)).rejects.toMatchObject({
      code: "harness_error",
      cause: expect.objectContaining({ code: "EIO" }),
    });
    expect(fixture.terminated).toBe(1);
  });

  it("writes and closes a healthy command before returning its output", async () => {
    await expect(runPiCommand({ ...options, stdin: "command\n" })).resolves.toMatchObject({
      code: 7,
    });
    expect(fixture.received).toBe("command\n");
    expect(fixture.terminated).toBe(1);
  });

  it("terminates a child that is still running when stdin fails", async () => {
    fixture.stillRunning = true;
    fixture.errorCode = "EIO";
    await expect(runPiCommand(options)).rejects.toMatchObject({
      code: "harness_error",
      cause: expect.objectContaining({ code: "EIO" }),
    });
    expect(fixture.terminated).toBe(1);
  });
});

describe("PiRpcClient resilience and diagnostics", () => {
  it("delivers a prompt response before later events in the same stdout chunk", async () => {
    fixture.rpcMode = true;
    const order: string[] = [];
    const client = PiRpcClient.start({
      ...options,
      onEvent: (event) => order.push(event.type),
      onFailure: (error) => order.push(error.message),
    });
    try {
      const response = client.command("prompt").then(() => order.push("response"));
      const child = fixture.rpcChild!;
      await vi.waitFor(() => expect(child.stdin.readableLength).toBeGreaterThan(0));
      child.stdout.write(
        '{"type":"response","id":"os-1","command":"prompt","success":true}\n' +
          '{"type":"message_start"}\n{"type":"agent_settled"}\n',
      );
      await response;
      await vi.waitFor(() => expect(order).toHaveLength(3));
      expect(order).toEqual(["response", "message_start", "agent_settled"]);
    } finally {
      await client.close(0);
    }
  });

  it("tolerates and logs non-JSON stdout lines and unknown response IDs without killing the session", async () => {
    fixture.rpcMode = true;
    const nonProtocol: string[] = [];
    const metaLogs: { event: string; data: unknown }[] = [];
    const events: unknown[] = [];
    const failures: unknown[] = [];
    const protocolLogger: ProviderProtocolLogger = {
      filePath: null,
      logIncoming() {},
      logOutgoing() {},
      logMeta(event, data) {
        metaLogs.push({ event, data });
      },
      logStderr() {},
      async close() {},
    };
    const client = PiRpcClient.start({
      args: [],
      cwd: process.cwd(),
      environment: {},
      extraSecrets: ["super-secret-token"],
      launch: options.launch,
      onEvent: (event) => events.push(event),
      onFailure: (error) => failures.push(error),
      onNonProtocolLine: (line) => nonProtocol.push(line),
      protocolLogger,
      signal: new AbortController().signal,
    });

    const child = fixture.rpcChild!;
    // User extension console.log noise + non-protocol JSON + unknown response id + valid event.
    child.stdout.write("console.log noise with super-secret-token\n");
    child.stdout.write('{"hello":"world"}\n');
    child.stdout.write(
      '{"type":"response","id":"stale-99","command":"get_state","success":true}\n',
    );
    child.stdout.write('{"type":"agent_start"}\n');

    await vi.waitFor(() => {
      expect(events).toEqual([{ type: "agent_start" }]);
    });
    expect(client.failed).toBe(false);
    expect(failures).toEqual([]);
    expect(nonProtocol).toEqual(["console.log noise with [REDACTED]", '{"hello":"world"}']);
    expect(metaLogs.some((entry) => entry.event === "unknown_response_id")).toBe(true);

    // Non-fatal command timeout leaves the session healthy and ignores the late response.
    await expect(
      client.command("get_state", {}, 20, { failOnTimeout: false }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(client.failed).toBe(false);
    child.stdout.write('{"type":"response","id":"os-1","command":"get_state","success":true}\n');
    await vi.waitFor(() => {
      expect(
        metaLogs.some(
          (entry) =>
            entry.event === "unknown_response_id" &&
            (entry.data as { id?: string } | undefined)?.id === "os-1",
        ),
      ).toBe(true);
    });
    expect(failures).toEqual([]);

    await client.close(0);
  });

  it("flushes stderr diagnostics via waitForStderrTail on fast process crash", async () => {
    fixture.rpcMode = true;
    const failures: unknown[] = [];
    const client = PiRpcClient.start({
      args: [],
      cwd: process.cwd(),
      environment: {},
      launch: options.launch,
      onEvent() {},
      onFailure: (error) => failures.push(error),
      signal: new AbortController().signal,
    });

    const child = fixture.rpcChild!;
    const stderr = fixture.rpcStderr!;
    // Emit crash exit first, then write stderr a few ms later before closing stderr.
    child.exitCode = 1;
    fixture.rpcResolveExit?.({ code: 1, signal: null });
    setTimeout(() => {
      stderr.write("Fatal: Pi crashed during boot\n");
      stderr.end();
    }, 20);

    await vi.waitFor(() => {
      expect(failures).toHaveLength(1);
    });
    expect(failures[0]).toMatchObject({
      code: "harness_error",
      details: expect.objectContaining({
        code: 1,
        stderr: expect.stringContaining("Fatal: Pi crashed during boot"),
      }),
    });
    await client.close(0);
  });
});
