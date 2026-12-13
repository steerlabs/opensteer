import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processSupervisorExecutableVariable } from "@opensteer/shared/processControl";
import { takeExclusiveLock } from "../engine-ownership.js";
import { memoryCapabilities } from "./host-capabilities.test-support.js";
import { hostSecretVariables } from "./host-config.js";
import { PluginHostError } from "./host-error.js";
import { HostGrants } from "./host-grants.js";
import * as launch from "./host-launch.js";
import { HostDirectory } from "./host-ownership.js";
import {
  HostLaunchError,
  type HostChild,
  type HostExit,
  type HostLaunchInput,
} from "./host-launch.js";
import { PluginHostProcess, pluginHostArtifact, type PluginHostState } from "./host-process.js";

/** A host process that does what the test says. Its pid names no process on this machine. */
class FakeChild implements HostChild {
  static next = 9_000_000;
  readonly pid = FakeChild.next++;
  readonly url: string;
  readonly signals: NodeJS.Signals[] = [];
  readonly exited: Promise<HostExit>;
  #exit!: (exit: HostExit) => void;
  constructor(url = "http://127.0.0.1:9") {
    this.url = url;
    this.exited = new Promise((resolve) => (this.#exit = resolve));
  }
  kill(signal: NodeJS.Signals) {
    this.signals.push(signal);
    this.exit({ code: null, signal });
  }
  exit(exit: HostExit) {
    this.#exit(exit);
  }
}

let directory: string;
let launches: { input: HostLaunchInput; child: FakeChild }[];
let failNext: HostLaunchError[];
let states: PluginHostState[];
let host: PluginHostProcess;
let wakeAt: number | null;

function supervisor(options: Partial<ConstructorParameters<typeof PluginHostProcess>[0]> = {}) {
  return new PluginHostProcess({
    dataDirectory: directory,
    credentialKey: new Uint8Array(32).fill(7),
    invocations: new HostGrants(),
    handlers: memoryCapabilities().handlers,
    artifact: "/artifact",
    binary: () => "/bin/workerd",
    unavailableReason: async () => undefined,
    nextWakeAt: () => wakeAt,
    directoryWaitMs: 0,
    onState: (state) => states.push(state),
    launcher: async (input) => {
      const child = new FakeChild();
      await input.onSpawn(child.pid);
      const failure = failNext.shift();
      if (failure) throw failure;
      launches.push({ input, child });
      return child;
    },
    ...options,
  });
}

const last = () => launches.at(-1)!.child;
const lastState = () => states.at(-1)!;

beforeEach(async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
  directory = await mkdtemp(join(tmpdir(), "host-process-"));
  launches = [];
  failNext = [];
  states = [];
  wakeAt = null;
  host = supervisor();
  host.start();
});
afterEach(async () => {
  await host.close();
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

describe("PluginHostProcess", () => {
  // A cleared key is refused where it is derived; see hostHandleKey.
  it.each([new Uint8Array(), new Uint8Array(31).fill(1)])(
    "refuses handle keys of the wrong length",
    (credentialKey) => {
      expect(() => supervisor({ credentialKey })).toThrow(/credential key/iu);
    },
  );
  it.each([undefined, join(tmpdir(), "missing-supervisor")])(
    "explains how to restore a missing process supervisor",
    async (path) => {
      await host.close();
      host = supervisor({ launcher: launch.launchWorkerd });
      vi.stubEnv(processSupervisorExecutableVariable, path);
      try {
        await expect(host.lease()).rejects.toMatchObject({
          kind: "not-started",
          message: expect.stringMatching(
            /Reinstall Opensteer or set OPENSTEER_PROCESS_SUPERVISOR_EXECUTABLE/,
          ),
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("starts nothing until a request needs it, then launches once for concurrent requests", async () => {
    expect(host.state()).toEqual({ status: "idle", generation: 0 });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(launches).toHaveLength(0);
    const [a, b] = await Promise.all([host.lease(), host.lease()]);
    expect(launches).toHaveLength(1);
    expect(a.url).toBe(last().url);
    expect(a.token).toBe(b.token);
    expect(states.map((s) => s.status)).toEqual(["starting", "ready"]);
    expect(lastState()).toEqual({ status: "ready", generation: 1, pid: last().pid });
  });

  it("launches workerd with its configuration, artifact and only its secrets in the environment", async () => {
    const lease = await host.lease();
    const { input } = launches[0]!;
    expect(input).toMatchObject({
      binary: "/bin/workerd",
      artifact: "/artifact",
      cwd: host.directory,
      config: join(host.directory, "config.capnp"),
      token: lease.token,
    });
    const variables = Object.values(hostSecretVariables);
    expect(Object.keys(input.env).sort()).toEqual(
      process.platform === "win32" ? expect.arrayContaining(variables) : [...variables].sort(),
    );
    expect(input.env[hostSecretVariables.HOST_TOKEN]).toBe(lease.token);
    expect(input.env[hostSecretVariables.HOME_TOKEN]).toMatch(/^[0-9a-f]{64}$/u);
    expect(input.env[hostSecretVariables.HOME_TOKEN]).not.toBe(lease.token);
    expect(input.env[hostSecretVariables.CREDENTIAL_SECRET]).toMatch(/^[0-9a-f]{64}$/u);
    const config = await readFile(input.config, "utf8");
    expect(config).toMatch(/address = "127\.0\.0\.1:\d+"/u);
    for (const value of Object.values(input.env)) expect(config).not.toContain(value);
    // The pid record names this launch, for a later Home to clear if this one dies.
    expect(JSON.parse(await readFile(join(host.directory, "host.pid"), "utf8"))).toMatchObject({
      pid: last().pid,
      config: input.config,
    });
  });

  it("uses new tokens for each launch and a credential secret apart from the engine's", async () => {
    const first = (await host.lease()).token;
    last().exit({ code: 1, signal: null });
    await vi.advanceTimersByTimeAsync(250);
    const second = await host.lease();
    expect(second.token).not.toBe(first);
    const [one, two] = launches.map(({ input }) => input.env);
    expect(one![hostSecretVariables.HOME_TOKEN]).not.toBe(two![hostSecretVariables.HOME_TOKEN]);
    expect(one![hostSecretVariables.CREDENTIAL_SECRET]).toBe(
      two![hostSecretVariables.CREDENTIAL_SECRET],
    );
    const engine = Buffer.from(
      (await import("node:crypto")).hkdfSync(
        "sha256",
        new Uint8Array(32).fill(7),
        "",
        "opensteer/plugin-engine/credentials/v1",
        32,
      ),
    ).toString("hex");
    expect(one![hostSecretVariables.CREDENTIAL_SECRET]).not.toBe(engine);
  });

  it("interrupts requests in flight when the host stops, and restarts with backoff until three failures", async () => {
    const lease = await host.lease();
    last().exit({ code: 1, signal: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(lease.lost.aborted).toBe(true);
    expect(lease.lost.reason).toBeInstanceOf(PluginHostError);
    expect((lease.lost.reason as PluginHostError).kind).toBe("interrupted");
    expect(lastState()).toMatchObject({ status: "restarting" });

    await vi.advanceTimersByTimeAsync(249);
    expect(launches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await host.lease();
    expect(launches).toHaveLength(2);

    last().exit({ code: 1, signal: null });
    await vi.advanceTimersByTimeAsync(499);
    expect(launches).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await host.lease();
    expect(launches).toHaveLength(3);

    last().exit({ code: 1, signal: null });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(launches).toHaveLength(3);
    expect(lastState()).toMatchObject({
      status: "unavailable",
      reason: "The plugin host repeatedly stopped",
    });
    await expect(host.lease()).rejects.toMatchObject({ kind: "not-started" });
  });

  it("forgives earlier failures after a healthy minute", async () => {
    vi.spyOn(launch, "waitForHost").mockResolvedValue(false);
    await host.lease();
    last().exit({ code: 1, signal: null });
    await vi.advanceTimersByTimeAsync(250);
    await host.lease();
    await vi.advanceTimersByTimeAsync(60_000);
    last().exit({ code: 1, signal: null });
    // The first failure again: the next try is 250 ms away, not 500.
    await vi.advanceTimersByTimeAsync(250);
    await host.lease();
    expect(launches).toHaveLength(3);
  });

  it("shares a health check after a broken connection and keeps the healthy host", async () => {
    const first = await host.lease();
    const checked = Promise.withResolvers<boolean>();
    const check = vi.spyOn(launch, "waitForHost").mockReturnValue(checked.promise);
    const one = first.check();
    const two = first.check();
    const caller = new AbortController();
    const waiting = host.lease(caller.signal);
    const next = host.lease();
    caller.abort(new Error("cancelled while checking"));
    await expect(waiting).rejects.toThrow("cancelled while checking");
    expect(check).toHaveBeenCalledOnce();
    expect(first.lost.aborted).toBe(false);
    checked.resolve(false);
    await Promise.all([one, two]);
    expect((await next).token).toBe(first.token);
    expect(launches).toHaveLength(1);
    expect(states.map((s) => s.status)).toEqual(["starting", "ready"]);
  });

  it("cancels an outstanding health probe on exit and sends waiters to the replacement", async () => {
    const received = Promise.withResolvers<string | undefined>();
    const closed = Promise.withResolvers<void>();
    const server = createServer((request, response) => {
      received.resolve(request.headers.authorization);
      response.once("close", closed.resolve);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await host.close();
      const child = new FakeChild(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const replacement = new FakeChild();
      const children = [child, replacement];
      host = supervisor({ launcher: async () => children.shift()! });
      const first = await host.lease();
      const checking = first.check();
      const next = host.lease();
      expect(await received.promise).toBe(`Bearer ${first.token}`);
      child.exit({ code: null, signal: "SIGINT" });
      await Promise.all([checking, closed.promise]);
      expect(first.lost.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(250);
      expect((await next).url).toBe(replacement.url);
      expect(host.state().pid).toBe(replacement.pid);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  function stalledProbe() {
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    return vi.spyOn(launch, "waitForHost").mockImplementation(async (_url, _token, signal) => {
      signal.throwIfAborted();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      signal.throwIfAborted();
      return false;
    });
  }

  it("keeps a slow host that answers a later probe", async () => {
    const first = await host.lease();
    const check = stalledProbe();
    void first.check().catch(() => {});
    await vi.advanceTimersByTimeAsync(44_000);
    expect(first.lost.aborted).toBe(false);
    check.mockResolvedValueOnce(false);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(check.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(last().signals).toEqual([]);
    expect(first.lost.aborted).toBe(false);
  });

  it("discards missed probes when the Home itself was starved", async () => {
    const first = await host.lease();
    stalledProbe();
    void first.check().catch(() => {});
    await vi.advanceTimersByTimeAsync(59_000);
    vi.advanceTimersByTime(11_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(last().signals).toEqual([]);
    expect(first.lost.aborted).toBe(false);
  });

  it("kills an unresponsive child, confirms exit and restarts even with no caller", async () => {
    const old = await host.lease();
    old.release();
    const child = last();
    stalledProbe();
    await vi.advanceTimersByTimeAsync(74_999);
    expect(child.signals).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.signals).toEqual(["SIGKILL"]);
    expect(host.state()).toMatchObject({ status: "restarting", unresponsive: { requests: 1 } });
    await vi.advanceTimersByTimeAsync(250);
    expect((await host.lease()).token).not.toBe(old.token);
  });

  it("records when a killed host stopped answering, and the requests it had since it last answered", async () => {
    const held = await host.lease();
    (await host.lease()).release();
    // A request the host answered did not stall it.
    const done = await host.lease();
    done.answered();
    done.release();
    const launched = Date.now();
    stalledProbe();
    await vi.advanceTimersByTimeAsync(15_000);
    // Taken while the probe waits: it waits too, so it cannot have stalled the host.
    const late = host.lease();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.state()).toMatchObject({
      status: "restarting",
      unresponsive: { since: launched + 15_000, requests: 2 },
    });
    expect(held.lost.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    expect((await late).token).not.toBe(held.token);
  });

  it("counts plugin code the host left running as one more request when it stalls", async () => {
    const wake = await host.lease();
    const ended = await host.lease();
    ended.answered();
    ended.codeLingers();
    ended.release();
    stalledProbe();
    await vi.advanceTimersByTimeAsync(75_000);
    expect(host.state()).toMatchObject({ status: "restarting", unresponsive: { requests: 2 } });
    expect(wake.lost.aborted).toBe(true);
  });

  it("does not infer an exit from a failed health check", async () => {
    const first = await host.lease();
    vi.spyOn(launch, "waitForHost").mockRejectedValueOnce(new Error("unreachable"));
    const check = first.check();
    const next = host.lease();
    await Promise.all(
      [check, next].map((answer) => expect(answer).rejects.toMatchObject({ kind: "not-started" })),
    );
    expect(first.lost.aborted).toBe(false);
    expect((await host.lease()).token).toBe(first.token);
    expect(last().signals).toEqual([]);
  });

  it("cancels an individual waiter while the idle host is draining", async () => {
    await host.close();
    host = supervisor({ idleMs: 0 });
    (await host.lease()).release();
    const child = last();
    vi.spyOn(child, "kill").mockImplementation((signal) => child.signals.push(signal));
    const stopped = host.stopIfIdle();
    expect(child.signals).toEqual(["SIGTERM"]);
    const caller = new AbortController();
    const waiting = host.lease(caller.signal);
    const next = host.lease();
    caller.abort(new Error("cancelled while stopping"));
    await expect(waiting).rejects.toThrow("cancelled while stopping");
    expect(launches).toHaveLength(1);
    child.exit({ code: 0, signal: null });
    await expect(stopped).resolves.toBe(true);
    await next;
    expect(launches).toHaveLength(2);
  });

  it("rejects a request in backoff as soon as the Home closes", async () => {
    await host.lease();
    last().exit({ code: 1, signal: null });
    await last().exited;
    const waiting = host.lease();
    const closed = host.close();
    await expect(waiting).rejects.toMatchObject({ kind: "not-started" });
    await closed;
    expect(launches).toHaveLength(1);
  });

  it("ends backoff when repeated restart attempts fail before spawning a child", async () => {
    await host.close();
    const restarted = Promise.withResolvers<void>();
    host = supervisor({
      onState: (state) => {
        if (state.status === "restarting" && lastState()?.status === "restarting")
          restarted.resolve();
        states.push(state);
      },
    });
    await host.lease();
    last().exit({ code: 1, signal: null });
    await last().exited;
    const waiting = expect(host.lease()).rejects.toMatchObject({ kind: "not-started" });
    const failure = new Error("cannot inspect previous process");
    vi.spyOn(HostDirectory.prototype, "clearOrphan").mockRejectedValue(failure);
    await vi.advanceTimersByTimeAsync(250);
    await restarted.promise;
    await vi.advanceTimersByTimeAsync(500);
    await waiting;
    expect(lastState().status).toBe("unavailable");
    expect(launches).toHaveLength(1);
  });

  it("does not relaunch a host that was SIGKILLed", async () => {
    const lease = await host.lease();
    last().exit({ code: null, signal: "SIGKILL" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(launches).toHaveLength(1);
    expect(lease.lost.aborted).toBe(true);
    expect(lastState()).toMatchObject({
      status: "unavailable",
      reason: expect.stringMatching(/killed/u),
    });
    await expect(host.lease()).rejects.toMatchObject({ kind: "not-started" });
  });

  it("fails the request that started a launch that never became ready, and retries", async () => {
    failNext.push(new HostLaunchError("bad config", { code: 1, signal: null }));
    await expect(host.lease()).rejects.toMatchObject({ kind: "not-started" });
    expect(lastState()).toMatchObject({ status: "restarting" });
    await vi.advanceTimersByTimeAsync(250);
    await host.lease();
    expect(launches).toHaveLength(1);
  });

  it("gives up on a launch the kernel killed", async () => {
    failNext.push(new HostLaunchError("killed", { code: null, signal: "SIGKILL" }));
    await expect(host.lease()).rejects.toMatchObject({ kind: "not-started" });
    expect(lastState()).toMatchObject({ status: "unavailable" });
  });

  it("stops when idle, but not with a request in flight, recent activity or a wake due soon", async () => {
    vi.spyOn(launch, "waitForHost").mockResolvedValue(false);
    const lease = await host.lease();
    const child = last();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await host.stopIfIdle()).toBe(false);
    lease.release();
    expect(await host.stopIfIdle()).toBe(false);
    // A wake already due keeps it through the idle checks.
    wakeAt = Date.now();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await host.stopIfIdle()).toBe(false);
    wakeAt = Date.now() + 119_000;
    expect(await host.stopIfIdle()).toBe(false);
    wakeAt = Date.now() + 121_000;
    expect(await host.stopIfIdle()).toBe(true);
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(lastState()).toEqual({ status: "idle", generation: 1 });
    await host.waitForCleanup();
    await expect(readFile(join(host.directory, "host.pid"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    // The next request starts it again.
    await host.lease();
    expect(launches).toHaveLength(2);
    expect(lastState()).toMatchObject({ status: "ready", generation: 2 });
  });

  it("checks for idleness every minute on its own", async () => {
    vi.spyOn(launch, "waitForHost").mockResolvedValue(false);
    (await host.lease()).release();
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 60_000);
    expect(last().signals).toEqual(["SIGTERM"]);
    expect(lastState()).toMatchObject({ status: "idle" });
  });

  it("stops a host where plugin code may run on as soon as nothing is in flight, and starts it clean", async () => {
    vi.spyOn(launch, "waitForHost").mockResolvedValue(false);
    // A wake due now keeps an idle host running.
    wakeAt = Date.now();
    const ended = await host.lease();
    const busy = await host.lease();
    const child = last();
    ended.codeLingers();
    ended.release();
    // A busy host is not interrupted.
    expect(child.signals).toEqual([]);
    expect(host.state()).toMatchObject({ status: "ready", generation: 1 });
    busy.release();
    expect(child.signals).toEqual(["SIGTERM"]);
    // The next request starts it again as usual, and the new host carries no mark.
    const next = await host.lease();
    expect(host.state()).toMatchObject({ status: "ready", generation: 2 });
    next.release();
    expect(last().signals).toEqual([]);
    expect(await host.stopIfIdle()).toBe(false);
    expect(launches).toHaveLength(2);
  });

  it("learns from a health answer that plugin code runs on, and stops the host once quiet", async () => {
    vi.spyOn(launch, "waitForHost").mockResolvedValue(true);
    const held = await host.lease();
    await held.check();
    expect(last().signals).toEqual([]);
    held.release();
    expect(last().signals).toEqual(["SIGTERM"]);
  });

  it("takes no new request on a host where plugin code has run on for an idle period without a quiet moment", async () => {
    vi.spyOn(launch, "waitForHost").mockResolvedValue(false);
    const busy = await host.lease();
    busy.codeLingers();
    // Within the idle period new work still goes to the marked host.
    await vi.advanceTimersByTimeAsync(299_000);
    const early = await host.lease();
    expect(early.token).toBe(busy.token);
    early.release();
    await vi.advanceTimersByTimeAsync(1_000);
    let handed = false;
    const late = host.lease().then((lease) => {
      handed = true;
      return lease;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(handed).toBe(false);
    expect(last().signals).toEqual([]);
    // What is in flight ends; the host stops and the waiting request starts the next one.
    busy.release();
    expect(last().signals).toEqual(["SIGTERM"]);
    expect((await late).token).not.toBe(busy.token);
    expect(launches).toHaveLength(2);
  });

  it("reports a system that cannot run workerd as unavailable", async () => {
    await host.close();
    host = supervisor({
      unavailableReason: async () => ({
        code: "missing-runtime",
        detail: "Plugins are unavailable: the workerd runtime is missing",
      }),
    });
    await expect(host.lease()).rejects.toMatchObject({
      kind: "not-started",
      message: "Plugins are unavailable: the workerd runtime is missing",
    });
    expect(host.state()).toMatchObject({
      status: "unavailable",
      unavailable: { code: "missing-runtime" },
    });
    expect(launches).toHaveLength(0);
  });

  it("refuses to start while another holder keeps the directory, and starts once it is free", async () => {
    await host.close();
    host = supervisor();
    await mkdir(host.directory, { recursive: true });
    const other = takeExclusiveLock(join(host.directory, "host.lock"));
    try {
      await expect(host.lease()).rejects.toMatchObject({
        kind: "not-started",
        message: expect.stringMatching(/Another Home/u),
      });
      expect(launches).toHaveLength(0);
    } finally {
      other?.close();
    }
    await host.lease();
    expect(launches).toHaveLength(1);
  });

  it("closes: stops the host, refuses requests and lets another Home take the directory", async () => {
    await host.lease();
    const child = last();
    await host.close();
    expect(child.signals).toEqual(["SIGTERM"]);
    await expect(host.lease()).rejects.toMatchObject({ kind: "not-started" });
    const next = takeExclusiveLock(join(host.directory, "host.lock"));
    expect(next).toBeDefined();
    next?.close();
  });
});

describe("pluginHostArtifact", () => {
  it("finds the worker beside a built Home module, and the package's build output from source", () => {
    expect(pluginHostArtifact("file:///opt/opensteer/services/host.mjs")).toBe(
      "/opt/opensteer/services/plugin-host/",
    );
    expect(pluginHostArtifact("file:///app/dist/chunk-ABC.js")).toBe("/app/dist/plugin-host/");
    expect(pluginHostArtifact(import.meta.url)).toMatch(
      /packages[\\/]plugin-host[\\/]dist[\\/]worker$/u,
    );
  });
});
